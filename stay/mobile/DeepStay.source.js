// ==UserScript==
// @name         newest — Stay Auth Bridge
// @namespace    https://fork995.github.io/Test3/
// @version      13.4.0
// @description  Передаёт токены текущего сеанса CleverVet в Test3
// @match        https://app.clevervet.tech/*
// @match        https://www.app.clevervet.tech/*
// @match        https://app.vetbackend.space/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @run-at       document-idle
// @noframes
// ==/UserScript==

import { createRemoteJWKSet, customFetch, jwtVerify } from '../../app/node_modules/jose/dist/webapi/index.js';

(function () {
    'use strict';
    if (window.__deepStayBridge130) return;
    window.__deepStayBridge130 = true;

    const STAY_READY_EVENT        = 'clevervet-mobile:test3-stay-ready:v1';
    const STAY_BRIDGE_READY_EVENT = 'clevervet-mobile:test3-stay-bridge-ready:v1';
    const STAY_TOKEN_EVENT        = 'clevervet-mobile:test3-stay-token:v1';
    const STAY_TRANSFER_MAX_AGE_MS = 3 * 60 * 1000;
    const BRIDGE_KEY = 'clevervet_test3_auth_bridge_v1';
    const TARGET_URL = 'https://app.vetbackend.space/';
    const launchId = new URLSearchParams(location.search).get('stayLaunch');
    const explicitLaunch = /^[a-f0-9]{32}$/.test(launchId || '');
    // Validate only the pair already obtained from the existing CleverVet session.
    async function verifyPairAndAccess(session) {
        if (!session?.token || !session?.idToken || !globalThis.crypto?.subtle) return false;
        const issuer = 'https://dev-l4aq9wjx.eu.auth0.com/';
        const jwks = createRemoteJWKSet(new URL('.well-known/jwks.json', issuer), {
            timeoutDuration: 8000,
            [customFetch]: (url, options) => fetch(url, { ...options, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' }),
        });
        const common = { issuer, algorithms: ['RS256', 'ES256'], requiredClaims: ['sub', 'exp'] };
        try {
            const [access, identity] = await Promise.all([
                jwtVerify(session.token, jwks, { ...common, audience: 'https://api.clevervet.tech' }),
                jwtVerify(session.idToken, jwks, { ...common, audience: 'Hwatqjc3fRO6qJRGrd0NK2F27ePXiygY' }),
            ]);
            if (typeof access.payload.sub !== 'string' || !access.payload.sub || access.payload.sub !== identity.payload.sub) return false;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8000);
            try {
                const response = await fetch('https://backend.clevervet.tech/api/branches', {
                    method: 'GET', headers: { Authorization: `Bearer ${session.token}` },
                    credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal,
                });
                if (!response.ok || controller.signal.aborted) return false;
                await Promise.all([
                    jwtVerify(session.token, jwks, { ...common, audience: 'https://api.clevervet.tech' }),
                    jwtVerify(session.idToken, jwks, { ...common, audience: 'Hwatqjc3fRO6qJRGrd0NK2F27ePXiygY' }),
                ]);
                return true;
            } finally { clearTimeout(timer); }
        } catch (_) { return false; }
    }

    // --- Сторона Test3 ---
    if (location.origin === 'https://app.vetbackend.space') {
        // The app validates transferred credentials through its API.

        let sending = false;
        const btn = document.createElement('button');
        btn.id = 'stay-import-btn';
        btn.textContent = '🔐 Загрузить токен CleverVet';
        btn.style.cssText = 'position:fixed;top:10px;right:10px;z-index:999999;padding:10px 14px;border-radius:20px;border:none;background:#0a7;color:#fff;font:bold 14px sans-serif;box-shadow:0 4px 10px rgba(0,0,0,.3);';
        async function send(manual) {
            if (sending) return;
            manual = manual || explicitLaunch;
            try {
                if (!manual && localStorage.getItem('clevervet.mobile.test3.explicit-logout.v1') === '1') return;
            } catch (_) { if (!manual) return; }
            sending = true;
            try {
                const raw = await Promise.resolve(GM_getValue(BRIDGE_KEY, null));
                // A launch must consume only its own transfer. Do not steal a newer one.
                if (raw && (explicitLaunch ? raw.launchId !== launchId : !!raw.launchId)) return;
                const now = Date.now();
                if (!raw || typeof raw.token !== 'string' || !raw.token || !Number.isFinite(raw.capturedAt) || !Number.isFinite(raw.expiresAt) || raw.capturedAt > now + 30000 || now - raw.capturedAt > STAY_TRANSFER_MAX_AGE_MS || raw.expiresAt <= now) {
                    if (raw) await Promise.resolve(GM_deleteValue(BRIDGE_KEY));
                    if (manual) alert('Свежий токен не найден. Откройте CleverVet и обновите токен для Test3.');
                    return;
                }
                await Promise.resolve(GM_deleteValue(BRIDGE_KEY));
                window.dispatchEvent(new CustomEvent(STAY_TOKEN_EVENT, { detail: { ...raw, manual } }));
            } catch (_) {
                if (manual) alert('Не удалось прочитать данные Stay. Проверьте разрешения расширения.');
            } finally { sending = false; }
        }
        window.addEventListener(STAY_READY_EVENT, () => { btn.hidden = false; void send(false); });
        window.addEventListener('clevervet-mobile:test3-stay-logout:v1', () => {
            void Promise.resolve(GM_deleteValue(BRIDGE_KEY)).catch(() => {});
            btn.hidden = false;
        });
        window.addEventListener('clevervet-mobile:test3-stay-connected:v1', () => { btn.hidden = true; });
        btn.onclick = () => { void send(true); };
        try { btn.hidden = !!localStorage.getItem('clevervet.mobile.test3.auth-session.v1'); } catch (_) {}
        document.body.appendChild(btn);
        window.dispatchEvent(new CustomEvent(STAY_BRIDGE_READY_EVENT, { detail: { version: 1 } }));
    }

    // --- Сторона CleverVet ---
    if (location.origin === 'https://app.clevervet.tech' || location.origin === 'https://www.app.clevervet.tech') {

        const jwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
        function findSessionInObj(obj) {
            if (!obj || typeof obj !== 'object') return null;
            if (obj.authnResult && typeof obj.authnResult === 'object') {
                const token = obj.authzData || obj.authnResult.access_token;
                const idToken = obj.authnResult.id_token;
                if (typeof token === 'string' && jwt.test(token)) {
                    if (typeof idToken === 'string' && idToken.length <= 8192 && jwt.test(idToken)) {
                        return { token, idToken };
                    }
                    return { token };
                }
            }
            for (let key in obj) {
                if (typeof obj[key] === 'object') {
                    const res = findSessionInObj(obj[key]);
                    if (res) return res;
                }
            }
            return null;
        }

        function extractSessionFromStorage() {
            const storages = [sessionStorage, localStorage];
            for (const storage of storages) {
                for (let i = 0; i < storage.length; i++) {
                    const key = storage.key(i);
                    const val = storage.getItem(key);
                    if (!val) continue;

                    if (val.includes('authnResult') || val.includes('access_token')) {
                        try {
                            const parsed = JSON.parse(val);
                            const session = findSessionInObj(parsed);
                            if (session) return session;
                        } catch (e) {}
                    }
                    
                    if (key.toLowerCase().includes('authzdata') && val.startsWith('eyJ') && val.length > 50) {
                        return { token: val };
                    }
                }
            }
            return null;
        }

        async function saveToken(launchId, verifiedSession) {
            const session = verifiedSession || extractSessionFromStorage();
            if (session && (!launchId || session.idToken)) {
                await Promise.resolve(GM_setValue(BRIDGE_KEY, { 
                    version: 1, 
                    ...session,
                    ...(launchId ? { launchId } : {}),
                    capturedAt: Date.now(), 
                    expiresAt: Date.now() + STAY_TRANSFER_MAX_AGE_MS 
                }));
                return true;
            }
            return false;
        }

        let launching = false;
        let initialCapture = Promise.resolve();
        setTimeout(() => { if (!launching) initialCapture = saveToken().catch(() => false); }, 2500);
        
        const hint = document.createElement('div');
        hint.style.cssText = 'position:fixed;bottom:12px;right:12px;background:#222;color:#fff;padding:8px 12px;border-radius:8px;font:12px sans-serif;z-index:99999;opacity:0.8;cursor:pointer;';
        hint.textContent = '🔄 Обновить токен для Test3';
        
        hint.onclick = async () => {
            if (launching) return;
            launching = true;
            try {
                await initialCapture;
                const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
                const session = extractSessionFromStorage();
                if (!await verifyPairAndAccess(session)) throw new Error('validation failed');
                const current = extractSessionFromStorage();
                if (!current || current.token !== session.token || current.idToken !== session.idToken) throw new Error('session changed');
                if (!await saveToken(id, session)) throw new Error('transfer missing');
                const target = new URL(TARGET_URL);
                target.searchParams.set('stayLaunch', id); // Correlation only; never credentials.
                hint.textContent = '✅ Открываем Test3…';
                hint.style.background = '#0a7';
                location.assign(target.href);
            } catch (_) {
                launching = false;
                alert('Не удалось подготовить сеанс. Убедитесь, что вы авторизованы в CleverVet и повторите.');
            }
        };
        
        setTimeout(() => document.body.appendChild(hint), 2500);
    }
})();
