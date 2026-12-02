import { patientPhotoUrl } from "./PatientPhoto";

const localPhotoUrl = "https://192.168.3.108:8443/api/test/photo";
const patientUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function createLocalPhotoUpload(initialToken: string, fetchImpl: typeof fetch = fetch) {
  let token = initialToken;
  let closed = false;
  const requests = new Set<AbortController>();
  return {
    async upload(patientId: string, jpeg: Blob): Promise<string> {
      if (closed || !token) throw Error("Сессия Test3 завершена.");
      if (!patientUuid.test(patientId) || jpeg.type !== "image/jpeg" || jpeg.size < 1 || jpeg.size > 8 * 1024 * 1024)
        throw Error("Выберите JPEG размером не более 8 МБ и корректного пациента.");
      const controller = new AbortController(); requests.add(controller);
      const timer = setTimeout(() => controller.abort(), 120_000);
      try {
        const response = await fetchImpl(localPhotoUrl, {
          method: "POST", mode: "cors", credentials: "omit", cache: "no-store", redirect: "error",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/jpeg", "X-Patient-Id": patientId,
            "X-Request-ID": crypto.randomUUID(), "X-Confirm-Conflict-Risk": "yes" },
          body: jpeg, signal: controller.signal,
        });
        const data: unknown = await response.json().catch(() => null);
        const value = data && typeof data === "object" ? data as { confirmed?: unknown; photo?: unknown; error?: unknown } : {};
        if (!response.ok) {
          const code = typeof value.error === "string" ? value.error : "HTTP_ERROR";
          if (response.status === 401 || code === "CLEVERVET_SESSION_UNAVAILABLE") throw Error("Серверная сессия CleverVet истекла. Подключите её в админке.");
          if (response.status === 403) throw Error("Нет доступа к этому пациенту или пользователю.");
          if (response.status === 413 || response.status === 415) throw Error("JPEG отклонён сервером. Проверьте формат и размер.");
          if (code.startsWith("S3_")) throw Error("Ошибка загрузки фотографии в S3. Проверьте журнал админки.");
          if (code.startsWith("PATIENT_PUT") || code === "PATIENT_CHANGED") throw Error("Не удалось подтвердить обновление пациента. Проверьте карточку перед повтором.");
          throw Error(`Не удалось сохранить фотографию: ${code}. Проверьте карточку перед повтором.`);
        }
        if (closed || value.confirmed !== true || !patientPhotoUrl(value.photo))
          throw Error("Backend не подтвердил сохранение фотографии. Проверьте карточку перед повтором.");
        return value.photo as string;
      } catch (error) {
        if (closed) throw Error("Сессия Test3 завершена.");
        if (controller.signal.aborted) throw Error("Ответ Orange Pi не получен. Проверьте карточку перед повтором.");
        if (error instanceof TypeError) throw Error("Нет соединения с Orange Pi. Проверьте локальную сеть, сертификат и разрешения Safari для доступа к локальному HTTPS.");
        throw error;
      } finally { clearTimeout(timer); requests.delete(controller); }
    },
    close() { closed = true; token = ""; requests.forEach(request => request.abort()); requests.clear(); },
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
