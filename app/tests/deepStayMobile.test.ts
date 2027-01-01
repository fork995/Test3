import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
// jsdom is already a test dependency; the project does not install its type package.
// @ts-expect-error jsdom declarations are not installed
import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';
const script = readFileSync('../stay/mobile/DeepStay.txt', 'utf8');
const key = 'clevervet_test3_auth_bridge_v1';
const ready = 'clevervet-mobile:test3-stay-ready:v1';
const token = 'clevervet-mobile:test3-stay-token:v1';
const bridge = 'clevervet-mobile:test3-stay-bridge-ready:v1';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function setup(before: boolean, blocked = false, launch?: string, storedLaunch?: string) {
  const url = new URL('https://app.vetbackend.space/');
  if (launch) url.searchParams.set('stayLaunch', launch);
  const dom = new JSDOM('<body></body>', { url: url.href, runScripts: 'outside-only' });
  const w = dom.window as any;
  const now = Date.now();
  const store = new Map<string, any>([[key, { version: 1, token: 'synthetic.payload.signature', capturedAt: now, expiresAt: now + 180000, ...(storedLaunch ? { launchId: storedLaunch } : {}) }]]);
  w.GM_getValue = vi.fn(async (k: string) => store.get(k));
  w.GM_deleteValue = vi.fn(async (k: string) => { store.delete(k); });
  w.alert = vi.fn();
  if (blocked) w.localStorage.setItem('clevervet.mobile.test3.explicit-logout.v1', '1');
  const receive = vi.fn();
  w.addEventListener(token, receive);
  if (before) w.addEventListener(bridge, () => w.dispatchEvent(new w.CustomEvent(ready)));
  w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder;
  w.eval(script);
  if (!before) w.dispatchEvent(new w.CustomEvent(ready));
  return { w, store, receive, dom };
}
it.each([true, false])('delivers once with app listener ordering %s', async before => {
  const { w, store, receive, dom } = setup(before);
  await tick();
  expect(receive).toHaveBeenCalledTimes(1);
  expect(store.has(key)).toBe(false);
  w.dispatchEvent(new w.CustomEvent(ready));
  await tick();
  expect(receive).toHaveBeenCalledTimes(1);
  dom.window.close();
});
it('retains the transfer after logout until an explicit click', async () => {
  const { w, store, receive, dom } = setup(false, true);
  await tick();
  expect(receive).not.toHaveBeenCalled();
  expect(store.has(key)).toBe(true);
  w.document.getElementById('stay-import-btn').click();
  await tick();
  expect(receive).toHaveBeenCalledTimes(1);
  expect(receive.mock.calls[0][0].detail.manual).toBe(true);
  dom.window.close();
});
it('deletes stale transfers without sending them', async () => {
  const { w, store, receive, dom } = setup(false, true);
  store.set(key, { version: 1, token: 'synthetic.payload.signature', capturedAt: Date.now() - 181000, expiresAt: Date.now() + 5000 });
  w.document.getElementById('stay-import-btn').click();
  await tick();
  expect(receive).not.toHaveBeenCalled();
  expect(store.has(key)).toBe(false);
  dom.window.close();
});

it('captures only a pair from one original CleverVet session', async () => {
  const dom = new JSDOM('<body></body>', { url: 'https://app.clevervet.tech/', runScripts: 'outside-only' });
  const w = dom.window as any;
  w.sessionStorage.setItem('unrelated', JSON.stringify({ access_token: 'old.payload.signature' }));
  w.localStorage.setItem('current', JSON.stringify({ authzData: 'access.payload.signature',
    authnResult: { id_token: 'identity.payload.signature' } }));
  w.GM_setValue = vi.fn(async () => {});
  w.setTimeout = (fn: () => void) => { fn(); return 1; };
  w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder;
  w.eval(script);
  await tick();
  expect(w.GM_setValue).toHaveBeenCalledWith(key, expect.objectContaining({
    token: 'access.payload.signature', idToken: 'identity.payload.signature',
  }));
  dom.window.close();
});

const launch = 'a'.repeat(32);
it('explicit launch consumes the matching transfer even after logout', async () => {
  const { store, receive, dom } = setup(false, true, launch, launch);
  await tick();
  expect(receive).toHaveBeenCalledTimes(1);
  expect(receive.mock.calls[0][0].detail).toMatchObject({ launchId: launch, manual: true });
  expect(store.has(key)).toBe(false);
  dom.window.close();
});
it('does not consume another launch or let an ordinary tab consume an explicit transfer', async () => {
  for (const id of ['b'.repeat(32), undefined]) {
    const { store, receive, dom } = setup(false, false, id, launch);
    await tick();
    expect(receive).not.toHaveBeenCalled();
    expect(store.get(key).launchId).toBe(launch);
    dom.window.close();
  }
});
const issuer = 'https://dev-l4aq9wjx.eu.auth0.com/';
const audience = 'https://api.clevervet.tech';
const client = 'Hwatqjc3fRO6qJRGrd0NK2F27ePXiygY';
async function fixture(changes: { idSubject?: string; accessAudience?: string; expires?: string; keyMismatch?: boolean } = {}) {
  const keys = await generateKeyPair('RS256', { extractable: true });
  const other = changes.keyMismatch ? await generateKeyPair('RS256') : keys;
  const jwk = { ...await exportJWK(keys.publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const create = (aud: string, sub: string) => new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer).setAudience(aud).setSubject(sub).setExpirationTime(changes.expires ?? '10m').sign(other.privateKey);
  return { jwk, token: await create(changes.accessAudience ?? audience, 'synthetic|one'),
    identity: await create(client, changes.idSubject ?? 'synthetic|one') };
}
async function launchPair(pair: Awaited<ReturnType<typeof fixture>>, apiStatus = 200, jwksFails = false) {
  const dom = new JSDOM('<body></body>', { url: 'https://app.clevervet.tech/', runScripts: 'outside-only' });
  const w = dom.window as any;
  w.localStorage.setItem('current', JSON.stringify({ authzData: pair.token, authnResult: { id_token: pair.identity } }));
  const store = new Map<string, any>(), assign = vi.fn(), alert = vi.fn();
  const fetcher = vi.fn(async (url: string | URL) => {
    if (String(url) === issuer + '.well-known/jwks.json') {
      if (jwksFails) throw Error('offline');
      return new Response(JSON.stringify({ keys: [pair.jwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url) === 'https://backend.clevervet.tech/api/branches') return new Response('{}', { status: apiStatus });
    throw Error('unexpected URL');
  });
  vm.runInNewContext(script, { window: w, document: w.document, localStorage: w.localStorage,
    sessionStorage: w.sessionStorage, location: { origin: 'https://app.clevervet.tech', search: '', assign },
    URL, URLSearchParams, Uint8Array, TextEncoder, TextDecoder, crypto: webcrypto, AbortController, AbortSignal, Response, Headers, fetch: fetcher, atob, btoa, structuredClone,
    alert, GM_setValue: async (k: string, value: unknown) => { store.set(k, value); },
    setTimeout: (fn: () => void, ms: number) => ms === 2500 ? (fn(), 0) : setTimeout(fn, ms), clearTimeout });
  await tick();
  w.document.body.lastElementChild.click(); w.document.body.lastElementChild.click();
  for (let i = 0; i < 100 && !assign.mock.calls.length && !alert.mock.calls.length; i++) await new Promise(r => setTimeout(r, 10));
  return { assign, alert, fetcher, store, dom };
}
it('navigates once only after verifying both signed tokens and live access', async () => {
  const { assign, fetcher, store, dom } = await launchPair(await fixture());
  expect(assign).toHaveBeenCalledTimes(1);
  const target = new URL(assign.mock.calls[0][0] as string);
  expect(target.origin + target.pathname).toBe('https://app.vetbackend.space/');
  expect([...target.searchParams.keys()]).toEqual(['stayLaunch']);
  expect(store.get(key).launchId).toBe(target.searchParams.get('stayLaunch'));
  expect(fetcher.mock.calls.some(([url]) => String(url) === 'https://backend.clevervet.tech/api/branches')).toBe(true);
  dom.window.close();
});
it.each([
  ['mismatched subject', { idSubject: 'synthetic|other' }],
  ['wrong audience', { accessAudience: 'https://wrong.example' }],
  ['expired token', { expires: '-1m' }],
  ['bad signature', { keyMismatch: true }],
])('does not navigate for %s', async (_description, changes) => {
  const { assign, alert, dom } = await launchPair(await fixture(changes));
  expect(assign).not.toHaveBeenCalled(); expect(alert).toHaveBeenCalledTimes(1); dom.window.close();
});
it.each([[401, false], [200, true]])('does not navigate when live access or JWKS fails (%s, %s)', async (status, offline) => {
  const { assign, alert, dom } = await launchPair(await fixture(), status, offline);
  expect(assign).not.toHaveBeenCalled(); expect(alert).toHaveBeenCalledTimes(1); dom.window.close();
});
it('explicit launch stays on the original page when the required pair is absent', async () => {
  const dom = new JSDOM('<body></body>', { url: 'https://app.clevervet.tech/', runScripts: 'outside-only' });
  const w = dom.window as any;
  w.localStorage.setItem('current', JSON.stringify({ authzData: 'access.payload.signature', authnResult: {} }));
  const assign = vi.fn(), alert = vi.fn();
  vm.runInNewContext(script, { window: w, document: w.document, localStorage: w.localStorage,
    sessionStorage: w.sessionStorage, location: { origin: 'https://app.clevervet.tech', search: '', assign },
    URL, URLSearchParams, Uint8Array, TextEncoder, TextDecoder, crypto: webcrypto, alert, GM_setValue: async () => {},
    setTimeout: (fn: () => void) => { fn(); return 1; } });
  await tick();
  w.document.body.lastElementChild.click();
  await tick();
  expect(assign).not.toHaveBeenCalled();
  expect(alert).toHaveBeenCalledTimes(1);
  dom.window.close();
});
it('generates identical artifacts with stable identity and only the approved new target', () => {
  const source = readFileSync('../stay/mobile/DeepStay.source.js', 'utf8');
  expect(script).toContain("// @version      13.4.0");
  expect(readFileSync('../stay/mobile/DeepStay.user.js', 'utf8')).toBe(script);
  expect(source).toContain('// @name         newest — Stay Auth Bridge');
  expect(source).toContain('// @namespace    https://fork995.github.io/Test3/');
  expect(source).toContain('// @version      13.4.0');
  expect(source).toContain('// @match        https://app.vetbackend.space/*');
  expect(source).not.toContain('// @match        https://fork995.github.io/Test3/*');
  expect(source).toContain("const TARGET_URL = 'https://app.vetbackend.space/';");
});

it.each(['https://app.vetbackend.space.evil.example/', 'https://fork995.github.io/Test3/'])(
  'does not activate the app-side bridge at an unrelated origin %s', url => {
    const dom = new JSDOM('<body></body>', { url, runScripts: 'outside-only' });
    const w = dom.window as any;
    w.GM_getValue = vi.fn();
    w.GM_deleteValue = vi.fn();
    w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder;
  w.eval(script);
    w.dispatchEvent(new w.CustomEvent(ready));
    expect(w.document.getElementById('stay-import-btn')).toBeNull();
    expect(w.GM_getValue).not.toHaveBeenCalled();
    dom.window.close();
  },
);
