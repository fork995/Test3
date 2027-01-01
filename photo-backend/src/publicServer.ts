import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import sharp from "sharp";
import { createScopedUploadPorts, createUploadPorts, AdminPhotoUpload, UploadError, uuid, type UploadPorts } from "./adminPhoto.js";
import { storageCredentials, storageExpiration, verifyToken } from "./auth.js";
import { audience, issuer, jwksUrl, originalClientId } from "./oidcSession.js";
import type { PatientLocation } from "./patientApi.js";
import { isClientSessionId, isPhotoToken, PhotoSessions, photoReauthMargin, sessionLifetime, sessionStatus } from "./photoSessions.js";
import { PhotoMonitor, proxyIp, type MonitorKind, type MonitorRoute } from "./photoMonitor.js";

const origin = "https://fork995.github.io";
const appOrigin = "https://app.vetbackend.space";
export const allowAppOriginFromConfig = (value: string | undefined) => value === "true";
const photoPath = "/api/test/photo";
const sessionPath = "/api/auth/session";
const maxBytes = 8 * 1024 * 1024;
const allowedHeaders = ["Authorization", "Content-Type", "X-Patient-ID", "X-Request-ID",
  "X-CleverVet-ID-Token", "X-CleverVet-Session-ID", "X-Confirm-Conflict-Risk"];
const corsHeaders = new Set(allowedHeaders.map(header => header.toLowerCase()));
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const jwks = createRemoteJWKSet(new URL(jwksUrl));

export async function verifyPhotoAccess(token: string, key: JWTVerifyGetKey = jwks) {
  const access = await verifyToken(token, { issuer, audience, jwksUrl }, key);
  if (typeof access.sub !== "string" || access.exp! * 1000 <= Date.now()) throw Error("Invalid access token");
  return access;
}

export async function verifyPhotoIdentity(accessToken: string, idToken: string, key: JWTVerifyGetKey = jwks) {
  const [access, id] = await Promise.all([
    verifyPhotoAccess(accessToken, key),
    verifyToken(idToken, { issuer, audience: originalClientId, jwksUrl }, key),
  ]);
  const expiresAt = Math.min(access.exp!, id.exp!) * 1000;
  if (access.sub !== id.sub || expiresAt <= Date.now()) throw Error("Identity mismatch");
  return { subject: access.sub!, expiresAt, storage: id, accessExpiresAt: access.exp! * 1000,
    idExpiresAt: id.exp! * 1000, accessIssuedAt: access.iat, idIssuedAt: id.iat };
}

interface PhotoAccessRule extends PatientLocation {
  subject: string;
}
interface LegacyGrant extends PhotoAccessRule { patientId: string }
const subjectPattern = /^[A-Za-z0-9|@._:-]{1,256}$/;
function scope(row: PhotoAccessRule) {
  if (!row || typeof row !== "object" || typeof row.subject !== "string" || !subjectPattern.test(row.subject) ||
    ![row.branchId, row.departmentId].every(id => typeof id === "string" && uuid.test(id)))
    throw Error("Invalid photo access rule");
  return { subject: row.subject, branchId: row.branchId.toLowerCase(), departmentId: row.departmentId.toLowerCase() };
}

export function parsePhotoPolicy(data: string): PhotoAccessRule[] {
  const value: unknown = JSON.parse(data);
  if (!Array.isArray(value) || !value.length || value.length > 2000) throw Error("Invalid photo policy");
  const seen = new Set<string>();
  return value.map((row: PhotoAccessRule) => {
    const rule = scope(row);
    if (Object.keys(row).length !== 3) throw Error("Invalid photo access rule");
    const key = JSON.stringify([rule.subject, rule.branchId, rule.departmentId]);
    if (seen.has(key)) throw Error("Duplicate photo access rule");
    seen.add(key);
    return rule;
  });
}

export function parseLegacyGrants(data: string): LegacyGrant[] {
  const value: unknown = JSON.parse(data);
  if (!Array.isArray(value) || !value.length || value.length > 2000) throw Error("Invalid legacy photo grants");
  const seen = new Set<string>();
  return value.map((row: LegacyGrant) => {
    const location = scope(row);
    if (typeof row.patientId !== "string" || !uuid.test(row.patientId)) throw Error("Invalid legacy photo grant");
    const patientId = row.patientId.toLowerCase();
    const key = JSON.stringify([location.subject, patientId]);
    if (seen.has(key)) throw Error("Duplicate legacy photo grant");
    seen.add(key);
    return { ...location, patientId };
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

function photoStorage(payload: Awaited<ReturnType<typeof verifyPhotoIdentity>>["storage"]) {
  let credentials: ReturnType<typeof storageCredentials>;
  let expiresAt: number | null;
  try {
    credentials = storageCredentials(payload);
    expiresAt = storageExpiration(payload);
  } catch { throw new UploadError("S3_CREDENTIALS_UNAVAILABLE", 403); }
  if (expiresAt !== null && expiresAt <= Date.now()) throw new UploadError("S3_CREDENTIALS_EXPIRED", 401);
  return { credentials, expiresAt };
}

function recentIssuance(iat: number | undefined, now: number) {
  return typeof iat === "number" && Number.isSafeInteger(iat) && iat * 1000 <= now + 5000 &&
    now - iat * 1000 < sessionLifetime;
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
  allowAppOrigin?: boolean;
  legacyGrants?: readonly LegacyGrant[];
  sessions?: PhotoSessions;
  monitor?: PhotoMonitor;
  verify?: typeof verifyPhotoIdentity;
  verifyAccess?: typeof verifyPhotoAccess;
  ports?: (locations: readonly PatientLocation[]) => UploadPorts;
  fixedPorts?: typeof createUploadPorts;
}

export function createPublicServer({ policy, allowAppOrigin = false, legacyGrants = [], sessions, monitor, verify = verifyPhotoIdentity,
  verifyAccess = verifyPhotoAccess, ports = createScopedUploadPorts, fixedPorts = createUploadPorts }: Options) {
  if (policy.length && legacyGrants.length) throw Error("Ambiguous photo access configuration");
  const scopesBySubject = new Map<string, PatientLocation[]>();
  for (const { subject, branchId, departmentId } of policy) {
    const scope = { branchId, departmentId };
    const locations = scopesBySubject.get(subject);
    if (locations) locations.push(scope);
    else scopesBySubject.set(subject, [scope]);
  }
  const grantsBySubject = new Map<string, Map<string, PatientLocation>>();
  for (const { subject, patientId, branchId, departmentId } of legacyGrants) {
    const grants = grantsBySubject.get(subject) ?? new Map<string, PatientLocation>();
    grants.set(patientId, { branchId, departmentId });
    grantsBySubject.set(subject, grants);
  }
  const allowed = (subject: string) => scopesBySubject.has(subject) || grantsBySubject.has(subject);
  async function accessSubject(accessToken: string) {
    try { return (await verifyAccess(accessToken)).sub!; }
    catch { throw new UploadError("AUTH_INVALID", 401); }
  }
  async function verifyPair(accessToken: string, idToken: string) {
    try { return await verify(accessToken, idToken); }
    catch { throw new UploadError("AUTH_INVALID", 401); }
  }
  function storedSession(subject: string, accessToken: string, clientId?: string) {
    if (!allowed(subject)) throw new UploadError("PATIENT_DENIED", 403);
    const row = sessions?.get(subject, accessToken, clientId);
    if (!row) throw new UploadError("SESSION_REQUIRED", 401);
    return row;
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
    const authRoute = request.url === sessionPath;
    const route: MonitorRoute = authRoute ? "session" : request.url === photoPath ? "photo" : "other";
    const ip = monitor ? proxyIp(request) : null;
    type Verified = { subject: string; clientId?: string; session?: ReturnType<typeof sessionStatus> };
    const observed = (kind: MonitorKind, status: number, verified?: Verified, reason?: unknown) => {
      // Monitor failure, including a bad sink, must never change this response.
      try { monitor?.record({ kind, route, status, ip, verified, reason }); } catch { /* optional telemetry */ }
    };
    const respond = (status: number, data?: object) => {
      if (status >= 400) observed(status >= 500 ? "request_error" : "request_denied", status, undefined,
        (data as { error?: unknown } | undefined)?.error);
      return reply(response, status, data);
    };
    if (!(scopesBySubject.size || grantsBySubject.size) ||
      (authRoute ? !sessions : request.url !== photoPath)) return respond(404, { error: "NOT_FOUND" });
    const methods = authRoute ? ["POST", "GET", "DELETE"] : ["POST"];
    response.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    const incomingOrigin = request.headers.origin;
    const originAllowed = incomingOrigin === origin || (allowAppOrigin && incomingOrigin === appOrigin);
    if (incomingOrigin !== undefined && !originAllowed) return respond(403, { error: "ORIGIN_DENIED" });
    if (originAllowed) response.setHeader("Access-Control-Allow-Origin", incomingOrigin!);
    if (request.method === "OPTIONS") {
      const requested = String(request.headers["access-control-request-headers"] ?? "").toLowerCase().split(",");
      if (!originAllowed || !methods.includes(request.headers["access-control-request-method"] ?? "") ||
        requested.some(header => authRoute
          ? !["authorization", "x-clevervet-id-token", "x-clevervet-session-id"].includes(header.trim()) : !corsHeaders.has(header.trim())))
        return respond(403, { error: "PREFLIGHT_DENIED" });
      response.setHeader("Access-Control-Allow-Methods", methods.join(", "));
      response.setHeader("Access-Control-Allow-Headers", authRoute ? "Authorization, X-CleverVet-ID-Token, X-CleverVet-Session-ID" : allowedHeaders.join(", "));
      response.setHeader("Access-Control-Max-Age", "600");
      return respond(204);
    }
    if (!methods.includes(request.method ?? "")) return respond(405, { error: "METHOD_DENIED" });
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      requests = 0;
      rates.clear();
    }
    if (++requests > 60 || active >= 2) {
      response.setHeader("Retry-After", "60");
      return respond(429, { error: "RATE_LIMIT" });
    }
    const accessToken = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
    const presentedId = request.headers["x-clevervet-id-token"];
    const clientId = request.headers["x-clevervet-session-id"];
    if ((clientId !== undefined && !isClientSessionId(clientId)) ||
      (clientId !== undefined && !authRoute && (presentedId !== undefined || !sessions)) ||
      !isPhotoToken(accessToken) || (presentedId !== undefined && !isPhotoToken(presentedId)) ||
      (request.method === "POST" && (authRoute || !sessions) && presentedId === undefined))
      return respond(401, { error: "AUTH_REQUIRED" });
    active++;
    try {
      if (authRoute && sessions) {
        if (request.headers["transfer-encoding"] !== undefined ||
          Number(request.headers["content-length"] ?? 0) !== 0) throw new UploadError("BODY_NOT_ALLOWED");
        if (request.method === "POST" && typeof presentedId === "string") {
          const identity = await verifyPair(accessToken, presentedId);
          if (!allowed(identity.subject)) throw new UploadError("PATIENT_DENIED", 403);
          if (!recentIssuance(identity.accessIssuedAt, now) || !recentIssuance(identity.idIssuedAt, now))
            throw new UploadError("SESSION_REAUTH_REQUIRED", 401);
          const storage = photoStorage(identity.storage);
          const row = sessions.register({ subject: identity.subject, clientId, accessToken, idToken: presentedId,
            accessExpiresAt: identity.accessExpiresAt, idExpiresAt: identity.idExpiresAt, storageExpiresAt: storage.expiresAt });
          const status = sessionStatus(row);
          observed("session_registered", 200, { subject: identity.subject, clientId, session: status });
          return respond(200, status);
        }
        const subject = await accessSubject(accessToken);
        if (request.method === "DELETE") {
          const removed = sessions.remove(subject, accessToken, clientId);
          if (removed) observed("session_deleted", 204, { subject, clientId, session: sessionStatus(removed) });
          return respond(204);
        }
        const row = storedSession(subject, accessToken, clientId);
        const identity = await verifyPair(accessToken, row.idToken);
        photoStorage(identity.storage);
        if (storedSession(subject, accessToken, clientId) !== row) throw new UploadError("SESSION_REQUIRED", 401);
        const status = sessionStatus(row);
        observed("session_checked", 200, { subject, clientId, session: status });
        return respond(200, status);
      }
      const row = presentedId === undefined ? storedSession(await accessSubject(accessToken), accessToken, clientId) : undefined;
      const { subject, storage, expiresAt: tokenExpiry } = await verifyPair(accessToken, row?.idToken ?? presentedId as string);
      const patientId = request.headers["x-patient-id"];
      const id = typeof patientId === "string" && uuid.test(patientId) ? patientId.toLowerCase() : undefined;
      const locations = scopesBySubject.get(subject);
      const fixedLocation = id ? grantsBySubject.get(subject)?.get(id) : undefined;
      if (!id || (!locations && !fixedLocation)) throw new UploadError("PATIENT_DENIED", 403);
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
      const { credentials, expiresAt: storageExpiry } = photoStorage(storage);
      const expiresAt = Math.min(tokenExpiry, storageExpiry ?? Infinity, row ? sessionStatus(row).usableUntil : Infinity);
      const stillAllowed = () => {
        if (row && storedSession(subject, accessToken, clientId) !== row) throw new UploadError("SESSION_REQUIRED", 401);
        if (expiresAt <= Date.now()) throw new UploadError("AUTH_EXPIRING", 401);
      };
      const jpeg = await readJpeg(request);
      if (jpeg.length > maxBytes) throw new UploadError("TOO_LARGE", 413);
      const expiresIn = Math.floor((expiresAt - Date.now()) / 1000);
      if (expiresAt - Date.now() < photoReauthMargin) throw new UploadError("AUTH_EXPIRING", 401);
      stillAllowed();
      const key = JSON.stringify([subject, clientId ?? null, id, requestId.toLowerCase()]);
      for (const [resultKey, entry] of results) if (now - entry.at >= 600_000) results.delete(resultKey);
      const bytes = digest(jpeg);
      const previous = results.get(key);
      if (previous) {
        if (previous.bytes !== bytes) throw new UploadError("REQUEST_ID_CONFLICT", 409);
        return respond(previous.outcome.status, previous.outcome.body);
      }
      if (patientsInFlight.has(id)) throw new UploadError("UPLOAD_IN_PROGRESS", 409);
      patientsInFlight.add(id);
      let outcome: Outcome;
      try {
        const upload = new AdminPhotoUpload({ photoAuthority: async () => ({ accessToken, credentials, expiresIn }) },
          new Set([id]), () => {}, locations ? ports(locations) : fixedPorts(fixedLocation), (patient, previous) => {
            stillAllowed();
            checkActiveCard(patient, previous);
          });
        const result = await upload.upload(id, jpeg, true);
        outcome = { status: 200, body: { confirmed: result.confirmed, photo: result.photo } };
        observed("photo_uploaded", 200, { subject, clientId, session: row ? sessionStatus(row) : undefined });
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
      return respond(outcome.status, outcome.body);
    } catch (error) {
      if (!response.destroyed) {
        if (!request.complete) response.setHeader("Connection", "close");
        if (error instanceof UploadError) return respond(error.status, { error: error.code });
        return respond(502, { error: "UPLOAD_FAILED" });
      }
    } finally { active--; }
  });
  if (monitor) server.once("close", () => { void monitor.close(); });
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 100;
  if (sessions) {
    const prune = () => { try { sessions.prune(); } catch { /* authenticated routes fail closed */ } };
    prune();
    const timer = setInterval(prune, 60_000);
    timer.unref();
    server.once("close", () => clearInterval(timer));
  }
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PHOTO_BACKEND_PORT ?? "8787");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error("Invalid PHOTO_BACKEND_PORT");
  let policy: PhotoAccessRule[] = [];
  let legacyGrants: LegacyGrant[] = [];
  if (process.env.PHOTO_UPLOADS_ENABLED === "true") {
    const policyFile = process.env.PHOTO_POLICY_FILE;
    const grantFile = process.env.PHOTO_GRANTS_FILE;
    if (!!policyFile === !!grantFile) throw Error("Exactly one photo access configuration is required");
    try {
      if (policyFile) policy = parsePhotoPolicy(readFileSync(policyFile, "utf8"));
      if (grantFile) legacyGrants = parseLegacyGrants(readFileSync(grantFile, "utf8"));
    } catch { throw Error("Could not load photo access configuration"); }
  }
  let sessions: PhotoSessions | undefined;
  if (process.env.PHOTO_SESSIONS_ENABLED === "true") {
    const state = process.env.STATE_DIRECTORY;
    const credentials = process.env.CREDENTIALS_DIRECTORY;
    if (!state || !credentials) throw Error("Photo session systemd directories required");
    let key: Buffer;
    try { key = readFileSync(join(credentials, "photo-session-key")); }
    catch { throw Error("Could not load photo session encryption key"); }
    sessions = new PhotoSessions(join(state, "sessions.aead"), key);
  }
  sharp.cache(false);
  sharp.concurrency(1);
  let monitor: PhotoMonitor | undefined;
  if (process.env.PHOTO_MONITOR_FILE) {
    try {
      const credentials = process.env.CREDENTIALS_DIRECTORY;
      if (!credentials) throw Error();
      const key = readFileSync(join(credentials, "photo-monitor-key"));
      try { monitor = new PhotoMonitor(process.env.PHOTO_MONITOR_FILE, key); }
      finally { key.fill(0); }
    } catch { console.warn("Photo monitoring is disabled: export configuration unavailable"); }
  }
  const server = createPublicServer({ policy, legacyGrants, sessions, monitor,
    allowAppOrigin: allowAppOriginFromConfig(process.env.PHOTO_ALLOW_APP_ORIGIN) });
  server.listen(port, "127.0.0.1");
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close());
}
