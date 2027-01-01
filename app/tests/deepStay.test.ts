import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
// jsdom is already a test dependency; the project does not install its type package.
// @ts-expect-error jsdom declarations are not installed
import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';
const script = readFileSync('../stay/DeepStay.txt', 'utf8');
const key = 'clevervet_test3_auth_bridge_v1';
const ready = 'clevervet-mobile:test3-stay-ready:v1';
const token = 'clevervet-mobile:test3-stay-token:v1';
const bridge = 'clevervet-mobile:test3-stay-bridge-ready:v1';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function setup(before: boolean, blocked = false, launch?: string, storedLaunch?: string) {
  const url = new URL('https://fork995.github.io/Test3/');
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
it('original button navigates once after a successful handoff and never puts credentials in the URL', async () => {
  const dom = new JSDOM('<body></body>', { url: 'https://app.clevervet.tech/', runScripts: 'outside-only' });
  const w = dom.window as any;
  w.localStorage.setItem('current', JSON.stringify({ authzData: 'access.payload.signature',
    authnResult: { id_token: 'identity.payload.signature' } }));
  const store = new Map<string, any>();
  const assign = vi.fn();
  vm.runInNewContext(script, { window: w, document: w.document, localStorage: w.localStorage,
    sessionStorage: w.sessionStorage, location: { origin: 'https://app.clevervet.tech', search: '', assign },
    URL, URLSearchParams, Uint8Array, crypto: webcrypto, alert: vi.fn(),
    GM_setValue: async (k: string, value: unknown) => { store.set(k, value); },
    setTimeout: (fn: () => void) => { fn(); return 1; } });
  await tick();
  const hint = w.document.body.lastElementChild;
  hint.click(); hint.click();
  await tick();
  expect(assign).toHaveBeenCalledTimes(1);
  const target = new URL(assign.mock.calls[0][0] as string);
  expect(target.origin + target.pathname).toBe('https://fork995.github.io/Test3/');
  expect([...target.searchParams.keys()]).toEqual(['stayLaunch']);
  expect(store.get(key).launchId).toBe(target.searchParams.get('stayLaunch'));
  expect(target.href).not.toContain('payload');
  dom.window.close();
});

it('explicit launch stays on the original page when the required pair is absent', async () => {
  const dom = new JSDOM('<body></body>', { url: 'https://app.clevervet.tech/', runScripts: 'outside-only' });
  const w = dom.window as any;
  w.localStorage.setItem('current', JSON.stringify({ authzData: 'access.payload.signature', authnResult: {} }));
  const assign = vi.fn(), alert = vi.fn();
  vm.runInNewContext(script, { window: w, document: w.document, localStorage: w.localStorage,
    sessionStorage: w.sessionStorage, location: { origin: 'https://app.clevervet.tech', search: '', assign },
    URL, URLSearchParams, Uint8Array, crypto: webcrypto, alert, GM_setValue: async () => {},
    setTimeout: (fn: () => void) => { fn(); return 1; } });
  await tick();
  w.document.body.lastElementChild.click();
  await tick();
  expect(assign).not.toHaveBeenCalled();
  expect(alert).toHaveBeenCalledTimes(1);
  dom.window.close();
});
