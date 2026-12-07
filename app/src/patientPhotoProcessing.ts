export const PHOTO_UPLOAD_UNAVAILABLE =
  "Сохранение фотографии недоступно в этой сессии.";

export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
export const PHOTO_PICKER_TYPES = "image/jpeg,image/png,image/webp,image/avif,image/heic,image/heif,.heic,.heif";

export interface PreparedPatientPhoto {
  blob: Blob;
  width: number;
  height: number;
}

export function containedImageSize(width: number, height: number, limit = 1600) {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    limit <= 0
  )
    throw new Error("Некорректный размер изображения.");
  const scale = Math.min(1, limit / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function supportedPatientPhoto(file: Pick<File, "type" | "size"> & Partial<Pick<File, "name">>) {
  const type = file.type.toLowerCase();
  return (
    file.size > 0 &&
    file.size <= 30 * 1024 * 1024 &&
    (PHOTO_PICKER_TYPES.split(",").includes(type) ||
      ((!type || type === "application/octet-stream") && /\.(?:jpe?g|png|webp|avif|heic|heif)$/i.test(file.name ?? "")))
  );
}

async function decodeWithImage(file: File) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    return image;
  } catch {
    throw new Error(
      "Safari не смог прочитать изображение. Выберите JPEG или PNG; поддержка HEIC зависит от версии браузера.",
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function preparePatientPhoto(
  file: File,
  limit = 1600,
  quality = 0.86,
): Promise<PreparedPatientPhoto> {
  if (!supportedPatientPhoto(file))
    throw new Error(
      "Выберите JPEG, PNG, WebP, AVIF, HEIC или HEIF размером не более 30 МБ.",
    );
  const source = await decodeWithImage(file);
  const { width, height } = containedImageSize(
    source.naturalWidth,
    source.naturalHeight,
    Math.min(limit, 3200),
  );
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Браузер не поддерживает обработку изображения.");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, width, height);
  for (const compression of [quality, Math.min(quality, 0.65)]) {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", compression));
    if (!blob?.size || blob.type !== "image/jpeg")
      throw new Error("Не удалось преобразовать изображение в JPEG.");
    if (blob.size <= MAX_PHOTO_BYTES) return { blob, width, height };
  }
  throw new Error("После сжатия JPEG превышает 8 МБ. Выберите изображение меньшего размера.");
}
