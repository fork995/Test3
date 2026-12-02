import assert from "node:assert/strict";
import { test } from "node:test";
import { Script } from "node:vm";
import { createAdminServer, createBrowserControl, hashAdminPassword, type BrowserControl } from "./admin.js";
import type { AdminOidcSession } from "./oidcSession.js";
import type { UploadPorts } from "./adminPhoto.js";

test("exited launch is reported as failed and can be restarted", async () => {
  const control = createBrowserControl(process.execPath, 300_000);
  assert.equal(control.start(), true);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await control.status()).phase, "failed");
  assert.equal(control.start(), true);
  await control.stop();
  assert.equal((await control.status()).phase, "stopped");
});

test("admin photo route requires cookie, CSRF, allowlist and explicit risk confirmation", async () => {
  const patientId = "0199b348-7e74-74bd-a1db-9988380ed670";
  const jpeg = Uint8Array.from([255,216,255,192,0,17,8,0,2,0,3,3,1,17,0,2,17,0,3,17,0,255,217]);
  let patient = { id: patientId, photo: "old", clinical: "synthetic" };
  let s3Put = 0;
  const oidc = { status: () => ({ authorization: "active", s3Credentials: true }),
    photoAuthority: async () => ({ accessToken: "synthetic", credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" }, expiresIn: 100 }) } as AdminOidcSession;
  const ports: UploadPorts = {
    async getPatient() { return { patient: { ...patient }, status: 200, ms: 1 }; },
    async putPatient(_token, _id, updated) { patient = updated as typeof patient; return { status: 200, ms: 1 }; },
    async putObject() { s3Put++; return { status: 200, ms: 1 }; },
    async headObject() { return { status: 200, ms: 1, size: jpeg.length }; },
  };
  const browser: BrowserControl = { start: () => true, stop: async () => {}, running: () => false, password: () => undefined,
    status: async () => ({ phase: "stopped" }) };
  const server = createAdminServer(await hashAdminPassword("synthetic-admin-password-123"), browser, oidc,
    { allowedIds: new Set([patientId]), ports });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No address");
    const base = `http://127.0.0.1:${address.port}`;
    const route = base + "/admin/photo/upload";
    const headers = { "Content-Type": "image/jpeg", "X-Patient-Id": patientId,
      "X-Patient-Url": `https://app.clevervet.tech/patients/${patientId}/treatment-board`,
      "X-Confirm-Conflict-Risk": "yes" };
    assert.equal((await fetch(route, { method: "POST", headers, body: jpeg })).status, 401);
    const login = await fetch(base + "/admin/login", { method: "POST", body: JSON.stringify({ password: "synthetic-admin-password-123" }) });
    const cookie = login.headers.get("set-cookie")?.split(";")[0]; assert.ok(cookie);
    const page = await (await fetch(base + "/admin", { headers: { Cookie: cookie } })).text();
    assert.match(page, /Загрузка фотографии/); assert.match(page, /Журнал загрузки · DEBUG/);
    const csrf = /const csrf="([A-Za-z0-9_-]+)"/.exec(page)?.[1]; assert.ok(csrf);
    assert.equal((await fetch(route, { method: "POST", headers: { ...headers, Cookie: cookie }, body: jpeg })).status, 403);
    assert.equal((await fetch(route, { method: "POST", headers: { ...headers, Cookie: cookie, "X-CSRF-Token": csrf,
      "X-Confirm-Conflict-Risk": "no" }, body: jpeg })).status, 400);
    assert.equal(s3Put, 0);
    const result = await fetch(route, { method: "POST", headers: { ...headers, Cookie: cookie, "X-CSRF-Token": csrf }, body: jpeg });
    assert.equal(result.status, 200); assert.equal(s3Put, 1);
    assert.equal((await result.json()).confirmed, true);
    const log = await (await fetch(base + "/admin/photo/events", { method: "POST", headers: { Cookie: cookie, "X-CSRF-Token": csrf } })).json();
    assert.ok(log.events.some((event: { message: string }) => event.message.includes("S3 PutObject")));
    assert.ok(log.events.every((event: { message: string }) => !event.message.includes("synthetic") && !event.message.includes(patientId)));
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("Test3 local route checks origin, caller, allowlist and request id before one upload", async () => {
  const patientId = "0199b348-7e74-74bd-a1db-9988380ed670";
  const jpeg = Uint8Array.from([255,216,255,192,0,17,8,0,2,0,3,3,1,17,0,2,17,0,3,17,0,255,217]);
  let patient = { id: patientId, photo: "old", clinical: "synthetic" };
  let s3Put = 0;
  const oidc = { authorizePhotoCaller: async (token: string) => {
    if (token === "expired") throw Error("CALLER_JWT_INVALID");
    if (token === "other") throw Error("CALLER_SUBJECT_DENIED");
    if (token !== "valid") throw Error("CLEVERVET_SESSION_UNAVAILABLE");
    return "synthetic-doctor";
  }, photoAuthority: async () => ({ accessToken: "synthetic", credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" }, expiresIn: 100 }) } as AdminOidcSession;
  const ports: UploadPorts = {
    async getPatient() { return { patient: { ...patient }, status: 200, ms: 1 }; },
    async putPatient(_token, _id, updated) { patient = updated as typeof patient; return { status: 200, ms: 1 }; },
    async putObject() { s3Put++; return { status: 200, ms: 1 }; },
    async headObject() { return { status: 200, ms: 1, size: jpeg.length }; },
  };
  const browser: BrowserControl = { start: () => true, stop: async () => {}, running: () => false, password: () => undefined,
    status: async () => ({ phase: "stopped" }) };
  const server = createAdminServer(await hashAdminPassword("synthetic-admin-password-123"), browser, oidc,
    { allowedIds: new Set([patientId]), ports });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address(); if (!address || typeof address === "string") throw Error("No address");
    const base = `http://127.0.0.1:${address.port}`;
    const origin = "https://fork995.github.io";
    const health = await fetch(base + "/api/test/health", { headers: { Origin: origin } });
    assert.equal(health.status, 200); assert.equal(health.headers.get("access-control-allow-origin"), origin);
    assert.deepEqual(await health.json(), { status: "available" });
    const preflight = await fetch(base + "/api/test/photo", { method: "OPTIONS", headers: { Origin: origin,
      "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type,x-patient-id,x-request-id,x-confirm-conflict-risk" } });
    assert.equal(preflight.status, 204); assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    assert.equal((await fetch(base + "/api/test/photo", { method: "OPTIONS", headers: { Origin: "https://evil.example",
      "Access-Control-Request-Method": "POST" } })).status, 403);
    const headers = { Origin: origin, Authorization: "Bearer valid", "Content-Type": "image/jpeg", "X-Patient-Id": patientId,
      "X-Request-ID": "0199b348-7e74-74bd-a1db-9988380ed672", "X-Confirm-Conflict-Risk": "yes" };
    const post = (override: Record<string, string> = {}, body: Uint8Array = jpeg) => fetch(base + "/api/test/photo", {
      method: "POST", headers: { ...headers, ...override }, body: Buffer.from(body) });
    assert.equal((await post({ Authorization: "" })).status, 401);
    assert.equal((await post({ Authorization: "Bearer expired" })).status, 401);
    assert.equal((await post({ Authorization: "Bearer other" })).status, 403);
    assert.equal((await post({ "X-Patient-Id": "0199b348-7e74-74bd-a1db-9988380ed673" })).status, 403);
    assert.equal((await post({ "X-Confirm-Conflict-Risk": "no" })).status, 400);
    assert.equal((await post({}, Uint8Array.from([255,216,255,217]))).status, 415);
    assert.equal(s3Put, 0);
    const result = await post(); assert.equal(result.status, 200); assert.equal((await result.json()).confirmed, true);
    assert.equal((await post()).status, 200); assert.equal(s3Put, 1);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("admin protects browser connection, token checks and VNC password", async () => {
  let running = false;
  const browser: BrowserControl = { start() { running = true; return true; },
    async stop() { running = false; }, running() { return running; }, password() { return running ? "a1b2c3d4" : undefined; },
    async status() { return { phase: running ? "ready" as const : "stopped" as const }; } };
  const server = createAdminServer(await hashAdminPassword("synthetic-admin-password-123"), browser);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No address");
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(base + "/admin/browser/attach", { method: "POST" })).status, 401);
    assert.equal((await fetch(base + "/admin/browser/insert-text", { method: "POST" })).status, 401);
    const login = await fetch(base + "/admin/login", { method: "POST",
      body: JSON.stringify({ password: "synthetic-admin-password-123" }) });
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const pageResponse = await fetch(base + "/admin", { headers: { Cookie: cookie } });
    assert.match(pageResponse.headers.get("content-security-policy") ?? "", /img-src data:/);
    const page = await pageResponse.text();
    const inlineScript = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(page)?.[1];
    assert.ok(inlineScript);
    assert.doesNotThrow(() => new Script(inlineScript));
    for (const stage of ["credentials", "module_import", "rfb_constructor", "websocket", "rfb_handshake", "connected"])
      assert.match(page, new RegExp(stage));
    assert.match(page, /new URL\('\/admin\/vnc\/websockify',location\.href\)/);
    const csrf = /const csrf="([A-Za-z0-9_-]+)"/.exec(page)?.[1];
    assert.ok(csrf);
    assert.match(page, /Подключить текущую сессию/);
    assert.match(page, /id="textOpen"[^>]*>Вставить текст/);
    assert.doesNotMatch(page, /localStorage|vnc\.html\?|[?&]password=/);
    assert.equal((await fetch(base + "/admin/browser/start", { method: "POST", headers: { Cookie: cookie } })).status, 403);
    assert.equal((await fetch(base + "/admin/browser/insert-text", { method: "POST", headers: { Cookie: cookie } })).status, 403);
    const headers = { Cookie: cookie, "X-CSRF-Token": csrf };
    assert.equal((await fetch(base + "/admin/browser/start", { method: "POST", headers })).status, 202);
    assert.equal((await fetch(base + "/admin/browser/insert-text", { method: "POST", headers, body: JSON.stringify({ text: "x".repeat(16001) }) })).status, 400);
    assert.equal((await fetch(base + "/admin/vnc/password", { method: "POST", headers: { Cookie: cookie } })).status, 403);
    const password = await fetch(base + "/admin/vnc/password", { method: "POST", headers });
    assert.equal(password.status, 200);
    assert.equal(password.headers.get("cache-control"), "no-store");
    assert.deepEqual(await password.json(), { password: "a1b2c3d4" });
    assert.equal((await fetch(base + "/admin/status", { headers: { Cookie: cookie, Origin: "https://other.example" } })).status, 403);
    assert.equal((await fetch(base + "/admin/oidc/start", { method: "POST", headers })).status, 404);
    assert.equal((await fetch(base + "/admin/oidc/callback?code=x&state=y", { headers: { Cookie: cookie } })).status, 403);
    assert.equal((await fetch(base + "/admin/check", { method: "POST", headers })).status, 401);
    assert.equal((await fetch(base + "/admin/browser/stop", { method: "POST", headers })).status, 200);
    assert.equal((await fetch(base + "/admin/vnc/password", { method: "POST", headers })).status, 409);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
