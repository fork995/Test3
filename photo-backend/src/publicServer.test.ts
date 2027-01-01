import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import sharp from "sharp";
import { createScopedUploadPorts, UploadError, type UploadPorts } from "./adminPhoto.js";
import { audience, issuer, originalClientId } from "./oidcSession.js";
import { PhotoSessions, sessionLifetime } from "./photoSessions.js";
import { PhotoMonitor } from "./photoMonitor.js";
import { allowAppOriginFromConfig, createPublicServer, parseLegacyGrants, parsePhotoPolicy, verifyPhotoAccess, verifyPhotoIdentity } from "./publicServer.js";

const location = { branchId: randomUUID(), departmentId: randomUUID() };
const rule = { subject: "synthetic|vet", ...location };
const patientId = randomUUID();
const activeCard: { id: string; status: string } = { id: randomUUID(), status: "ACTIVE" };
const origin = "https://fork995.github.io";
const trusted = await generateKeyPair("RS256");
const other = await generateKeyPair("RS256");
const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: "blue" } }).jpeg().toBuffer();
const headers = {
  origin, "content-type": "image/jpeg", "x-patient-id": patientId, "x-request-id": randomUUID(),
  "x-clevervet-id-token": await jwt(originalClientId), authorization: `Bearer ${await jwt(audience)}`,
};

async function jwt(aud: string, { subject = rule.subject, expires = "10m", key = trusted.privateKey,
  iss = issuer, expiration = undefined as number | undefined } = {}) {
  return new SignJWT({ "https://storage.yandexcloud.net/credentials": {
    accessKeyId: "synthetic-access", secretAccessKey: "synthetic-secret", ...(expiration ? { expiration } : {}),
  } }).setProtectedHeader({ alg: "RS256" }).setSubject(subject).setIssuer(iss)
    .setAudience(aud).setIssuedAt().setExpirationTime(expires).sign(key);
}

async function setup(t: TestContext, { enabled = true, etag = '"version"' as string | null, putStatus = 200,
  getDenied = false, changeBeforePut = false, ambiguousPut = false, applied = undefined as boolean | undefined,
  card = activeCard as typeof activeCard | null, cardBeforePut = undefined as typeof activeCard | null | undefined,
  policy = [rule], upstreamPatientId = patientId, patientLocation = location, locationBeforePut = undefined as typeof location | undefined,
  patientIdBeforePut = undefined as string | undefined, listStatus = 200, invalidList = false,
  sessions = undefined as PhotoSessions | undefined, legacy = false, authorizations = [headers.authorization],
  storageError = undefined as Error | undefined, allowAppOrigin = false, monitor = undefined as PhotoMonitor | undefined } = {}) {
  const calls: string[] = [];
  const upstreamAuthorizations: (string | null)[] = [];
  const locationsQueried: string[] = [];
  let photo: string | undefined;
  let size: number | undefined;
  let unrelated = "before";
  let currentCard = card;
  let currentLocation = patientLocation;
  let detailId: string = upstreamPatientId;
  const departmentPath = (scope: typeof location) => `/api/branches/${scope.branchId}/departments/${scope.departmentId}/patients`;
  const cleverVet: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://backend.clevervet.tech");
    const requestHeaders = new Headers(init?.headers);
    const authorization = requestHeaders.get("authorization");
    assert.ok(authorization && authorizations.includes(authorization));
    upstreamAuthorizations.push(authorization);
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    if (url.pathname.endsWith("/patients")) {
      calls.push("LIST");
      locationsQueried.push(url.pathname);
      if (listStatus !== 200) return new Response(null, { status: listStatus });
      if (invalidList) return Response.json({ patients: [] });
      return Response.json(url.pathname === departmentPath(currentLocation) ? [{ id: upstreamPatientId }] : []);
    }
    assert.equal(url.pathname, `${departmentPath(patientLocation)}/${upstreamPatientId}`);
    if (init?.method !== "PUT") {
      calls.push("GET");
      if (getDenied) return new Response(null, { status: 403 });
      return Response.json({ id: detailId, photo, unrelated, card: currentCard }, {
        headers: etag === null ? {} : { etag },
      });
    }
    calls.push("PUT");
    assert.equal(requestHeaders.get("if-match"), etag?.startsWith('"') ? etag : null);
    assert.equal(typeof init.body, "string");
    const patient = JSON.parse(init.body as string);
    assert.deepEqual(patient, { id: upstreamPatientId, photo: patient.photo, card: currentCard,
      unrelated: changeBeforePut ? "fresh" : "before" });
    if (applied ?? putStatus === 200) photo = patient.photo;
    if (ambiguousPut) throw Error("Response lost");
    return new Response(null, { status: putStatus });
  };
  const storage: Pick<UploadPorts, "putObject" | "headObject"> = {
    async putObject(credentials, _key, bytes) {
      calls.push("S3 PUT");
      if (storageError) throw storageError;
      assert.equal(credentials.accessKeyId, "synthetic-access");
      assert.equal(credentials.secretAccessKey, "synthetic-secret");
      assert.equal((await sharp(bytes).metadata()).format, "jpeg");
      size = bytes.length;
      return { status: 200, ms: 1 };
    },
    async headObject() {
      calls.push("S3 HEAD");
      if (changeBeforePut) unrelated = "fresh";
      if (cardBeforePut !== undefined) currentCard = cardBeforePut;
      if (locationBeforePut !== undefined) currentLocation = locationBeforePut;
      if (patientIdBeforePut !== undefined) detailId = patientIdBeforePut;
      return { status: 200, ms: 1, size };
    },
  };
  const server = createPublicServer({ policy: enabled && !legacy ? policy : [], sessions, allowAppOrigin, monitor,
    ...(legacy ? { legacyGrants: parseLegacyGrants(JSON.stringify([{ ...rule, patientId }])) } : {}),
    ports: locations => ({ ...createScopedUploadPorts(locations, cleverVet), ...storage }),
    fixedPorts: () => ({ ...createScopedUploadPorts([location], cleverVet), ...storage }),
    verifyAccess: access => verifyPhotoAccess(access, async () => trusted.publicKey),
    verify: (access, id) => verifyPhotoIdentity(access, id, async () => trusted.publicKey) });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const path = base + "/api/test/photo";
  const post = (values: HeadersInit = headers, bytes: Uint8Array = jpeg) => fetch(path,
    { method: "POST", headers: values, body: Buffer.from(bytes) });
  return { base, path, post, calls, locationsQueried, departmentPath, upstreamAuthorizations };
}

test("health exposes only availability and writes are disabled without a policy", async t => {
  const { base, post } = await setup(t, { enabled: false });
  assert.deepEqual(await (await fetch(base + "/api/health")).json(), { status: "ok" });
  assert.equal((await post()).status, 404);
  for (const path of ["/admin", "/health", "/api/mock/patients/a/photo", "/api/health?details=1"]) {
    assert.equal((await fetch(base + path)).status, 404);
  }
});

function sessionFile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "photo-session-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { file: join(dir, "sessions.aead"), key: randomBytes(32) };
}

function authCall(base: string, method: string, idToken?: string, authorization = headers.authorization, clientId?: string) {
  return fetch(base + "/api/auth/session", { method, headers: {
    origin, authorization, ...(idToken ? { "x-clevervet-id-token": idToken } : {}),
    ...(clientId ? { "x-clevervet-session-id": clientId } : {}),
  } });
}

test("registers encrypted credentials, restores them after restart and keeps the approved legacy patient scope", async t => {
  const { file, key } = sessionFile(t);
  const first = await setup(t, { sessions: new PhotoSessions(file, key), legacy: true });
  const mismatched = await jwt(originalClientId, { subject: "synthetic|different" });
  assert.equal((await authCall(first.base, "POST", mismatched)).status, 401);
  const registered = await authCall(first.base, "POST", headers["x-clevervet-id-token"]);
  assert.equal(registered.status, 200);
  const state = await registered.json();
  assert.equal(state.active, true);
  assert.equal(state.expiresAt - state.updatedAt, sessionLifetime);
  assert.equal(state.storageExpiresAt, null);
  const disk = readFileSync(file);
  for (const secret of [headers["x-clevervet-id-token"], headers.authorization.slice(7), "synthetic-secret"]) {
    assert.equal(JSON.stringify(state).includes(secret), false);
    assert.equal(disk.includes(secret), false);
  }
  const restored = await setup(t, { sessions: new PhotoSessions(file, key), legacy: true });
  const status = await authCall(restored.base, "GET");
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), state);
  const anotherBearer = `Bearer ${await jwt(audience, { expires: "12m" })}`;
  assert.equal((await authCall(restored.base, "GET", undefined, anotherBearer)).status, 401);
  assert.equal((await authCall(restored.base, "DELETE", undefined, anotherBearer)).status, 204);
  const otherSubject = "synthetic|not-allowed";
  assert.equal((await authCall(restored.base, "POST", await jwt(originalClientId, { subject: otherSubject }),
    `Bearer ${await jwt(audience, { subject: otherSubject })}`)).status, 403);
  const noId: Partial<typeof headers> = { ...headers };
  delete noId["x-clevervet-id-token"];
  assert.equal((await restored.post({ ...noId, "x-patient-id": randomUUID() } as HeadersInit)).status, 403);
  assert.deepEqual(restored.calls, []);
  assert.equal((await restored.post(noId as HeadersInit)).status, 200);
  assert.equal((await authCall(restored.base, "DELETE")).status, 204);
  assert.equal((await restored.post(noId as HeadersInit)).status, 401);
  const afterLogout = await setup(t, { sessions: new PhotoSessions(file, key) });
  assert.equal((await authCall(afterLogout.base, "GET")).status, 401);
});

test("rejects expired access, ID and signed storage credentials and a corrupted session file", async t => {
  const { file, key } = sessionFile(t);
  const server = await setup(t, { sessions: new PhotoSessions(file, key) });
  const expiredAccess = `Bearer ${await jwt(audience, { expires: "-1m" })}`;
  assert.equal((await authCall(server.base, "POST", headers["x-clevervet-id-token"], expiredAccess)).status, 401);
  assert.equal((await authCall(server.base, "POST", await jwt(originalClientId, { expires: "-1m" }))).status, 401);
  const expiration = Math.floor(Date.now() / 1000) - 600;
  const expiredStorage = await authCall(server.base, "POST", await jwt(originalClientId, { expiration }));
  assert.deepEqual(await expiredStorage.json(), { error: "S3_CREDENTIALS_EXPIRED" });
  assert.equal((await authCall(server.base, "POST", headers["x-clevervet-id-token"])).status, 200);
  const ciphertext = readFileSync(file);
  ciphertext[ciphertext.length - 1] ^= 1;
  writeFileSync(file, ciphertext);
  for (const backend of [server, await setup(t, { sessions: new PhotoSessions(file, key) })]) {
    const response = await authCall(backend.base, "GET");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "SESSION_STORAGE_UNAVAILABLE" });
    assert.deepEqual(backend.calls, []);
  }
});

test("new token pairs replace existing sessions, identical pairs keep the deadline and 24 hours is enforced", async t => {
  const { file, key } = sessionFile(t);
  let now = Date.now();
  const storage = new PhotoSessions(file, key, () => now);
  const { base } = await setup(t, { sessions: storage });
  const old = `Bearer ${await jwt(audience, { expires: "2d" })}`;
  const oldId = await jwt(originalClientId, { expires: "2d" });
  const first = await (await authCall(base, "POST", oldId, old)).json();
  now += 1000;
  assert.deepEqual(await (await authCall(base, "POST", oldId, old)).json(), first);
  const fresh = `Bearer ${await jwt(audience, { expires: "3d" })}`;
  const freshId = await jwt(originalClientId, { expires: "3d" });
  const updated = await (await authCall(base, "POST", freshId, fresh)).json();
  assert.equal(updated.createdAt, first.createdAt);
  assert.equal(updated.updatedAt, now);
  assert.equal(updated.expiresAt, now + sessionLifetime);
  assert.equal((await authCall(base, "POST", oldId, old)).status, 409);
  assert.equal((await authCall(base, "GET", undefined, old)).status, 401);
  now += sessionLifetime;
  storage.prune();
  assert.equal((await authCall(base, "GET", undefined, fresh)).status, 401);
  assert.equal(new PhotoSessions(file, key, () => now).get(rule.subject, fresh.slice(7)), undefined);
});

test("preflight permits only Pages, POST and the upload headers", async t => {
  const { path } = await setup(t);
  const preflight = (values: Record<string, string>) => fetch(path, { method: "OPTIONS", headers: values });
  const values = { origin, "access-control-request-method": "POST",
    "access-control-request-headers": "authorization,x-clevervet-id-token,content-type,x-request-id,x-patient-id" };
  const accepted = await preflight(values);
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers.get("access-control-allow-origin"), origin);
  assert.equal(accepted.headers.get("access-control-allow-credentials"), null);
  assert.equal((await preflight({ ...values, origin: "https://other.invalid" })).status, 403);
  assert.equal((await preflight({ ...values, "access-control-request-method": "PUT" })).status, 403);
  assert.equal((await preflight({ ...values, "access-control-request-headers": "cookie" })).status, 403);
});

test("rejects absent, expired, wrong audience, issuer, signature and mismatched subject JWTs", async t => {
  const { post, calls } = await setup(t);
  assert.equal((await post({ ...headers, authorization: "" })).status, 401);
  assert.equal((await post({ ...headers, "x-clevervet-id-token": "" })).status, 401);
  for (const aud of [audience, originalClientId]) {
    for (const token of [await jwt(aud, { expires: "-2m" }), await jwt("wrong"),
      await jwt(aud, { key: other.privateKey }), await jwt(aud, { iss: "https://other.invalid/" }),
      await jwt(aud, { subject: "synthetic|different" })]) {
      const response = await post({ ...headers, ...(aud === audience
        ? { authorization: `Bearer ${token}` } : { "x-clevervet-id-token": token }) });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "AUTH_INVALID" });
    }
  }
  assert.equal((await post({ ...headers, "x-patient-id": "../invalid" })).status, 403);
  assert.deepEqual(calls, []);
});

test("rejects a malformed JPEG and oversized body before any upstream operation", async t => {
  const { path, post, calls } = await setup(t);
  assert.equal((await post(headers, Buffer.from([255, 216, 255, 217]))).status, 415);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const upload = request(path, { method: "POST", headers: { ...headers, "Content-Length": 8 * 1024 * 1024 + 1 } },
      response => { response.resume(); resolve(response.statusCode); });
    upload.on("error", reject);
    upload.end();
  });
  assert.equal(status, 413);
  assert.deepEqual(calls, []);
});

test("checks access before S3", async t => {
  const denied = await setup(t, { getDenied: true });
  assert.equal((await denied.post()).status, 403);
  assert.deepEqual(denied.calls, ["LIST", "GET"]);
});

test("accepts a newly admitted patient in an employee's second approved department", async t => {
  const otherRule = { ...rule, departmentId: randomUUID() };
  const upstreamPatientId = randomUUID();
  const { post, calls, locationsQueried, departmentPath } = await setup(t, {
    policy: [rule, otherRule], patientLocation: otherRule, upstreamPatientId,
  });
  const response = await post({ ...headers, "x-patient-id": upstreamPatientId.toUpperCase() });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).confirmed, true);
  assert.deepEqual(calls, ["LIST", "LIST", "GET", "S3 PUT", "S3 HEAD", "LIST", "GET", "PUT", "GET"]);
  assert.deepEqual(locationsQueried, [departmentPath(rule), departmentPath(otherRule), departmentPath(otherRule)]);
});

test("a valid token pair and a readable active card do not grant writes to another employee", async t => {
  const { post, calls } = await setup(t);
  const subject = "synthetic|no-photo-grant";
  const response = await post({ ...headers, authorization: `Bearer ${await jwt(audience, { subject })}`,
    "x-clevervet-id-token": await jwt(originalClientId, { subject }) });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "PATIENT_DENIED" });
  assert.deepEqual(calls, []);
});

test("denies a patient in another branch, department or an approved scope of a different employee", async t => {
  const otherRule = { ...rule, subject: "synthetic|other-vet", departmentId: randomUUID() };
  for (const patientLocation of [{ ...location, branchId: randomUUID() }, otherRule]) {
    const { post, calls, locationsQueried, departmentPath } = await setup(t, { patientLocation, policy: [rule, otherRule] });
    const response = await post();
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "PATIENT_DENIED" });
    assert.deepEqual(calls, ["LIST"]);
    assert.deepEqual(locationsQueried, [departmentPath(rule)]);
  }
});

test("membership must be confirmed by an available department list", async t => {
  for (const [options, status, error] of [
    [{ listStatus: 403 }, 403, "PATIENT_DENIED"],
    [{ listStatus: 503 }, 502, "PATIENT_LIST_HTTP_503"],
    [{ invalidList: true }, 502, "PATIENT_LIST_FORMAT_UNEXPECTED"],
  ] as const) {
    const { post, calls } = await setup(t, options);
    const response = await post();
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
    assert.deepEqual(calls, ["LIST"]);
  }
});

test("requires a confirmed active medical card before uploading any bytes to S3", async t => {
  for (const card of [null, { ...activeCard, status: "DISCHARGED" }, { ...activeCard, status: "ARCHIVED" },
    { ...activeCard, status: "UNKNOWN" }, { ...activeCard, id: "" }]) {
    const { post, calls } = await setup(t, { card });
    const response = await post();
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "PATIENT_CARD_NOT_ACTIVE" });
    assert.deepEqual(calls, ["LIST", "GET"]);
  }
});

test("does not send PUT after discharge or a change of active medical card during upload", async t => {
  for (const [cardBeforePut, status, error] of [
    [{ ...activeCard, status: "DISCHARGED" }, 403, "PATIENT_CARD_NOT_ACTIVE"],
    [{ ...activeCard, id: randomUUID() }, 409, "PATIENT_CHANGED"],
  ] as const) {
    const { post, calls } = await setup(t, { cardBeforePut });
    const response = await post();
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
    assert.deepEqual(calls, ["LIST", "GET", "S3 PUT", "S3 HEAD", "LIST", "GET"]);
  }
});

test("does not send PUT after transfer or if the recheck returns a different patient UUID", async t => {
  const otherRule = { ...rule, departmentId: randomUUID() };
  const moved = await setup(t, { policy: [rule, otherRule], locationBeforePut: otherRule });
  const movedResponse = await moved.post();
  assert.equal(movedResponse.status, 403);
  assert.deepEqual(await movedResponse.json(), { error: "PATIENT_DENIED" });
  assert.deepEqual(moved.calls, ["LIST", "GET", "S3 PUT", "S3 HEAD", "LIST"]);

  const mismatched = await setup(t, { patientIdBeforePut: randomUUID() });
  const mismatchedResponse = await mismatched.post();
  assert.equal(mismatchedResponse.status, 502);
  assert.deepEqual(await mismatchedResponse.json(), { error: "PATIENT_FORMAT_UNEXPECTED" });
  assert.deepEqual(mismatched.calls, ["LIST", "GET", "S3 PUT", "S3 HEAD", "LIST", "GET"]);
});

test("uses a fresh card after S3 HEAD and permits missing or weak ETag", async t => {
  for (const etag of [null, 'W/"weak"']) {
    const { post, calls } = await setup(t, { etag, changeBeforePut: true });
    const response = await post();
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { confirmed: boolean }).confirmed, true);
    assert.deepEqual(calls, ["LIST", "GET", "S3 PUT", "S3 HEAD", "LIST", "GET", "PUT", "GET"]);
  }
});

test("resolves ambiguous PUT with GET and never repeats PUT for the same request", async t => {
  for (const options of [{ ambiguousPut: true }, { putStatus: 500, applied: true }, { ambiguousPut: true, applied: false }]) {
    const { post, calls } = await setup(t, options);
    const response = await post();
    assert.equal(response.status, options.applied === false ? 502 : 200);
    const result = await response.json();
    if (options.applied === false) assert.deepEqual(result, { error: "PATIENT_PUT_UNCONFIRMED" });
    const repeated = await post();
    assert.equal(repeated.status, response.status);
    assert.deepEqual(await repeated.json(), result);
    assert.deepEqual(calls, ["LIST", "GET", "S3 PUT", "S3 HEAD", "LIST", "GET", "PUT", "GET"]);
  }
});

test("returns upstream write denial and conflict as failures", async t => {
  for (const [putStatus, status, error] of [
    [401, 403, "PATIENT_DENIED"], [403, 403, "PATIENT_DENIED"], [404, 403, "PATIENT_DENIED"],
    [409, 409, "PATIENT_CHANGED"], [412, 409, "PATIENT_CHANGED"],
  ] as const) {
    const { post, calls } = await setup(t, { putStatus });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await post();
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { error });
    }
    assert.deepEqual(calls, ["LIST", "GET", "S3 PUT", "S3 HEAD", "LIST", "GET", "PUT"]);
  }
});

test("confirms photo, deduplicates the upload and limits repeated requests", async t => {
  const { post, calls } = await setup(t);
  const first = await post();
  const body = await first.json() as { confirmed: boolean; photo: string };
  assert.equal(first.status, 200);
  assert.equal(body.confirmed, true);
  assert.match(body.photo, /^https:\/\/storage\.yandexcloud\.net\/clevervet-patient-photos\//);
  for (let attempt = 0; attempt < 5; attempt++) assert.deepEqual(await (await post()).json(), body);
  assert.equal((await post()).status, 429);
  assert.deepEqual(calls, ["LIST", "GET", "S3 PUT", "S3 HEAD", "LIST", "GET", "PUT", "GET"]);
});

test("policy accepts only unique employee and department pairs with valid IDs", () => {
  const otherRule = { ...rule, departmentId: randomUUID() };
  const sharedScope = { ...rule, subject: "synthetic|other-vet" };
  assert.deepEqual(parsePhotoPolicy(JSON.stringify([rule, otherRule, sharedScope])), [rule, otherRule, sharedScope]);
  assert.deepEqual(parsePhotoPolicy(JSON.stringify([{ ...rule, branchId: rule.branchId.toUpperCase() }])), [rule]);
  for (const invalid of [[], [rule, rule], [rule, { ...rule, departmentId: rule.departmentId.toUpperCase() }],
    [{ ...rule, patientId }], [{ ...rule, departmentId: "https://other.invalid" }], [{ ...rule, subject: "*" }], [null]]) {
    assert.throws(() => parsePhotoPolicy(JSON.stringify(invalid)));
  }
});


test("isolates two authorized CleverVet subjects through registration, restart and logout", async t => {
  const { file, key } = sessionFile(t);
  const second = { subject: "synthetic|second-vet", ...location };
  const policy = [rule, second];
  const bAccess = `Bearer ${await jwt(audience, { subject: second.subject })}`;
  const bId = await jwt(originalClientId, { subject: second.subject });
  const first = await setup(t, { sessions: new PhotoSessions(file, key), policy });
  const [a, b] = await Promise.all([
    authCall(first.base, "POST", headers["x-clevervet-id-token"]),
    authCall(first.base, "POST", bId, bAccess),
  ]);
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal((await authCall(first.base, "POST", bId)).status, 401);
  assert.equal((await authCall(first.base, "POST", headers["x-clevervet-id-token"], bAccess)).status, 401);
  const restored = await setup(t, { sessions: new PhotoSessions(file, key), policy });
  assert.equal((await authCall(restored.base, "GET")).status, 200);
  assert.equal((await authCall(restored.base, "GET", undefined, bAccess)).status, 200);
  const bFreshAccess = `Bearer ${await jwt(audience, { subject: second.subject, expires: "20m" })}`;
  const bFreshId = await jwt(originalClientId, { subject: second.subject, expires: "20m" });
  assert.equal((await authCall(restored.base, "POST", bFreshId, bFreshAccess)).status, 200);
  assert.equal((await authCall(restored.base, "GET", undefined, bAccess)).status, 401);
  assert.equal((await authCall(restored.base, "GET")).status, 200);
  assert.equal((await authCall(restored.base, "DELETE")).status, 204);
  assert.equal((await authCall(restored.base, "GET")).status, 401);
  assert.equal((await authCall(restored.base, "GET", undefined, bFreshAccess)).status, 200);
});

test("isolates separate client sessions of one subject, even with identical Bearer tokens", async t => {
  const { file, key } = sessionFile(t);
  const a = randomUUID(), b = randomUUID(), unknown = randomUUID();
  const first = await setup(t, { sessions: new PhotoSessions(file, key) });
  const identity = headers["x-clevervet-id-token"];
  for (const [path, method, requested] of [["/api/auth/session", "POST", "authorization,x-clevervet-id-token,x-clevervet-session-id"],
    ["/api/test/photo", "POST", "authorization,content-type,x-request-id,x-patient-id,x-clevervet-session-id"]]) {
    const preflight = await fetch(first.base + path, { method: "OPTIONS", headers: {
      origin, "access-control-request-method": method, "access-control-request-headers": requested,
    } });
    assert.equal(preflight.status, 204);
    assert.ok(preflight.headers.get("access-control-allow-headers")?.toLowerCase().includes("x-clevervet-session-id"));
  }
  assert.equal((await authCall(first.base, "POST", identity, headers.authorization, a)).status, 200);
  assert.equal((await authCall(first.base, "POST", identity, headers.authorization, b)).status, 200);
  const fresh = `Bearer ${await jwt(audience, { expires: "20m" })}`;
  const freshId = await jwt(originalClientId, { expires: "20m" });
  const restored = await setup(t, { sessions: new PhotoSessions(file, key), authorizations: [headers.authorization, fresh] });
  assert.equal((await authCall(restored.base, "GET", undefined, headers.authorization, unknown)).status, 401);
  assert.equal((await authCall(restored.base, "GET")).status, 401);
  assert.equal((await authCall(restored.base, "POST", freshId, fresh, b)).status, 200);
  assert.equal((await authCall(restored.base, "POST", identity, headers.authorization, b)).status, 409);
  assert.equal((await authCall(restored.base, "POST", identity, fresh, b)).status, 409);
  assert.equal((await authCall(restored.base, "POST", await jwt(originalClientId, { key: other.privateKey }), fresh, b)).status, 401);
  for (const [token, client, status] of [[headers.authorization, a, 200], [headers.authorization, b, 401],
    [fresh, b, 200], [fresh, a, 401]] as const) {
    assert.equal((await authCall(restored.base, "GET", undefined, token, client)).status, status);
  }
  assert.equal((await authCall(restored.base, "DELETE", undefined, headers.authorization, b)).status, 204);
  assert.equal((await authCall(restored.base, "GET", undefined, fresh, b)).status, 200);
  const uploadHeaders = new Headers(headers);
  uploadHeaders.delete("x-clevervet-id-token");
  uploadHeaders.set("x-clevervet-session-id", a);
  assert.equal((await restored.post(uploadHeaders)).status, 200);
  uploadHeaders.set("x-clevervet-session-id", b);
  assert.equal((await restored.post(uploadHeaders)).status, 401);
  const priorCalls = restored.upstreamAuthorizations.length;
  assert.ok(priorCalls > 0 && restored.upstreamAuthorizations.every(token => token === headers.authorization));
  uploadHeaders.set("authorization", fresh);
  uploadHeaders.set("x-request-id", randomUUID());
  assert.equal((await restored.post(uploadHeaders)).status, 200);
  assert.ok(restored.upstreamAuthorizations.length > priorCalls);
  assert.ok(restored.upstreamAuthorizations.slice(priorCalls).every(token => token === fresh));
  assert.equal((await authCall(restored.base, "DELETE", undefined, headers.authorization, a)).status, 204);
  assert.equal((await authCall(restored.base, "GET", undefined, headers.authorization, a)).status, 401);
  assert.equal((await authCall(restored.base, "GET", undefined, fresh, b)).status, 200);
  assert.equal((await authCall(restored.base, "POST", freshId, fresh, "invalid")).status, 401);
});


test("legacy and client records coexist without fallback, and one expiry leaves the other client intact", async t => {
  const { file, key } = sessionFile(t);
  let now = Date.now();
  const sessions = new PhotoSessions(file, key, () => now);
  const server = await setup(t, { sessions });
  const bearer = `Bearer ${await jwt(audience, { expires: "2d" })}`;
  const id = await jwt(originalClientId, { expires: "2d" });
  const a = randomUUID(), b = randomUUID(), unknown = randomUUID();
  assert.equal((await authCall(server.base, "POST", id, bearer)).status, 200);
  assert.equal((await authCall(server.base, "POST", id, bearer, a)).status, 200);
  now += 60_000;
  assert.equal((await authCall(server.base, "POST", id, bearer, b)).status, 200);
  assert.equal((await authCall(server.base, "GET", undefined, bearer, unknown)).status, 401);
  assert.equal((await authCall(server.base, "DELETE", undefined, bearer)).status, 204);
  assert.equal((await authCall(server.base, "GET", undefined, bearer)).status, 401);
  assert.equal((await authCall(server.base, "GET", undefined, bearer, a)).status, 200);
  assert.equal((await authCall(server.base, "GET", undefined, bearer, b)).status, 200);
  now += sessionLifetime - 60_000;
  assert.equal((await authCall(server.base, "GET", undefined, bearer, a)).status, 401);
  assert.equal((await authCall(server.base, "GET", undefined, bearer, b)).status, 200);
  const restarted = await setup(t, { sessions: new PhotoSessions(file, key, () => now) });
  assert.equal((await authCall(restarted.base, "GET", undefined, bearer)).status, 401);
  assert.equal((await authCall(restarted.base, "GET", undefined, bearer, a)).status, 401);
  assert.equal((await authCall(restarted.base, "GET", undefined, bearer, b)).status, 200);
});

test("redacts token and session identifiers from session responses and storage failure logs", async t => {
  const { file, key } = sessionFile(t);
  const client = randomUUID();
  const secrets = [headers.authorization, headers.authorization.slice(7), headers["x-clevervet-id-token"], client, "synthetic-secret"];
  const server = await setup(t, { sessions: new PhotoSessions(file, key),
    storageError: new UploadError("S3_SIGNATURE_INVALID", 502, { cause: new Error(secrets.join(" ")) }) });
  const registered = await authCall(server.base, "POST", headers["x-clevervet-id-token"], headers.authorization, client);
  const registeredBody = await registered.text();
  assert.equal(registered.status, 200);
  const status = await authCall(server.base, "GET", undefined, headers.authorization, client);
  const statusBody = await status.text();
  const records: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { records.push(args); };
  let response: Response;
  let body: string;
  try {
    const uploadHeaders = new Headers(headers);
    uploadHeaders.delete("x-clevervet-id-token");
    uploadHeaders.set("x-clevervet-session-id", client);
    response = await server.post(uploadHeaders);
    body = await response.text();
  } finally { console.warn = originalWarn; }
  assert.equal(response.status, 502);
  assert.deepEqual(JSON.parse(body), { error: "S3_SIGNATURE_INVALID" });
  assert.equal(records.length, 1);
  for (const secret of secrets) {
    assert.equal(registeredBody.includes(secret), false);
    assert.equal(statusBody.includes(secret), false);
    assert.equal(body.includes(secret), false);
    assert.equal(JSON.stringify(records).includes(secret), false);
  }
});


test("new app origin requires exact opt-in and allows only the two fixed origins", async t => {
  for (const value of [undefined, "", "false", "TRUE", "1", "true ", "*"]) {
    assert.equal(allowAppOriginFromConfig(value), false);
  }
  assert.equal(allowAppOriginFromConfig("true"), true);
  const { file, key } = sessionFile(t);
  const defaultServer = await setup(t, { sessions: new PhotoSessions(file, key) });
  const enabledServer = await setup(t, { sessions: new PhotoSessions(file, key), allowAppOrigin: true });
  const app = "https://app.vetbackend.space";
  const preflight = (base: string, path: string, requestOrigin: string) => fetch(base + path, {
    method: "OPTIONS", headers: { origin: requestOrigin, "access-control-request-method": "POST",
      "access-control-request-headers": "authorization,x-clevervet-session-id" },
  });
  for (const path of ["/api/auth/session", "/api/test/photo"]) {
    const blocked = await preflight(defaultServer.base, path, app);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.headers.get("access-control-allow-origin"), null);
    for (const allowed of [origin, app]) {
      const response = await preflight(enabledServer.base, path, allowed);
      assert.equal(response.status, 204);
      assert.equal(response.headers.get("access-control-allow-origin"), allowed);
      assert.equal(response.headers.get("access-control-allow-credentials"), null);
      assert.ok(response.headers.get("vary")?.includes("Origin"));
      assert.ok(response.headers.get("access-control-allow-headers")?.toLowerCase().includes("x-clevervet-session-id"));
    }
    for (const denied of ["https://evil.invalid", "https://app.vetbackend.space.evil.invalid", "http://app.vetbackend.space", "null"]) {
      const response = await preflight(enabledServer.base, path, denied);
      assert.equal(response.status, 403);
      assert.equal(response.headers.get("access-control-allow-origin"), null);
    }
  }
  const unauthenticated = await fetch(enabledServer.base + "/api/auth/session", { headers: { origin: app } });
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get("access-control-allow-origin"), app);
  const denial = await fetch(defaultServer.base + "/api/auth/session", { headers: { origin: app } });
  assert.equal(denial.status, 403);
  assert.equal(denial.headers.get("access-control-allow-origin"), null);
});

test("monitor observes only verified aliases and safe reasons without changing session/photo responses", async t => {
  const { file, key } = sessionFile(t);
  const eventFile = join(dirname(file), "events.jsonl");
  const monitor = new PhotoMonitor(eventFile, randomBytes(32));
  const { base, post, calls } = await setup(t, { sessions: new PhotoSessions(file, key), monitor });
  const a = randomUUID(), b = randomUUID();
  const idToken = headers["x-clevervet-id-token"];
  const first = await authCall(base, "POST", idToken, headers.authorization, a);
  assert.equal(first.status, 200);
  const status = await first.json();
  assert.equal((await authCall(base, "POST", idToken, headers.authorization, b)).status, 200);
  assert.equal((await authCall(base, "GET", undefined, headers.authorization, a)).status, 200);
  assert.equal((await authCall(base, "GET", undefined, "Bearer bad.bad.bad", a)).status, 401);
  const requestHeaders = new Headers(headers);
  requestHeaders.delete("x-clevervet-id-token");
  requestHeaders.set("x-clevervet-session-id", a);
  requestHeaders.set("x-clevervet-monitor-ip", "192.0.2.7");
  requestHeaders.set("x-arbitrary-secret", "NO_LOG_MARKER");
  assert.equal((await post(requestHeaders)).status, 200);
  assert.equal((await post(requestHeaders)).status, 200); // cached response, no second photo_uploaded
  assert.equal(calls.filter(call => call === "S3 PUT").length, 1);
  const wrong = `Bearer ${await jwt(audience, { expires: "12m" })}`;
  assert.equal((await authCall(base, "DELETE", undefined, wrong, a)).status, 204);
  assert.equal((await authCall(base, "DELETE", undefined, headers.authorization, a)).status, 204);
  assert.equal((await authCall(base, "GET", undefined, headers.authorization, b)).status, 200);
  assert.equal((await fetch(base + "/NO_LOG_MARKER?secret=NO_LOG_MARKER")).status, 404);
  assert.equal((await fetch(base + "/api/auth/session", { headers: { origin: "https://NO_LOG_MARKER.invalid" } })).status, 403);
  await monitor.close();
  const content = readFileSync(eventFile, "utf8");
  for (const secret of [rule.subject, a, b, patientId, idToken, headers.authorization.slice(7), wrong.slice(7),
    "bad.bad.bad", "synthetic-secret", "synthetic-access", "NO_LOG_MARKER", headers["x-request-id"]]) {
    assert.equal(content.includes(secret), false);
  }
  const rows = content.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.kind), ["session_registered", "session_registered", "session_checked",
    "request_denied", "photo_uploaded", "session_deleted", "session_checked", "request_denied", "request_denied"]);
  const [one, two, check, denied, upload, deleted, checkB] = rows;
  assert.match(one.client, /^[0-9a-f]{32}$/);
  assert.match(one.account, /^[0-9a-f]{32}$/);
  assert.notEqual(one.client, two.client);
  assert.equal(one.account, two.account);
  assert.notEqual(one.client, one.account);
  assert.equal(one.client, check.client);
  assert.equal(deleted.client, one.client);
  assert.equal(checkB.client, two.client);
  assert.equal(one.expiresAt, status.usableUntil);
  assert.equal(denied.account, null);
  assert.equal(denied.client, null);
  assert.equal(denied.reason, "AUTH_INVALID");
  assert.equal(upload.client, one.client);
  assert.equal(upload.ip, "192.0.2.7");
  assert.equal(rows.at(-2).route, "other");
  assert.equal(rows.at(-2).reason, "NOT_FOUND");
  assert.equal(rows.at(-1).reason, "ORIGIN_DENIED");
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), [
    "v", "at", "kind", "route", "status", "reason", "client", "account", "ip", "legacy",
    "createdAt", "updatedAt", "expiresAt"
  ].sort());
});

test("inaccessible monitor does not fail authentication, health, or existing policies", async t => {
  const { file, key } = sessionFile(t);
  const monitor = new PhotoMonitor(join(dirname(file), "missing", "events.jsonl"), randomBytes(32));
  const { base } = await setup(t, { sessions: new PhotoSessions(file, key), monitor });
  assert.equal((await authCall(base, "POST", headers["x-clevervet-id-token"])).status, 200);
  await monitor.flush(); // optional IO fails; no throw or auth changes
  assert.equal((await authCall(base, "GET")).status, 200);
  assert.equal((await fetch(base + "/api/health")).status, 200);
  await monitor.close();
});
