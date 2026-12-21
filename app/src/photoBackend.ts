import { patientPhotoUrl } from "./PatientPhoto";
import { cleverVetSubject, currentPhotoIdToken, jwtExpiresAt } from "./authImport";
import { MAX_PHOTO_BYTES } from "./patientPhotoProcessing";

const publicPhotoUrl = "https://vetbackend.space/api/test/photo";
const sessionUrl = "https://vetbackend.space/api/auth/session";
const patientUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export class PhotoResultUnknown extends Error {
  constructor(message: string, readonly observedPhoto?: string | null) { super(message); }
}

export function createPublicPhotoUpload(initialToken: string, initialIdToken?: string, fetchImpl: typeof fetch = fetch) {
  let token = initialToken;
  let idToken = currentPhotoIdToken(token, initialIdToken);
  initialIdToken = undefined;
  let closed = false;
  let request: AbortController | undefined;
  let endpoint: "unchecked" | "legacy" | "session" = "unchecked";
  let sessionReady = false;
  let check: Promise<void> | undefined;

  async function authRequest(method: "POST" | "GET" | "DELETE", accessToken: string, identity?: string) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      return await fetchImpl(sessionUrl, {
        method, mode: "cors", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
        headers: { Authorization: `Bearer ${accessToken}`, ...(identity ? { "X-CleverVet-ID-Token": identity } : {}) },
        keepalive: method !== "GET", signal: controller.signal,
      });
    } finally { clearTimeout(timeout); }
  }

  function prepare(freshIdToken?: string): Promise<void> {
    if (closed || !cleverVetSubject(token) || (jwtExpiresAt(token) ?? 0) <= Date.now()) return Promise.resolve();
    if (check) return freshIdToken ? check.then(() => prepare(freshIdToken)) : check;
    const fresh = currentPhotoIdToken(token, freshIdToken);
    if (fresh) {
      idToken = fresh;
      sessionReady = false;
    }
    if (sessionReady || (endpoint === "legacy" && !fresh)) return Promise.resolve();
    const identity = currentPhotoIdToken(token, idToken);
    const credential = token;
    endpoint = "session";
    check = (async () => {
      try {
        const response = await authRequest(identity ? "POST" : "GET", credential, identity);
        if (closed) return;
        if (response.status === 404) {
          endpoint = "legacy";
          return;
        }
        if (response.ok && (await response.json())?.active === true && !closed) {
          sessionReady = true;
          idToken = undefined;
        }
      } catch { /* session availability never blocks the other CleverVet features */ }
    })().finally(() => { check = undefined; });
    return check;
  }

  return {
    prepare,
    async revoke() {
      const credential = token;
      if (!credential || endpoint !== "session") return;
      await check;
      const response = await authRequest("DELETE", credential);
      if (response.status !== 204 && response.status !== 404) throw Error("PHOTO_SESSION_DELETE_FAILED");
    },
    async upload(patientId: string, jpeg: Blob): Promise<string> {
      if (closed || !token) throw Error("Сессия Test3 завершена.");
      if (check) await check;
      else if (endpoint === "session" && !sessionReady && idToken) await prepare();
      if (closed || !token) throw Error("Сессия Test3 завершена.");
      const identity = endpoint !== "session" ? currentPhotoIdToken(token, idToken) : undefined;
      if (endpoint !== "session" && !identity)
        throw Error("Для загрузки фото нужен свежий ID-токен CleverVet. Откройте оригинальный CleverVet и снова войдите в Test3 через DeepStay.");
      if (request) throw Error("Фотография уже отправляется.");
      if (!patientUuid.test(patientId) || jpeg.type !== "image/jpeg" || jpeg.size < 1 || jpeg.size > MAX_PHOTO_BYTES)
        throw Error("Выберите JPEG размером не более 8 МБ и корректного пациента.");
      const controller = new AbortController();
      request = controller;
      const timer = setTimeout(() => controller.abort(), 90_000);
      try {
        const requestId = crypto.randomUUID();
        const send = (providedId?: string) => fetchImpl(publicPhotoUrl, {
          method: "POST", mode: "cors", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/jpeg", "X-Patient-Id": patientId,
            "X-Request-ID": requestId, ...(providedId ? { "X-CleverVet-ID-Token": providedId } : {}) },
          body: jpeg, signal: controller.signal,
        });
        const read = async (response: Response) => {
          const data: unknown = await response.json().catch(() => null);
          return data && typeof data === "object" ? data as { confirmed?: unknown; photo?: unknown; error?: unknown } : {};
        };
        let response = await send(identity);
        let value = await read(response);
        // An old backend may hide its missing session endpoint behind CORS.
        const legacyId = !closed && !sessionReady && !identity && response.status === 401 &&
          value.error === "AUTH_REQUIRED" ? currentPhotoIdToken(token, idToken) : undefined;
        if (legacyId) {
          endpoint = "legacy";
          response = await send(legacyId);
          value = await read(response);
        }
        if (!response.ok) {
          const code = typeof value.error === "string" ? value.error : "HTTP_ERROR";
          if (code === "SESSION_STORAGE_UNAVAILABLE")
            throw Error("Хранилище сессий сервера фотографий временно недоступно.");
          if (code === "SESSION_REQUIRED" || code === "S3_CREDENTIALS_EXPIRED")
            throw Error("Сеанс загрузки фото отсутствует или истёк. Откройте CleverVet и снова войдите в Test3 через DeepStay.");
          if (response.status === 401) throw Error("Данные входа CleverVet истекли или недействительны. Войдите в Test3 заново.");
          if (response.status === 403) throw Error("Сервер не разрешил этому пользователю сохранить фото пациента.");
          if (response.status === 413 || response.status === 415) throw Error("JPEG отклонён сервером. Проверьте формат и размер.");
          if (response.status === 429) throw Error("Сервер ограничил частоту загрузок. Подождите и попробуйте снова.");
          if (response.status >= 500 || code === "PATIENT_CHANGED" || code === "UPLOAD_IN_PROGRESS")
            throw new PhotoResultUnknown("Сервер не подтвердил сохранение фотографии.");
          throw Error("Сервер отклонил загрузку фотографии.");
        }
        const photo = patientPhotoUrl(value.photo);
        if (closed || value.confirmed !== true || !photo)
          throw new PhotoResultUnknown("Сервер не подтвердил сохранение фотографии.");
        return photo;
      } catch (error) {
        if (closed) throw Error("Сессия Test3 завершена.");
        if (controller.signal.aborted || error instanceof TypeError)
          throw new PhotoResultUnknown("Не получен ответ от сервера фотографий.");
        throw error;
      } finally { clearTimeout(timer); request = undefined; }
    },
    close() {
      closed = true; token = ""; idToken = undefined; request?.abort();
    },
  };
}

/** Synthetic local route. No server credentials are placed in Test3. */
export async function uploadMockPatientPhoto(
  baseUrl: string, callerToken: string, patientId: string, jpeg: Blob,
  requestId = crypto.randomUUID(), fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" && !(base.protocol === "http:" && ["127.0.0.1", "localhost"].includes(base.hostname)))
    throw Error("Адрес backend должен использовать HTTPS или локальное соединение.");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(patientId) || jpeg.type !== "image/jpeg" || jpeg.size > 8 * 1024 * 1024)
    throw Error("Недопустимая фотография или пациент.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const response = await fetchImpl(new URL(`/api/mock/patients/${encodeURIComponent(patientId)}/photo`, base), {
      method: "POST", mode: "cors", credentials: "omit", cache: "no-store", redirect: "error",
      headers: { Authorization: `Bearer ${callerToken}`, "Content-Type": "image/jpeg", "X-Request-ID": requestId },
      body: jpeg, signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) throw Error("Нет доступа к сохранению фотографии.");
    if (!response.ok) throw Error("Не удалось сохранить фотографию.");
    const result: unknown = await response.json();
    const photo = result && typeof result === "object" ? (result as { photo?: unknown; confirmed?: unknown }).photo : null;
    const confirmed = result && typeof result === "object" && (result as { confirmed?: unknown }).confirmed === true;
    if (!confirmed || !patientPhotoUrl(photo)) throw Error("Backend не подтвердил сохранение фотографии.");
    return photo as string;
  } catch (error) {
    if (controller.signal.aborted) throw Error("Превышено время ожидания backend.");
    throw error;
  } finally { clearTimeout(timer); }
}
