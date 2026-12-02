import assert from "node:assert/strict";
import { test } from "node:test";
import { AdminPhotoUpload, UploadError, jpegDimensions, patientIdFromUrl, type UploadPorts } from "./adminPhoto.js";
import type { AdminOidcSession } from "./oidcSession.js";

const id = "0199b348-7e74-74bd-a1db-9988380ed670";
const jpeg = Uint8Array.from([255,216,255,192,0,17,8,0,2,0,3,3,1,17,0,2,17,0,3,17,0,255,217]);
const authority = { photoAuthority: async () => ({ accessToken: "synthetic", credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" }, expiresIn: 100 }) } as AdminOidcSession;

test("patient URL is exact and never used as a request target", () => {
  assert.equal(patientIdFromUrl(`https://app.clevervet.tech/patients/${id}/treatment-board`), id);
  assert.equal(patientIdFromUrl(`https://www.app.clevervet.tech/patients/${id}`), id);
  for (const url of [`http://app.clevervet.tech/patients/${id}`, `https://evil.example/patients/${id}`,
    `https://app.clevervet.tech.evil.example/patients/${id}`, `https://app.clevervet.tech/patients/${id}?x=1`])
    assert.equal(patientIdFromUrl(url), undefined);
  assert.deepEqual(jpegDimensions(jpeg), { width: 3, height: 2 });
  assert.equal(jpegDimensions(Uint8Array.from([255,216,255,217])), undefined);
});

test("confirmed synthetic upload makes one S3 PUT and one patient PUT, then checks all fields", async () => {
  let patient = { id, photo: "old", clinical: "synthetic" };
  let s3Put = 0, patientPut = 0, head = 0;
  const events: string[] = [];
  const ports: UploadPorts = {
    async getPatient() { return { patient: { ...patient }, status: 200, ms: 1 }; },
    async putPatient(_token, _id, updated) { patientPut++; patient = updated as typeof patient; return { status: 200, ms: 1 }; },
    async putObject() { s3Put++; return { status: 200, ms: 1 }; },
    async headObject() { head++; return { status: 200, ms: 1, size: jpeg.length }; },
  };
  const upload = new AdminPhotoUpload(authority, new Set([id]), (_level, message) => events.push(message), ports);
  await assert.rejects(upload.upload(id, jpeg, false), { code: "CONFLICT_RISK_NOT_CONFIRMED" });
  await assert.rejects(upload.upload("0199b348-7e74-74bd-a1db-9988380ed671", jpeg, true), { code: "PATIENT_DENIED" });
  assert.equal(s3Put, 0);
  const result = await upload.upload(id, jpeg, true);
  assert.equal(result.confirmed, true);
  assert.equal(s3Put, 1); assert.equal(head, 1); assert.equal(patientPut, 1);
  assert.equal(patient.clinical, "synthetic");
  assert.match(patient.photo, /^https:\/\/storage\.yandexcloud\.net\/clevervet-patient-photos\/[\w-]+\.jpg$/);
  assert.ok(events.some(event => event.includes("Patient final GET")));
  assert.ok(events.every(event => !event.includes("synthetic") && !event.includes(id)));
});

test("card change before PUT leaves uploaded object and never updates patient", async () => {
  let gets = 0, patientPut = 0, s3Put = 0;
  const events: string[] = [];
  const ports: UploadPorts = {
    async getPatient() { gets++; return { patient: { id, photo: "old", clinical: gets === 1 ? "before" : "changed" }, status: 200, ms: 1 }; },
    async putPatient() { patientPut++; return { status: 200, ms: 1 }; },
    async putObject() { s3Put++; return { status: 200, ms: 1 }; },
    async headObject() { return { status: 200, ms: 1, size: jpeg.length }; },
  };
  const upload = new AdminPhotoUpload(authority, new Set([id]), (_level, message) => events.push(message), ports);
  await assert.rejects(upload.upload(id, jpeg, true), (error: unknown) => error instanceof UploadError && error.code === "PATIENT_CHANGED");
  assert.equal(s3Put, 1); assert.equal(patientPut, 0);
  assert.ok(events.some(event => event.includes("S3 PutObject выполнен")));
});
