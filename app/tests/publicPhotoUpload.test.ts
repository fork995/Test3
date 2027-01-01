import { describe, expect, it, vi } from "vitest";
import { createPublicPhotoUpload } from "../src/photoBackend";
import { fixtureWriteSession } from "./writeAccessFixture";

const id = "00000000-0000-4000-8000-000000000001";
const location = { branchId: "branch", departmentId: "department" };
const card = { id: "synthetic-card", status: "ACTIVE" };
const photo = "https://storage.yandexcloud.net/clevervet-patient-photos/example.jpg";
const jpeg = new Blob([Uint8Array.from([255, 216, 255, 217])], { type: "image/jpeg" });
const jwt = (sub = "synthetic|vet", exp = Math.floor(Date.now() / 1000) + 3600) =>
  `header.${Buffer.from(JSON.stringify({ iss: "https://dev-l4aq9wjx.eu.auth0.com/", sub, exp })).toString("base64url")}.signature`;
const access = jwt(), identity = jwt("synthetic|vet", Math.floor(Date.now() / 1000) + 7200);

describe("public photo adapter", () => {
  it("uses a stable client session on authentication, uploads, restoration and logout", async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      const sessionId = new Headers(init.headers).get("x-clevervet-session-id");
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
      seen.push(sessionId!);
      return url.endsWith("/api/auth/session")
        ? init.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ active: true })
        : Response.json({ confirmed: true, photo });
    }) as unknown as typeof fetch;
    const a = createPublicPhotoUpload(access, identity, fetchImpl);
    await a.prepare();
    await a.upload(id, jpeg);
    a.close();
    const restored = createPublicPhotoUpload(access, undefined, fetchImpl);
    await restored.prepare();
    await restored.revoke();
    expect(new Set(seen).size).toBe(1);
    expect(seen).toHaveLength(4);
  });

  it("identifies each saved browser profile separately even with the same account", async () => {
    const seen: string[] = [];
    const storage = () => {
      const values = new Map<string, string>();
      return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) };
    };
    const a = storage(), b = storage();
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get("x-clevervet-session-id")!);
      return Response.json({ active: true });
    }) as unknown as typeof fetch;
    try {
      vi.stubGlobal("localStorage", a);
      await createPublicPhotoUpload(access, identity, fetchImpl).prepare();
      vi.stubGlobal("localStorage", b);
      await createPublicPhotoUpload(access, identity, fetchImpl).prepare();
      vi.stubGlobal("localStorage", a);
      await createPublicPhotoUpload(access, undefined, fetchImpl).prepare();
      expect(seen).toHaveLength(3);
      expect(seen[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(seen[1]).toMatch(/^[0-9a-f-]{36}$/);
      expect(seen[0]).not.toBe(seen[1]);
      expect(seen[0]).toBe(seen[2]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("registers once, restores with the stored access token and deletes only on explicit logout", async () => {
    let registered = false;
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      const auth = new Headers(init.headers);
      expect(auth.get("authorization")).toBe(`Bearer ${access}`);
      if (url.endsWith("/api/auth/session")) {
        if (init.method === "POST") {
          expect(auth.get("x-clevervet-id-token")).toBe(identity);
          registered = true;
        } else {
          expect(auth.has("x-clevervet-id-token")).toBe(false);
        }
        if (init.method === "DELETE") {
          registered = false;
          return new Response(null, { status: 204 });
        }
        return Response.json({ active: registered }, { status: registered ? 200 : 401 });
      }
      expect(auth.has("x-clevervet-id-token")).toBe(false);
      return registered ? Response.json({ confirmed: true, photo })
        : Response.json({ error: "SESSION_REQUIRED" }, { status: 401 });
    });
    const first = createPublicPhotoUpload(access, identity, fetchImpl as unknown as typeof fetch);
    await first.prepare();
    await first.prepare();
    expect(await first.upload(id, jpeg)).toBe(photo);
    first.close();
    expect(registered).toBe(true);
    const restored = createPublicPhotoUpload(access, undefined, fetchImpl as unknown as typeof fetch);
    await restored.prepare();
    expect(await restored.upload(id, jpeg)).toBe(photo);
    const removed = restored.revoke();
    restored.close();
    await removed;
    expect(registered).toBe(false);
    expect(fetchImpl.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "POST", "GET", "POST", "DELETE"]);
  });

  it.each(["missing", "cors", "unauthorized"])("does not fall back when session registration fails: %s", async failure => {
    const fetchImpl = vi.fn(async (url: string) => {
      expect(url).toMatch(/\/api\/auth\/session$/);
      if (failure === "cors") throw new TypeError("CORS");
      return Response.json({ error: "AUTH_REQUIRED" }, { status: failure === "missing" ? 404 : 401 });
    });
    const adapter = createPublicPhotoUpload(access, identity, fetchImpl as unknown as typeof fetch);
    await adapter.prepare();
    await expect(adapter.upload(id, jpeg)).rejects.toThrow("Сеанс загрузки фото");
    expect(fetchImpl.mock.calls.every(([url]) => url.endsWith("/api/auth/session"))).toBe(true);
  });

  it("uses the current caller pair and emits one public POST with a UUID", async () => {
    const fetchImpl = vi.fn(async (url: string, _init: RequestInit) =>
      url.endsWith("/api/auth/session") ? Response.json({ active: true }) : Response.json({ confirmed: true, photo }));
    const adapter = createPublicPhotoUpload(access, identity, fetchImpl as unknown as typeof fetch);
    expect(await adapter.upload(id, jpeg)).toBe(photo);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[1];
    expect(url).toBe("https://vetbackend.space/api/test/photo");
    expect(init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", body: jpeg,
      headers: { Authorization: `Bearer ${access}`, "X-CleverVet-Session-ID": expect.any(String), "X-Patient-Id": id,
        "X-Request-ID": expect.stringMatching(/^[0-9a-f-]{36}$/i), "Content-Type": "image/jpeg" } });
    expect(new Headers(init.headers).has("x-clevervet-id-token")).toBe(false);
    adapter.close();
    await expect(adapter.upload(id, jpeg)).rejects.toThrow("завершена");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not upload if no stored session exists for an absent, expired, or unrelated ID token", async () => {
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toMatch(/\/api\/auth\/session$/);
      expect(new Headers(init.headers).has("x-clevervet-id-token")).toBe(false);
      return Response.json({ error: "SESSION_REQUIRED" }, { status: 401 });
    });
    for (const token of [undefined, jwt("synthetic|other"), jwt("synthetic|vet", 1)]) {
      const adapter = createPublicPhotoUpload(access, token, fetchImpl as unknown as typeof fetch);
      await expect(adapter.upload(id, jpeg)).rejects.toThrow("Сеанс загрузки фото");
    }
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it.each([[401, "Войдите", "AUTH_INVALID"], [403, "не разрешил", "PATIENT_DENIED"],
    [413, "JPEG отклонён", "TOO_LARGE"], [429, "частоту", "RATE_LIMIT"]] as const)(
    "handles %i after checking membership without retrying or reconciling", async (status, message, error) => {
      const fetchImpl = vi.fn(async (url: string) => url.endsWith("/api/auth/session")
        ? Response.json({ active: true }) : url.endsWith("/api/test/photo")
          ? Response.json({ error }, { status }) : Response.json([{ id, card }])) as unknown as typeof fetch;
      const source = fixtureWriteSession(access, fetchImpl, location, identity);
      await expect(source.uploadPhoto!(id, jpeg, "branch", "department")).rejects.toThrow(message);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      source.close();
    });

  it.each(["network", "invalid-confirmation", "server"])("reads the fresh card after %s without another POST", async failure => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/api/auth/session")) return Response.json({ active: true });
      if (url.endsWith("/api/test/photo")) {
        if (failure === "network") throw new TypeError("disconnected");
        if (failure === "server") return Response.json({ error: "PATIENT_PUT_UNCONFIRMED" }, { status: 502 });
        return Response.json({ confirmed: false, photo });
      }
      return Response.json([{ id, card, photo }]);
    }) as unknown as typeof fetch;
    const source = fixtureWriteSession(access, fetchImpl, location, identity);
    await expect(source.uploadPhoto!(id, jpeg, "branch", "department")).rejects.toMatchObject({
      message: expect.stringContaining("Карточка перечитана"), observedPhoto: photo,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(fetchImpl).toHaveBeenNthCalledWith(4, expect.stringMatching(/\/branches\/branch\/departments\/department\/patients$/),
      expect.objectContaining({ method: "GET", headers: expect.not.objectContaining({ "X-CleverVet-ID-Token": expect.anything() }) }));
    source.close();
  });

  it("surfaces the observed photo on a contradictory read-back and returns a confirmed matching photo", async () => {
    let remotePhoto = "";
    const fetchImpl = vi.fn(async (url: string) => url.endsWith("/api/auth/session")
      ? Response.json({ active: true }) : url.endsWith("/api/test/photo")
        ? Response.json({ confirmed: true, photo })
        : Response.json([{ id, card, photo: remotePhoto }])) as unknown as typeof fetch;
    const source = fixtureWriteSession(access, fetchImpl, location, identity);
    await expect(source.uploadPhoto!(id, jpeg, "branch", "department")).rejects.toMatchObject({ observedPhoto: null });
    remotePhoto = photo;
    expect(await source.uploadPhoto!(id, jpeg, "branch", "department")).toBe(photo);
    source.close();
  });
});
