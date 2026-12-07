import { useEffect, useRef, useState } from "react";
import type { Patient } from "./model";
import { patientPhotoUrl } from "./PatientPhoto";
import { PhotoResultUnknown } from "./photoBackend";
import {
  PHOTO_PICKER_TYPES,
  PHOTO_UPLOAD_UNAVAILABLE,
  preparePatientPhoto,
  type PreparedPatientPhoto,
} from "./patientPhotoProcessing";

type Processor = (file: File) => Promise<PreparedPatientPhoto>;

export function PatientPhotoDialog({
  patient,
  onClose,
  processor = preparePatientPhoto,
  upload,
  onSaved,
  onReconciled,
}: {
  patient: Patient;
  onClose: () => void;
  processor?: Processor;
  upload?: (patientId: string, jpeg: Blob) => Promise<string>;
  onSaved?: (photo: string) => void;
  onReconciled?: (photo: string | null) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const previewRef = useRef<string | null>(null);
  const sequence = useRef(0);
  const saving = useRef(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<PreparedPatientPhoto | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stage, setStage] = useState("");
  const hasPhoto = !!patient.photo;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => {
      sequence.current++;
      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
      dialog.current?.close();
      previous?.focus();
    };
  }, []);

  async function choose(file?: File) {
    if (!file || saving.current) return;
    const current = ++sequence.current;
    setBusy(true);
    setError("");
    setPrepared(null);
    try {
      const next = await processor(file);
      if (current !== sequence.current) return;
      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
      const url = URL.createObjectURL(next.blob);
      previewRef.current = url;
      setPreview(url);
      setPrepared(next);
    } catch (cause) {
      if (current !== sequence.current) return;
      setPreview(null);
      setError(
        cause instanceof Error
          ? cause.message
          : "Не удалось подготовить фотографию.",
      );
    } finally {
      if (current === sequence.current) setBusy(false);
    }
  }

  async function save() {
    if (!prepared || busy || saving.current) return;
    if (!upload) { setError(PHOTO_UPLOAD_UNAVAILABLE); return; }
    const current = sequence.current;
    saving.current = true;
    setBusy(true); setError(""); setStage("Загрузка фотографии…");
    try {
      const photo = await upload(patient.id, prepared.blob);
      if (current !== sequence.current) return;
      if (!patientPhotoUrl(photo)) throw Error("Backend не подтвердил сохранение фотографии.");
      onSaved?.(photo);
      onClose();
    } catch (cause) {
      if (current !== sequence.current) return;
      if (cause instanceof PhotoResultUnknown) {
        setPrepared(null);
        if (cause.observedPhoto !== undefined) onReconciled?.(cause.observedPhoto);
      }
      setError(cause instanceof Error ? cause.message : "Не удалось сохранить фотографию.");
    } finally {
      saving.current = false;
      if (current === sequence.current) { setBusy(false); setStage(""); }
    }
  }

  return (
    <dialog
      ref={dialog}
      className="bottom-sheet test3-dialog patient-photo-dialog"
      aria-labelledby="patient-photo-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="sheet-handle" />
      <header className="sheet-header">
        <div>
          <p className="eyebrow">{patient.name}</p>
          <h2 id="patient-photo-title">
            {hasPhoto ? "Заменить фото" : "Добавить фото"}
          </h2>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="Закрыть выбор фотографии"
          disabled={busy}
          onClick={onClose}
        >
          ×
        </button>
      </header>

      {preview ? (
        <img className="patient-photo-preview" src={preview} alt="Предпросмотр" />
      ) : (
        <div className="patient-photo-preview empty" aria-hidden="true">
          {patient.name.slice(0, 1)}
        </div>
      )}

      <label className="secondary full patient-photo-picker">
        {busy && !stage ? "Подготовка изображения…" : "Выбрать изображение"}
        <input
          type="file"
          accept={PHOTO_PICKER_TYPES}
          disabled={busy}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            void choose(file);
          }}
        />
      </label>
      {prepared && (
        <p className="micro" role="status">
          JPEG · {prepared.width} × {prepared.height} · готов к предварительному
          просмотру
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {stage && <p className="micro" role="status">{stage}</p>}
      <div className="sheet-actions">
        <button type="button" className="quiet" disabled={busy} onClick={onClose}>
          Отмена
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || !prepared}
          onClick={() => void save()}
        >
          Сохранить
        </button>
      </div>
    </dialog>
  );
}
