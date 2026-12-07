import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import sharp from "sharp";
import { UploadError, type UploadPorts } from "./adminPhoto.js";
import { audience, issuer, originalClientId } from "./oidcSession.js";
import { createPublicServer, parseGrants, verifyPhotoIdentity } from "./publicServer.js";

const grant = { subject: "synthetic|vet", patientId: randomUUID(), branchId: randomUUID(), departmentId: randomUUID() };
const activeCard: { id: string; status: string } = { id: randomUUID(), status: "ACTIVE" };
const origin = "https://fork995.github.io";
const trusted = await generateKeyPair("RS256");
const other = await generateKeyPair("RS256");
const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: "blue" } }).jpeg().toBuffer();
const headers = {
  origin, "content-type": "image/jpeg", "x-patient-id": grant.patientId, "x-request-id": randomUUID(),
  "x-clevervet-id-token": await jwt(originalClientId), authorization: `Bearer ${await jwt(audience)}`,
};

async function jwt(aud: string, { subject = grant.subject, expires = "10m", key = trusted.privateKey,
  iss = issuer } = {}) {
  return new SignJWT({ "https://storage.yandexcloud.net/credentials": {
    accessKeyId: "synthetic-access", secretAccessKey: "synthetic-secret",
  } }).setProtectedHeader({ alg: "RS256" }).setSubject(subject).setIssuer(iss)
    .setAudience(aud).setExpirationTime(expires).sign(key);
}

async function setup(t: TestContext, { enabled = true, etag = '"version"' as string | null, putStatus = 200,
  getDenied = false, changeBeforePut = false, ambiguousPut = false, applied = undefined as boolean | undefined,
  card = activeCard as typeof activeCard | null, cardBeforePut = undefined as typeof activeCard | null | undefined,
  patientDepartmentId = grant.departmentId } = {}) {
  const calls: string[] = [];
  let photo: string | undefined;
  let size: number | undefined;
  let unrelated = "before";
  let currentCard = card;
  let upstreamDepartmentId: string | undefined;
  const ports: UploadPorts = {
    async getPatient(token, id) {
      calls.push("GET");
      assert.equal(id, grant.patientId);
      assert.equal(token, headers.authorization.slice(7));
      if (getDenied || upstreamDepartmentId !== patientDepartmentId)
        throw new UploadError("PATIENT_DENIED", 403);
      return { patient: { id, photo, unrelated, card: currentCard },
        etag: etag ?? undefined, status: 200, ms: 1 };
    },
    async putPatient(token, _id, patient, version) {
      calls.push("PUT");
      assert.equal(token, headers.authorization.slice(7));
      assert.equal(version, etag?.startsWith('"') ? etag : undefined);
      assert.deepEqual(patient, { id: grant.patientId, photo: patient.photo, card: currentCard,
        unrelated: changeBeforePut ? "fresh" : "before" });
      if (applied ?? putStatus === 200) photo = patient.photo as string;
      if (ambiguousPut) throw Error("Response lost");
      return { status: putStatus, ms: 1 };
    },
    async putObject(credentials, _key, bytes) {
      calls.push("S3 PUT");
      assert.equal(credentials.accessKeyId, "synthetic-access");
      assert.equal((await sharp(bytes).metadata()).format, "jpeg");
      size = bytes.length;
      return { status: 200, ms: 1 };
    },
    async headObject() {
      calls.push("S3 HEAD");
      if (changeBeforePut) unrelated = "fresh";
      if (cardBeforePut !== undefined) currentCard = cardBeforePut;
      return { status: 200, ms: 1, size };
    },
  };
  const server = createPublicServer({ grants: enabled ? [grant] : [], ports: location => {
    assert.equal(location.branchId, grant.branchId);
    assert.equal(location.departmentId, grant.departmentId);
    upstreamDepartmentId = location.departmentId;
    return ports;
  },
    verify: (access, id) => verifyPhotoIdentity(access, id, async () => trusted.publicKey) });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const path = base + "/api/test/photo";
  const post = (values: HeadersInit = headers, bytes: Uint8Array = jpeg) => fetch(path,
    { method: "POST", headers: values, body: Buffer.from(bytes) });
  return { base, path, post, calls };
}

test("health exposes only availability and writes are disabled without grants", async t => {
  const { base, post } = await setup(t, { enabled: false });
  assert.deepEqual(await (await fetch(base + "/api/health")).json(), { status: "ok" });
  assert.equal((await post()).status, 404);
  for (const path of ["/admin", "/health", "/api/mock/patients/a/photo", "/api/health?details=1"]) {
    assert.equal((await fetch(base + path)).status, 404);
  }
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
  for (const token of [await jwt(audience, { expires: "-2m" }), await jwt("wrong"),
    await jwt(audience, { key: other.privateKey }), await jwt(audience, { iss: "https://other.invalid/" }),
    await jwt(audience, { subject: "synthetic|different" })]) {
    const response = await post({ ...headers, authorization: `Bearer ${token}` });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "AUTH_INVALID" });
  }
  assert.equal((await post({ ...headers, "x-patient-id": randomUUID() })).status, 403);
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
  assert.deepEqual(denied.calls, ["GET"]);
});

test("does not grant a newly admitted patient based on an existing department grant", async t => {
  const { post, calls } = await setup(t);
  const response = await post({ ...headers, "x-patient-id": randomUUID() });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "PATIENT_DENIED" });
  assert.deepEqual(calls, []);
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

test("a patient moved to another department is denied on the original scoped GET", async t => {
  const { post, calls } = await setup(t, { patientDepartmentId: randomUUID() });
  const response = await post();
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "PATIENT_DENIED" });
  assert.deepEqual(calls, ["GET"]);
});

test("requires a confirmed active medical card before uploading any bytes to S3", async t => {
  for (const card of [null, { ...activeCard, status: "DISCHARGED" }, { ...activeCard, status: "ARCHIVED" },
    { ...activeCard, status: "UNKNOWN" }, { ...activeCard, id: "" }]) {
    const { post, calls } = await setup(t, { card });
    const response = await post();
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "PATIENT_CARD_NOT_ACTIVE" });
    assert.deepEqual(calls, ["GET"]);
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
    assert.deepEqual(calls, ["GET", "S3 PUT", "S3 HEAD", "GET"]);
  }
});

test("uses a fresh card after S3 HEAD and permits missing or weak ETag", async t => {
  for (const etag of [null, 'W/"weak"']) {
    const { post, calls } = await setup(t, { etag, changeBeforePut: true });
    const response = await post();
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { confirmed: boolean }).confirmed, true);
    assert.deepEqual(calls, ["GET", "S3 PUT", "S3 HEAD", "GET", "PUT", "GET"]);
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
    assert.deepEqual(calls, ["GET", "S3 PUT", "S3 HEAD", "GET", "PUT", "GET"]);
  }
});

test("returns upstream write denial and conflict as failures", async t => {
  const denied = await setup(t, { putStatus: 403 });
  const conflict = await setup(t, { putStatus: 412 });
  assert.equal((await denied.post()).status, 403);
  assert.equal((await conflict.post()).status, 409);
  assert.deepEqual(conflict.calls, ["GET", "S3 PUT", "S3 HEAD", "GET", "PUT"]);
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
  assert.deepEqual(calls, ["GET", "S3 PUT", "S3 HEAD", "GET", "PUT", "GET"]);
});

test("photo grants require one explicit subject and patient mapping with valid IDs", () => {
  assert.deepEqual(parseGrants(JSON.stringify([grant])), [grant]);
  assert.throws(() => parseGrants(JSON.stringify([grant, grant])));
  assert.throws(() => parseGrants(JSON.stringify([{ ...grant, departmentId: "https://other.invalid" }])));
});
