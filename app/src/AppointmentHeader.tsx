import type { Patient } from "./model";
import { PatientPhoto } from "./PatientPhoto";
import { formatTime } from "./time";
import { shortDate } from "./WardControls";

export function zoneLabel(zone: string) {
  return zone === "Europe/Moscow" ? "МСК" : zone;
}

export function patientMeta(patient: Patient) {
  return [patient.species, patient.weight && `${patient.weight} кг`]
    .filter(Boolean).join(" · ");
}

export function AppointmentHeader({
  patient, demo, at, zone, title, closeLabel, onClose, busy,
}: {
  patient?: Patient;
  demo?: boolean;
  at?: number | null;
  zone: string;
  title: string;
  closeLabel: string;
  onClose: () => void;
  busy?: boolean;
}) {
  return (
    <header className="sheet-header appointment-header">
      {patient && (
        <PatientPhoto patient={patient} demo={demo} animalFallback
          key={JSON.stringify([patient.id, patient.cardId])} />
      )}
      <div className="appointment-identity">
        <strong>{patient ? [patient.name, patient.cage].filter(Boolean).join(" · ") : title}</strong>
        {patient && <span>{[patientMeta(patient), title].filter(Boolean).join(" · ")}</span>}
      </div>
      {at !== undefined && (
        <span className="appointment-stamp">
          {at === null ? "Уточните время" : <>
            <strong>{formatTime(at, zone)}</strong>
            {shortDate(at, zone)} · {zoneLabel(zone)}
          </>}
        </span>
      )}
      <button type="button" className="icon-button" disabled={busy}
        aria-label={closeLabel} onClick={onClose}>×</button>
    </header>
  );
}
