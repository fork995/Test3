import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import sharp from "sharp";
import { createScopedUploadPorts, AdminPhotoUpload, UploadError, uuid, type UploadPorts } from "./adminPhoto.js";
import { storageCredentials, verifyToken } from "./auth.js";
import { audience, issuer, jwksUrl, originalClientId } from "./oidcSession.js";
import type { PatientLocation } from "./patientApi.js";

const origin = "https://fork995.github.io";
const photoPath = "/api/test/photo";
const maxBytes = 8 * 1024 * 1024;
const allowedHeaders = ["Authorization", "Content-Type", "X-Patient-ID", "X-Request-ID",
  "X-CleverVet-ID-Token", "X-Confirm-Conflict-Risk"];
const corsHeaders = new Set(allowedHeaders.map(header => header.toLowerCase()));
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const tokenPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const jwks = createRemoteJWKSet(new URL(jwksUrl));

export async function verifyPhotoIdentity(accessToken: string, idToken: string, key: JWTVerifyGetKey = jwks) {
  const [access, id] = await Promise.all([
    verifyToken(accessToken, { issuer, audience, jwksUrl }, key),
    verifyToken(idToken, { issuer, audience: originalClientId, jwksUrl }, key),
  ]);
  const expiresAt = Math.min(access.exp!, id.exp!) * 1000;
  if (access.sub !== id.sub || expiresAt <= Date.now()) throw Error("Identity mismatch");
  return { subject: access.sub!, expiresAt, storage: id };
}

interface PhotoAccessRule extends PatientLocation {
  subject: string;
}

export function parsePhotoPolicy(data: string): PhotoAccessRule[] {
  const value: unknown = JSON.parse(data);
  if (!Array.isArray(value) || !value.length || value.length > 2000) throw Error("Invalid photo policy");
  const seen = new Set<string>();
  return value.map((row: PhotoAccessRule) => {
    if (!row || typeof row !== "object" || Object.keys(row).length !== 3 ||
      typeof row.subject !== "string" || !/^[A-Za-z0-9|@._:-]{1,256}$/.test(row.subject) ||
      ![row.branchId, row.departmentId].every(id => typeof id === "string" && uuid.test(id)))
      throw Error("Invalid photo access rule");
    const rule = { subject: row.subject,
      branchId: row.branchId.toLowerCase(), departmentId: row.departmentId.toLowerCase() };
    const key = JSON.stringify([rule.subject, rule.branchId, rule.departmentId]);
    if (seen.has(key)) throw Error("Duplicate photo access rule");
    seen.add(key);
    return rule;
  });
}

function reply(response: ServerResponse, status: number, data?: object) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff" });
  response.end(data ? JSON.stringify(data) : undefined);
}

async function readJpeg(request: IncomingMessage) {
  if (Number(request.headers["content-length"] ?? 0) > maxBytes) throw new UploadError("TOO_LARGE", 413);
  const deadline = setTimeout(() => request.destroy(), 15_000);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw new UploadError("TOO_LARGE", 413);
      chunks.push(chunk);
    }
  } finally { clearTimeout(deadline); }
  const bytes = Buffer.concat(chunks, size);
  if (bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217)
    throw new UploadError("JPEG_INVALID", 415);
  try {
    return await sharp(bytes, { limitInputPixels: 12_000_000, failOn: "warning" })
      .timeout({ seconds: 5 }).rotate().jpeg({ quality: 85 }).toBuffer();
  } catch { throw new UploadError("JPEG_INVALID", 415); }
}

function token(value: unknown): value is string {
  return typeof value === "string" && value.length <= 8192 && tokenPattern.test(value);
}

function activeCardId(patient: Record<string, unknown>) {
  const card = patient.card;
  if (!card || typeof card !== "object" || Array.isArray(card)) return undefined;
  const { id, status } = card as Record<string, unknown>;
  return status === "ACTIVE" && typeof id === "string" && uuid.test(id) ? id.toLowerCase() : undefined;
}

function checkActiveCard(patient: Record<string, unknown>, previous?: Record<string, unknown>) {
  const id = activeCardId(patient);
  if (!id) throw new UploadError("PATIENT_CARD_NOT_ACTIVE", 403);
  if (previous && activeCardId(previous) !== id) throw new UploadError("PATIENT_CHANGED", 409);
}

function storageFailureCodes(error: unknown, depth = 0): string[] {
  if (!(error instanceof Error) || depth === 4) return [];
  const code = (error as Error & { code?: unknown }).code;
  const label = typeof code === "string" && /^[A-Z0-9_]{1,48}$/.test(code) ? code
    : ["AbortError", "AggregateError", "TimeoutError", "TypeError", "RangeError"].includes(error.name) ? error.name : "";
  const causes = error instanceof AggregateError ? error.errors : [error.cause];
  return [...(label ? [label] : []), ...causes.flatMap(cause => storageFailureCodes(cause, depth + 1))];
}

type Outcome = { status: number; body: object };
interface Options {
  policy: readonly PhotoAccessRule[];
  verify?: typeof verifyPhotoIdentity;
  ports?: (locations: readonly PatientLocation[]) => UploadPorts;
}

export function createPublicServer({ policy, verify = verifyPhotoIdentity, ports = createScopedUploadPorts }: Options) {
  const scopesBySubject = new Map<string, PatientLocation[]>();
  for (const { subject, branchId, departmentId } of policy) {
    const scope = { branchId, departmentId };
    const locations = scopesBySubject.get(subject);
    if (locations) locations.push(scope);
    else scopesBySubject.set(subject, [scope]);
  }
  const rates = new Map<string, number>();
  const results = new Map<string, { bytes: string; at: number; outcome: Outcome }>();
  const patientsInFlight = new Set<string>();
  let windowStart = 0;
  let requests = 0;
  let active = 0;
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 20_000, connectionsCheckingInterval: 1000,
    maxHeaderSize: 24 * 1024 }, async (request, response) => {
    if (request.method === "GET" && request.url === "/api/health") return reply(response, 200, { status: "ok" });
    if (!scopesBySubject.size || request.url !== photoPath) return reply(response, 404, { error: "NOT_FOUND" });
    response.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    const incomingOrigin = request.headers.origin;
    if (incomingOrigin !== undefined && incomingOrigin !== origin) return reply(response, 403, { error: "ORIGIN_DENIED" });
    if (incomingOrigin === origin) response.setHeader("Access-Control-Allow-Origin", origin);
    if (request.method === "OPTIONS") {
      const requested = String(request.headers["access-control-request-headers"] ?? "").toLowerCase().split(",");
      if (incomingOrigin !== origin || request.headers["access-control-request-method"] !== "POST" ||
        requested.some(header => !corsHeaders.has(header.trim())))
        return reply(response, 403, { error: "PREFLIGHT_DENIED" });
      response.setHeader("Access-Control-Allow-Methods", "POST");
      response.setHeader("Access-Control-Allow-Headers", allowedHeaders.join(", "));
      response.setHeader("Access-Control-Max-Age", "600");
      return reply(response, 204);
    }
    if (request.method !== "POST") return reply(response, 405, { error: "METHOD_DENIED" });
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      requests = 0;
      rates.clear();
    }
    if (++requests > 60 || active >= 2) {
      response.setHeader("Retry-After", "60");
      return reply(response, 429, { error: "RATE_LIMIT" });
    }
    const accessToken = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
    const idToken = request.headers["x-clevervet-id-token"];
    if (!token(accessToken) || !token(idToken)) return reply(response, 401, { error: "AUTH_REQUIRED" });
    active++;
    try {
      let identity: Awaited<ReturnType<typeof verifyPhotoIdentity>>;
      try { identity = await verify(accessToken, idToken); }
      catch { throw new UploadError("AUTH_INVALID", 401); }
      const { subject, storage, expiresAt } = identity;
      const patientId = request.headers["x-patient-id"];
      const locations = scopesBySubject.get(subject);
      if (!locations || typeof patientId !== "string" || !uuid.test(patientId)) throw new UploadError("PATIENT_DENIED", 403);
      const id = patientId.toLowerCase();
      const count = (rates.get(subject) ?? 0) + 1;
      rates.set(subject, count);
      if (count > 6) {
        response.setHeader("Retry-After", "60");
        throw new UploadError("RATE_LIMIT", 429);
      }
      if (request.headers["content-type"] !== "image/jpeg" || request.headers["content-encoding"] !== undefined)
        throw new UploadError("JPEG_REQUIRED", 415);
      const requestId = request.headers["x-request-id"];
      if (typeof requestId !== "string" || !uuid.test(requestId)) throw new UploadError("REQUEST_ID_REQUIRED");
      let credentials: ReturnType<typeof storageCredentials>;
      try { credentials = storageCredentials(storage); }
      catch { throw new UploadError("S3_CREDENTIALS_UNAVAILABLE", 403); }
      const jpeg = await readJpeg(request);
      if (jpeg.length > maxBytes) throw new UploadError("TOO_LARGE", 413);
      const expiresIn = Math.floor((expiresAt - Date.now()) / 1000);
      if (expiresIn < 65) throw new UploadError("AUTH_EXPIRING", 401);
      const key = JSON.stringify([subject, id, requestId.toLowerCase()]);
      for (const [resultKey, entry] of results) if (now - entry.at >= 600_000) results.delete(resultKey);
      const bytes = digest(jpeg);
      const previous = results.get(key);
      if (previous) {
        if (previous.bytes !== bytes) throw new UploadError("REQUEST_ID_CONFLICT", 409);
        return reply(response, previous.outcome.status, previous.outcome.body);
      }
      if (patientsInFlight.has(id)) throw new UploadError("UPLOAD_IN_PROGRESS", 409);
      patientsInFlight.add(id);
      let outcome: Outcome;
      try {
        const upload = new AdminPhotoUpload({ photoAuthority: async () => ({ accessToken, credentials, expiresIn }) },
          new Set([id]), () => {}, ports(locations), (patient, previous) => {
            if (expiresAt <= Date.now()) throw new UploadError("AUTH_EXPIRING", 401);
            checkActiveCard(patient, previous);
          });
        const result = await upload.upload(id, jpeg, true);
        outcome = { status: 200, body: { confirmed: result.confirmed, photo: result.photo } };
      } catch (error) {
        if (error instanceof UploadError && error.code.startsWith("S3_")) {
          const codes = storageFailureCodes(error);
          console.warn("Photo storage failure", codes.join(","));
        }
        outcome = error instanceof UploadError
          ? { status: error.status, body: { error: error.code } }
          : { status: 502, body: { error: "UPLOAD_FAILED" } };
      } finally { patientsInFlight.delete(id); }
      results.set(key, { bytes, at: Date.now(), outcome });
      return reply(response, outcome.status, outcome.body);
    } catch (error) {
      if (!response.destroyed) {
        if (!request.complete) response.setHeader("Connection", "close");
        if (error instanceof UploadError) return reply(response, error.status, { error: error.code });
        return reply(response, 502, { error: "UPLOAD_FAILED" });
      }
    } finally { active--; }
  });
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 100;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PHOTO_BACKEND_PORT ?? "8787");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error("Invalid PHOTO_BACKEND_PORT");
  let policy: PhotoAccessRule[] = [];
  if (process.env.PHOTO_UPLOADS_ENABLED === "true") {
    const policyFile = process.env.PHOTO_POLICY_FILE;
    if (!policyFile) throw Error("Photo policy file required");
    try { policy = parsePhotoPolicy(readFileSync(policyFile, "utf8")); }
    catch { throw Error("Could not load photo policy"); }
  }
  sharp.cache(false);
  sharp.concurrency(1);
  const server = createPublicServer({ policy });
  server.listen(port, "127.0.0.1");
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close());
}
