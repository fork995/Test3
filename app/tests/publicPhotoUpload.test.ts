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

  it("falls back to the old photo API only if the session route is missing", async () => {
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/api/auth/session")) return new Response(null, { status: 404 });
      expect(new Headers(init.headers).get("x-clevervet-id-token")).toBe(identity);
      return Response.json({ confirmed: true, photo });
    });
    const adapter = createPublicPhotoUpload(access, identity, fetchImpl as unknown as typeof fetch);
    await adapter.prepare();
    expect(await adapter.upload(id, jpeg)).toBe(photo);
  });

  it("recognizes a legacy backend when CORS hides the missing session route", async () => {
    const photoRequests: Headers[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/api/auth/session")) throw new TypeError("CORS");
      const auth = new Headers(init.headers);
      photoRequests.push(auth);
      return auth.has("x-clevervet-id-token") ? Response.json({ confirmed: true, photo })
        : Response.json({ error: "AUTH_REQUIRED" }, { status: 401 });
    });
    const adapter = createPublicPhotoUpload(access, identity, fetchImpl as unknown as typeof fetch);
    await adapter.prepare();
    expect(await adapter.upload(id, jpeg)).toBe(photo);
    expect(photoRequests).toHaveLength(2);
    expect(photoRequests[0].get("x-clevervet-id-token")).toBeNull();
    expect(photoRequests[1].get("x-clevervet-id-token")).toBe(identity);
    expect(photoRequests[1].get("x-request-id")).toBe(photoRequests[0].get("x-request-id"));
  });

  it("uses the current caller pair and emits one public POST with a UUID", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ confirmed: true, photo }));
    const adapter = createPublicPhotoUpload(access, identity, fetchImpl as unknown as typeof fetch);
    expect(await adapter.upload(id, jpeg)).toBe(photo);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://vetbackend.space/api/test/photo");
    expect(init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", body: jpeg,
      headers: { Authorization: `Bearer ${access}`, "X-CleverVet-ID-Token": identity, "X-Patient-Id": id,
        "X-Request-ID": expect.stringMatching(/^[0-9a-f-]{36}$/i), "Content-Type": "image/jpeg" } });
    adapter.close();
    await expect(adapter.upload(id, jpeg)).rejects.toThrow("завершена");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("rejects absent, expired, or unrelated ID tokens before contacting the backend", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    for (const token of [undefined, jwt("synthetic|other"), jwt("synthetic|vet", 1)]) {
      const adapter = createPublicPhotoUpload(access, token, fetchImpl);
      await expect(adapter.upload(id, jpeg)).rejects.toThrow("ID-токен");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([[401, "Войдите", "AUTH_INVALID"], [403, "не разрешил", "PATIENT_DENIED"],
    [413, "JPEG отклонён", "TOO_LARGE"], [429, "частоту", "RATE_LIMIT"]] as const)(
    "handles %i after checking membership without retrying or reconciling", async (status, message, error) => {
      const fetchImpl = vi.fn(async (url: string) => url.endsWith("/api/test/photo")
        ? Response.json({ error }, { status }) : Response.json([{ id, card }])) as unknown as typeof fetch;
      const source = fixtureWriteSession(access, fetchImpl, location, identity);
      await expect(source.uploadPhoto!(id, jpeg, "branch", "department")).rejects.toThrow(message);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      source.close();
    });

  it.each(["network", "invalid-confirmation", "server"])("reads the fresh card after %s without another POST", async failure => {
    const fetchImpl = vi.fn(async (url: string) => {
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
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenNthCalledWith(3, expect.stringMatching(/\/branches\/branch\/departments\/department\/patients$/),
      expect.objectContaining({ method: "GET", headers: expect.not.objectContaining({ "X-CleverVet-ID-Token": expect.anything() }) }));
    source.close();
  });

  it("surfaces the observed photo on a contradictory read-back and returns a confirmed matching photo", async () => {
    let remotePhoto = "";
    const fetchImpl = vi.fn(async (url: string) => url.endsWith("/api/test/photo")
      ? Response.json({ confirmed: true, photo })
      : Response.json([{ id, card, photo: remotePhoto }])) as unknown as typeof fetch;
    const source = fixtureWriteSession(access, fetchImpl, location, identity);
    await expect(source.uploadPhoto!(id, jpeg, "branch", "department")).rejects.toMatchObject({ observedPhoto: null });
    remotePhoto = photo;
    expect(await source.uploadPhoto!(id, jpeg, "branch", "department")).toBe(photo);
    source.close();
  });
});
