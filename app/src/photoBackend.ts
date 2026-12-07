import { patientPhotoUrl } from "./PatientPhoto";
import { currentPhotoIdToken } from "./authImport";
import { MAX_PHOTO_BYTES } from "./patientPhotoProcessing";

const publicPhotoUrl = "https://vetbackend.space/api/test/photo";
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
  return {
    async upload(patientId: string, jpeg: Blob): Promise<string> {
      if (closed || !token) throw Error("Сессия Test3 завершена.");
      const identity = currentPhotoIdToken(token, idToken);
      if (!identity) throw Error("Для загрузки фото нужен свежий ID-токен CleverVet. Завершите сеанс Test3 и войдите через обновлённый DeepStay.");
      if (request) throw Error("Фотография уже отправляется.");
      if (!patientUuid.test(patientId) || jpeg.type !== "image/jpeg" || jpeg.size < 1 || jpeg.size > MAX_PHOTO_BYTES)
        throw Error("Выберите JPEG размером не более 8 МБ и корректного пациента.");
      const controller = new AbortController();
      request = controller;
      const timer = setTimeout(() => controller.abort(), 90_000);
      try {
        const response = await fetchImpl(publicPhotoUrl, {
          method: "POST", mode: "cors", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/jpeg", "X-Patient-Id": patientId,
            "X-Request-ID": crypto.randomUUID(), "X-CleverVet-ID-Token": identity },
          body: jpeg, signal: controller.signal,
        });
        const data: unknown = await response.json().catch(() => null);
        const value = data && typeof data === "object" ? data as { confirmed?: unknown; photo?: unknown; error?: unknown } : {};
        if (!response.ok) {
          const code = typeof value.error === "string" ? value.error : "HTTP_ERROR";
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
