import { randomUUID } from "node:crypto";
import { HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { AdminOidcSession } from "./oidcSession.js";
import type { PatientLocation } from "./patientApi.js";

const api = "https://backend.clevervet.tech/api";
const bucket = "clevervet-patient-photos";
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type Level = "DEBUG" | "INFO" | "WARN" | "ERROR" | "SUCCESS";
export class UploadError extends Error {
  constructor(readonly code: string, readonly status = 400, options?: ErrorOptions) { super(code, options); }
}
export function patientIdFromUrl(input: string): string | undefined {
  try { const url = new URL(input);
    if (url.protocol !== "https:" || !["app.clevervet.tech", "www.app.clevervet.tech"].includes(url.hostname) ||
      url.port || url.username || url.password || url.search || url.hash) return;
    const match = /^\/patients\/([^/]+)(?:\/treatment-board)?\/?$/.exec(url.pathname);
    return match && uuid.test(match[1]) ? match[1] : undefined;
  } catch { return; }
}
export function jpegDimensions(bytes: Uint8Array) {
  if (bytes.length < 16 || bytes.length > 8 * 1024 * 1024 || bytes[0] !== 255 || bytes[1] !== 216 ||
    bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return;
  let at = 2;
  while (at + 4 < bytes.length - 2) {
    if (bytes[at++] !== 255) return;
    while (bytes[at] === 255) at++;
    const marker = bytes[at++];
    if (marker === 218) return;
    const length = bytes[at] * 256 + bytes[at + 1];
    if (length < 2 || at + length > bytes.length - 2) return;
    if ([192, 193, 194, 195, 198, 199, 201, 202].includes(marker)) {
      const height = bytes[at + 3] * 256 + bytes[at + 4];
      const width = bytes[at + 5] * 256 + bytes[at + 6];
      return width > 0 && height > 0 && width <= 20000 && height <= 20000 ? { width, height } : undefined;
    }
    at += length;
  }
}
type Patient = Record<string, unknown> & { id: string; photo?: unknown };
export interface UploadPorts {
  getPatient(token: string, id: string, recheckLocation?: boolean): Promise<{ patient: Patient; etag?: string; status: number; ms: number }>;
  putPatient(token: string, id: string, patient: Patient, etag?: string): Promise<{ status: number; ms: number }>;
  putObject(credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }, key: string, jpeg: Uint8Array): Promise<{ status: number; ms: number }>;
  headObject(credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }, key: string): Promise<{ status: number; ms: number; size?: number }>;
}
const ms = (start: number) => Math.round(performance.now() - start);
async function location(token: string, id: string) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const options = { headers, cache: "no-store" as const, redirect: "error" as const, signal: AbortSignal.timeout(10000) };
  let branchesResponse: Response;
  try { branchesResponse = await fetch(api + "/branches", options); }
  catch { throw new UploadError("BRANCH_GET_NETWORK", 502); }
  if (!branchesResponse.ok) throw new UploadError(`BRANCH_GET_HTTP_${branchesResponse.status}`, 502);
  const branches: unknown = await branchesResponse.json();
  if (!Array.isArray(branches)) throw new UploadError("BRANCH_FORMAT_UNEXPECTED", 502);
  for (const rawBranch of branches) {
    if (!rawBranch || typeof rawBranch !== "object") continue;
    const branch = rawBranch as Record<string, unknown>;
    if (typeof branch.id !== "string" || !uuid.test(branch.id)) continue;
    const departments = Array.isArray(branch.departments) ? branch.departments : [];
    for (const rawDepartment of departments) {
      if (!rawDepartment || typeof rawDepartment !== "object") continue;
      const department = rawDepartment as Record<string, unknown>;
      if (typeof department.id !== "string" || !uuid.test(department.id)) continue;
      let response: Response;
      try { response = await fetch(`${api}/branches/${branch.id}/departments/${department.id}/patients`, options); }
      catch { throw new UploadError("PATIENT_LIST_NETWORK", 502); }
      if (!response.ok) continue;
      const list: unknown = await response.json();
      if (Array.isArray(list) && list.some(item => item && typeof item === "object" && (item as { id?: unknown }).id === id))
        return { branch: branch.id, department: department.id };
    }
  }
  throw new UploadError("PATIENT_NOT_ACCESSIBLE", 404);
}
type LocatePatient = (token: string, id: string, recheckLocation?: boolean) => Promise<{ branch: string; department: string }>;

async function listedInDepartment(fetchImpl: typeof fetch, token: string, id: string,
  { branchId, departmentId }: PatientLocation, signal: AbortSignal) {
  let response: Response;
  try {
    response = await fetchImpl(`${api}/branches/${branchId}/departments/${departmentId}/patients`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, cache: "no-store", redirect: "error", signal,
    });
  } catch { throw new UploadError("PATIENT_LIST_NETWORK", 502); }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if ([401, 403, 404].includes(response.status)) return false;
    throw new UploadError(`PATIENT_LIST_HTTP_${response.status}`, 502);
  }
  const patients: unknown = await response.json().catch(() => undefined);
  if (!Array.isArray(patients)) throw new UploadError("PATIENT_LIST_FORMAT_UNEXPECTED", 502);
  return patients.some(patient => typeof patient?.id === "string" && patient.id.toLowerCase() === id);
}

// Each upload resolves its location once. Recheck membership in that same department before PUT.
export function createScopedUploadPorts(locations: readonly PatientLocation[], fetchImpl: typeof fetch = fetch): UploadPorts {
  let resolved: PatientLocation | undefined;
  const locate: LocatePatient = async (token, id, recheckLocation) => {
    if (!resolved) {
      const signal = AbortSignal.timeout(10_000);
      for (const candidate of locations) {
        if (await listedInDepartment(fetchImpl, token, id, candidate, signal)) {
          resolved = candidate;
          break;
        }
      }
    } else if (recheckLocation && !await listedInDepartment(fetchImpl, token, id, resolved, AbortSignal.timeout(10_000))) {
      throw new UploadError("PATIENT_DENIED", 403);
    }
    if (!resolved) throw new UploadError("PATIENT_DENIED", 403);
    return { branch: resolved.branchId, department: resolved.departmentId };
  };
  return uploadPorts(locate, true, fetchImpl);
}

export function createUploadPorts(fixedLocation?: PatientLocation): UploadPorts {
  const locate = fixedLocation
    ? async () => ({ branch: fixedLocation.branchId, department: fixedLocation.departmentId })
    : location;
  return uploadPorts(locate, fixedLocation !== undefined, fetch);
}

function uploadPorts(locate: LocatePatient, scoped: boolean, fetchImpl: typeof fetch): UploadPorts {
  return {
  async getPatient(token, id, recheckLocation) {
    const { branch, department } = await locate(token, id, recheckLocation);
    const start = performance.now();
    let response: Response;
    try { response = await fetchImpl(`${api}/branches/${branch}/departments/${department}/patients/${id}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000) }); }
    catch { throw new UploadError("PATIENT_GET_NETWORK", 502); }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      if (scoped && [401, 403, 404].includes(response.status)) throw new UploadError("PATIENT_DENIED", 403);
      throw new UploadError(`PATIENT_GET_HTTP_${response.status}`, 502);
    }
    const patient: unknown = await response.json();
    if (!patient || typeof patient !== "object" || Array.isArray(patient) || (patient as Patient).id !== id)
      throw new UploadError("PATIENT_FORMAT_UNEXPECTED", 502);
    return { patient: patient as Patient, etag: response.headers.get("etag") ?? undefined, status: response.status, ms: ms(start) };
  },
  async putPatient(token, id, patient, etag) {
    const { branch, department } = await locate(token, id);
    const start = performance.now();
    const response = await fetchImpl(`${api}/branches/${branch}/departments/${department}/patients/${id}`, {
      method: "PUT", headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json",
        ...(etag ? { "If-Match": etag } : {}) }, body: JSON.stringify(patient), cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000) });
    await response.body?.cancel().catch(() => {});
    return { status: response.status, ms: ms(start) };
  },
  async putObject(credentials, key, jpeg) {
    const client = new S3Client({ region: "ru-central1", endpoint: "https://storage.yandexcloud.net", forcePathStyle: true, credentials, maxAttempts: 1 });
    const start = performance.now();
    try { const result = await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: jpeg, ContentType: "image/jpeg" }), { abortSignal: AbortSignal.timeout(10000) });
      return { status: result.$metadata.httpStatusCode ?? 200, ms: ms(start) };
    } catch (error) { const value = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (value.name === "ExpiredToken" || value.name === "ExpiredTokenException")
        throw new UploadError("S3_CREDENTIALS_EXPIRED", 401);
      const signature = ["SignatureDoesNotMatch", "InvalidAccessKeyId", "InvalidToken"].includes(value.name ?? "");
      throw new UploadError(signature ? "S3_SIGNATURE_INVALID" : value.$metadata?.httpStatusCode ?
        `S3_PUT_HTTP_${value.$metadata.httpStatusCode}` : "S3_PUT_NETWORK", 502, { cause: error });
    } finally { client.destroy(); }
  },
  async headObject(credentials, key) {
    const client = new S3Client({ region: "ru-central1", endpoint: "https://storage.yandexcloud.net", forcePathStyle: true, credentials, maxAttempts: 1 });
    const start = performance.now();
    try { const result = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(10000) });
      return { status: result.$metadata.httpStatusCode ?? 200, ms: ms(start), size: result.ContentLength };
    } catch (error) { const value = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (value.name === "ExpiredToken" || value.name === "ExpiredTokenException")
        throw new UploadError("S3_CREDENTIALS_EXPIRED", 401);
      const signature = ["SignatureDoesNotMatch", "InvalidAccessKeyId", "InvalidToken"].includes(value.name ?? "");
      throw new UploadError(signature ? "S3_SIGNATURE_INVALID" : value.$metadata?.httpStatusCode ?
        `S3_HEAD_HTTP_${value.$metadata.httpStatusCode}` : "S3_HEAD_NETWORK", 502, { cause: error });
    } finally { client.destroy(); }
  },
  };
}
export const realUploadPorts = createUploadPorts();
export class AdminPhotoUpload {
  private busy = false;
  constructor(private readonly oidc: Pick<AdminOidcSession, "photoAuthority">, private readonly allowed: ReadonlySet<string>,
    private readonly emit: (level: Level, message: string) => void, private readonly ports: UploadPorts = realUploadPorts,
    private readonly checkCard?: (patient: Patient, previous?: Patient) => void) {}
  async upload(id: string, jpeg: Uint8Array, riskConfirmed: boolean) {
    if (this.busy) throw new UploadError("UPLOAD_IN_PROGRESS", 409);
    if (!this.allowed.has(id) || !uuid.test(id)) throw new UploadError("PATIENT_DENIED", 403);
    if (!riskConfirmed) throw new UploadError("CONFLICT_RISK_NOT_CONFIRMED");
    if (!jpegDimensions(jpeg)) throw new UploadError("JPEG_INVALID", 415);
    this.busy = true;
    let uploaded = false;
    try {
      this.emit("INFO", "Проверка серверной сессии");
      let authority: Awaited<ReturnType<AdminOidcSession["photoAuthority"]>>;
      try { authority = await this.oidc.photoAuthority(); }
      catch (error) { const message = error instanceof Error ? error.message : "";
        throw new UploadError(["CLEVERVET_SESSION_UNAVAILABLE", "JWT_VERIFICATION_FAILED", "S3_CREDENTIALS_UNAVAILABLE"].includes(message)
          ? message : "JWT_VERIFICATION_FAILED", 401); }
      this.emit("DEBUG", `JWT: valid, expires_in=${authority.expiresIn}s`);
      const before = await this.ports.getPatient(authority.accessToken, id);
      this.checkCard?.(before.patient);
      this.emit("DEBUG", `Patient GET: HTTP ${before.status}, ${before.ms} ms`);
      this.emit("DEBUG", `Patient photo: ${typeof before.patient.photo === "string" && before.patient.photo ? "present" : "absent"}`);
      this.emit("INFO", `JPEG подготовлен, ${jpeg.length} bytes`);
      const key = `${randomUUID()}.jpg`;
      const photo = `https://storage.yandexcloud.net/${bucket}/${key}`;
      try {
        const put = await this.ports.putObject(authority.credentials, key, jpeg);
        uploaded = true;
        this.emit("DEBUG", `S3 PutObject: HTTP ${put.status}, ${put.ms} ms`);
      } catch (error) {
        if (!(error instanceof UploadError) || error.code !== "S3_PUT_NETWORK") throw error;
        this.emit("WARN", "S3 PutObject: ответ не получен; проверка HEAD без повтора записи");
        try { const check = await this.ports.headObject(authority.credentials, key);
          if (check.status !== 200 || check.size !== jpeg.length) throw Error("HEAD_MISMATCH");
          uploaded = true;
          this.emit("DEBUG", `S3 HEAD после неопределённого PUT: HTTP ${check.status}, ${check.ms} ms`);
        } catch (checkError) {
          throw new UploadError("S3_PUT_RESULT_UNCERTAIN", 502, { cause: new AggregateError([error, checkError]) });
        }
      }
      const head = await this.ports.headObject(authority.credentials, key);
      this.emit("DEBUG", `S3 HEAD: HTTP ${head.status}, ${head.ms} ms`);
      if (head.status !== 200 || head.size !== jpeg.length) throw new UploadError("S3_HEAD_MISMATCH", 502);
      const current = await this.ports.getPatient(authority.accessToken, id, true);
      this.checkCard?.(current.patient, before.patient);
      this.emit("DEBUG", `Patient recheck: HTTP ${current.status}, ${current.ms} ms`);
      if (before.patient.photo !== current.patient.photo)
        throw new UploadError("PATIENT_CHANGED", 409);
      const etag = /^"[^"\r\n]*"$/.test(current.etag ?? "") ? current.etag : undefined;
      let putStatus: number | undefined;
      try { const result = await this.ports.putPatient(authority.accessToken, id, { ...current.patient, photo }, etag);
        putStatus = result.status; this.emit("DEBUG", `CleverVet PUT: HTTP ${result.status}, ${result.ms} ms`);
      } catch { this.emit("WARN", "CleverVet PUT: результат неоднозначен, выполняется контрольный GET"); }
      if (putStatus === 401 || putStatus === 403 || putStatus === 404) throw new UploadError("PATIENT_DENIED", 403);
      if (putStatus === 409 || putStatus === 412) throw new UploadError("PATIENT_CHANGED", 409);
      let confirmed: Awaited<ReturnType<UploadPorts["getPatient"]>>;
      try { confirmed = await this.ports.getPatient(authority.accessToken, id); }
      catch { throw new UploadError("PATIENT_PUT_UNCONFIRMED", 502); }
      this.emit("DEBUG", `Patient final GET: HTTP ${confirmed.status}, ${confirmed.ms} ms`);
      if (confirmed.patient.photo !== photo) throw new UploadError("PATIENT_PUT_UNCONFIRMED", 502);
      this.emit("SUCCESS", "Фотография успешно сохранена");
      return { confirmed: true, photo, putStatus: putStatus ?? null };
    } catch (error) {
      if (uploaded) this.emit("WARN", "S3 PutObject выполнен; карточка может остаться без новой фотографии");
      const code = error instanceof UploadError ? error.code : "UPLOAD_FAILED";
      this.emit("ERROR", code);
      throw error instanceof UploadError ? error : new UploadError(code, 502);
    } finally { this.busy = false; }
  }
}
