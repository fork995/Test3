// @vitest-environment jsdom
import { stubWriteFetch } from "./writeAccessFixture";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { AUTH_SESSION_KEY, saveSession } from "../src/authSession";
import { STAY_TOKEN_EVENT } from "../src/stayAuth";

let container: HTMLDivElement;
let root: Root;

function jwt(exp = Math.floor(Date.now() / 1000) + 3600, subject?: string) {
  const payload = btoa(JSON.stringify({ exp, ...(subject ? { iss: "https://dev-l4aq9wjx.eu.auth0.com/", sub: subject } : {}) }))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return `synthetic.${payload}.not-a-signature`;
}

function response(status = 200, body: unknown = []) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  history.replaceState(null, "", "/Test2/");
  localStorage.clear();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function render() {
  await act(async () => {
    root.render(<App />);
    await Promise.resolve();
  });
}

it("hides unavailable local practice links in the published build", async () => {
  vi.stubEnv("LOCAL_BUILD", "true");
  vi.stubEnv("PUBLIC_BUILD", "true");
  await render();
  expect(container.querySelector('a[href="/demo/"]')).toBeNull();
  expect(container.textContent).toContain("Примеры Test3");
});

it("keeps the practice link in the local build", async () => {
  vi.stubEnv("LOCAL_BUILD", "true");
  vi.stubEnv("PUBLIC_BUILD", "false");
  await render();
  expect(container.querySelector('a[href="/demo/"]')).not.toBeNull();
});

async function remount() {
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
}

async function stayLogin(token: string, idToken?: string) {
  await render();
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(STAY_TOKEN_EVENT, {
        detail: {
          version: 1,
          token,
          idToken,
          capturedAt: Date.now(),
          expiresAt: Date.now() + 3_600_000,
        },
      }),
    );
    await Promise.resolve();
  });
}

function button(name: string) {
  const result = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent?.trim() === name,
  );
  if (!result) throw new Error(`Missing button: ${name}`);
  return result;
}

it("saves a verified Stay login and restores it after the tab is reopened", async () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = jwt(exp, "test|vet"), idToken = jwt(exp + 300, "test|vet");
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/auth/session")) {
      const requestHeaders = new Headers(init?.headers);
      expect(requestHeaders.get("authorization")).toBe(`Bearer ${token}`);
      expect(requestHeaders.get("x-clevervet-id-token")).toBe(init?.method === "POST" ? idToken : null);
      return init?.method === "DELETE" ? new Response(null, { status: 204 }) : response(200, { active: true });
    }
    expect(url).toBe("https://backend.clevervet.tech/api/branches");
    return response();
  });
  stubWriteFetch(fetcher);
  await stayLogin(token, idToken);
  expect(JSON.parse(localStorage.getItem(AUTH_SESSION_KEY)!)).toMatchObject({
    version: 1,
    accessToken: token,
  });
  expect(localStorage.getItem(AUTH_SESSION_KEY)).not.toContain(idToken);
  expect(container.querySelector(".bottom-nav")).not.toBeNull();

  await remount();
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith("/auth/session")).map(([, init]) => init?.method))
    .toEqual(["POST", "GET"]);
  expect(container.querySelector(".bottom-nav")).not.toBeNull();
  expect(container.querySelector("#jwt")).toBeNull();
  const settings = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find(node => node.textContent?.includes("Настройки"));
  await act(async () => settings!.click());
  await act(async () => button("Выйти и очистить данные").click());
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith("/auth/session")).map(([, init]) => init?.method))
    .toEqual(["POST", "GET", "DELETE"]);
});

it("shows restoration instead of flashing the login form", async () => {
  saveSession(jwt(), Date.now() + 3_600_000);
  let resolve!: (value: Response) => void;
  stubWriteFetch(vi.fn(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    ),
  );
  await render();
  expect(container.textContent).toContain("Восстановление сессии");
  expect(container.querySelector("#jwt")).toBeNull();
  await act(async () => resolve(response()));
  expect(container.querySelector(".bottom-nav")).not.toBeNull();
});

it("clears a restored session on 401 but retains it on 403", async () => {
  saveSession(jwt(), Date.now() + 3_600_000);
  stubWriteFetch(vi.fn(async () => response(401)));
  await render();
  expect(localStorage.getItem(AUTH_SESSION_KEY)).toBeNull();
  expect(container.querySelector("#jwt")).not.toBeNull();

  await act(async () => root.unmount());
  root = createRoot(container);
  saveSession(jwt(), Date.now() + 3_600_000);
  stubWriteFetch(vi.fn(async () => response(403)));
  await render();
  expect(localStorage.getItem(AUTH_SESSION_KEY)).not.toBeNull();
  expect(container.textContent).toContain("Повторить проверку");
});

it("retains a potentially valid session after a temporary network error", async () => {
  saveSession(jwt(), Date.now() + 3_600_000);
  stubWriteFetch(vi.fn(async () => {
      throw new TypeError("private network detail");
    }),
  );
  await render();
  expect(localStorage.getItem(AUTH_SESSION_KEY)).not.toBeNull();
  expect(container.textContent).toContain("Сохранённая сессия не удалена");
  expect(container.textContent).not.toContain("private network detail");
});

it("explicit logout clears memory and persistent authentication", async () => {
  stubWriteFetch(vi.fn(async () => response()));
  await stayLogin(jwt());
  const settings = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent?.includes("Настройки"),
  );
  expect(settings).toBeDefined();
  await act(async () => settings!.click());
  await act(async () => button("Выйти и очистить данные").click());
  expect(localStorage.getItem(AUTH_SESSION_KEY)).toBeNull();
  expect(container.querySelector("#jwt")).not.toBeNull();
});

it("synchronizes an explicit logout from another tab", async () => {
  stubWriteFetch(vi.fn(async () => response()));
  await stayLogin(jwt());
  await act(async () => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: AUTH_SESSION_KEY,
        oldValue: "saved",
        newValue: null,
      }),
    );
  });
  expect(container.querySelector("#jwt")).not.toBeNull();
  expect(container.textContent).toContain("другой вкладке");
});

it("keeps the verified in-memory session when localStorage is blocked", async () => {
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Blocked", "SecurityError");
  });
  stubWriteFetch(vi.fn(async () => response()));
  await stayLogin(jwt());
  expect(container.querySelector(".bottom-nav")).not.toBeNull();
  expect(container.textContent).toContain("Safari не разрешил сохранить сессию");
  set.mockRestore();
});

it("does not accept a competing Stay token while restoration is in progress", async () => {
  const saved = jwt();
  const competing = jwt(Math.floor(Date.now() / 1000) + 7200);
  saveSession(saved, Date.now() + 3_600_000);
  let resolve!: (value: Response) => void;
  const fetcher = vi.fn(
    () =>
      new Promise<Response>((done) => {
        resolve = done;
      }),
  );
  stubWriteFetch(fetcher);
  await render();
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(STAY_TOKEN_EVENT, {
        detail: {
          version: 1,
          token: competing,
          capturedAt: Date.now(),
          expiresAt: Date.now() + 7_200_000,
        },
      }),
    );
    resolve(response());
  });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(JSON.parse(localStorage.getItem(AUTH_SESSION_KEY)!).accessToken).toBe(
    saved,
  );
});

it.each([30, 120, 180, 300, 900, 1800])('restores a valid session after %s seconds and lifecycle events', async (seconds) => {
  vi.useFakeTimers();
  const start = Date.now();
  stubWriteFetch(vi.fn(async () => response()));
  await stayLogin(jwt(Math.floor((start + 7_200_000) / 1000)));
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(seconds * 1000);
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('focus'));
  });
  expect(container.querySelector('.bottom-nav')).not.toBeNull();
  await remount();
  expect(container.querySelector('.bottom-nav')).not.toBeNull();
  vi.useRealTimers();
});

it('blocks automatic login after logout and allows an explicit new Stay transfer', async () => {
  const token = jwt();
  const fetcher = vi.fn(async () => response());
  stubWriteFetch(fetcher);
  await stayLogin(token);
  const settings = [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.includes('Настройки'))!;
  await act(async () => settings.click());
  await act(async () => button('Выйти и очистить данные').click());
  const detail = { version: 1, token, capturedAt: Date.now(), expiresAt: Date.now() + 180000 };
  await act(async () => { window.dispatchEvent(new CustomEvent(STAY_TOKEN_EVENT, { detail })); });
  expect(fetcher).toHaveBeenCalledTimes(1);
  await remount();
  await act(async () => { window.dispatchEvent(new CustomEvent(STAY_TOKEN_EVENT, { detail })); });
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => { window.dispatchEvent(new CustomEvent(STAY_TOKEN_EVENT, { detail: { ...detail, manual: true } })); });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(container.querySelector('.bottom-nav')).not.toBeNull();
});


it("opens an explicit Stay launch with the new account, not the previously saved one", async () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const old = jwt(exp, "test|old"), fresh = jwt(exp, "test|new"), identity = jwt(exp + 300, "test|new");
  saveSession(old, exp * 1000);
  const launch = "a".repeat(32);
  history.replaceState(null, "", `/Test3/?stayLaunch=${launch}`);
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    expect(h.get("authorization")).toBe(`Bearer ${fresh}`);
    if (url.endsWith("/auth/session")) {
      expect(init?.method).toBe("POST");
      expect(h.get("x-clevervet-id-token")).toBe(identity);
      return response(200, { active: true });
    }
    expect(url).toBe("https://backend.clevervet.tech/api/branches");
    return response();
  });
  stubWriteFetch(fetcher);
  await render();
  expect(fetcher).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem(AUTH_SESSION_KEY)!).accessToken).toBe(old);
  const detail = { version: 1, token: fresh, idToken: identity, capturedAt: Date.now(),
    expiresAt: Date.now() + 180000, manual: true };
  await act(async () => window.dispatchEvent(new CustomEvent(STAY_TOKEN_EVENT, { detail: { ...detail, launchId: "b".repeat(32) } })));
  expect(fetcher).not.toHaveBeenCalled();
  await act(async () => window.dispatchEvent(new CustomEvent(STAY_TOKEN_EVENT, { detail: { ...detail, launchId: launch } })));
  expect(container.querySelector(".bottom-nav")).not.toBeNull();
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith("/auth/session"))).toHaveLength(1);
  expect(JSON.parse(localStorage.getItem(AUTH_SESSION_KEY)!).accessToken).toBe(fresh);
  expect(location.search).toBe("");
});

it("keeps the previous account hidden during an explicit local launch and explains how to sign in", async () => {
  vi.stubEnv("LOCAL_BUILD", "true");
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const old = jwt(exp, "test|old"), fresh = jwt(exp, "test|new"), identity = jwt(exp + 300, "test|new");
  saveSession(old, exp * 1000);
  const launch = "a".repeat(32);
  history.replaceState(null, "", `/?stayLaunch=${launch}`);
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${fresh}`);
    return url.endsWith("/auth/session") ? response(200, { active: true }) : response();
  });
  stubWriteFetch(fetcher);
  await render();
  expect(container.textContent).toContain("Откройте оригинальный CleverVet");
  expect(container.querySelector(".bottom-nav")).toBeNull();
  expect(container.querySelector('input[type="password"]')).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  const detail = { version: 1, token: fresh, idToken: identity, capturedAt: Date.now(),
    expiresAt: Date.now() + 180000, manual: true };
  await act(async () => window.dispatchEvent(new CustomEvent(STAY_TOKEN_EVENT, { detail: { ...detail, launchId: "b".repeat(32) } })));
  expect(fetcher).not.toHaveBeenCalled();
  await act(async () => window.dispatchEvent(new CustomEvent(STAY_TOKEN_EVENT, { detail: { ...detail, launchId: launch } })));
  expect(container.querySelector(".bottom-nav")).not.toBeNull();
  expect(JSON.parse(localStorage.getItem(AUTH_SESSION_KEY)!).accessToken).toBe(fresh);
  expect(location.search).toBe("");
});
