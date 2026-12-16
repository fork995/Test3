import { AppointmentHeader, zoneLabel } from "./AppointmentHeader";
import { shortDate } from "./WardControls";
import { deletionProblem, type PrescriptionAction } from "./prescriptions";
import { useEffect, useRef } from "react";
import {
  LABELS,
  STATUS,
  REASONS,
  parameters,
  safeColor,
  instant,
  type Revision,
  type Entry,
  type Result,
  lastKnownRevision,
} from "./model";
import { cellWriteProblem, type ResultTarget } from "./resultWriter";
import { enabledRevision } from "./cellAvailability";
import {
  classifySchedule,
  hasScheduledTaskOn,
  hourStart,
  MANUAL_AS_NEEDED_LABEL,
} from "./hourlySummary";
import { formatStamp, formatTime } from "./time";
import type { Selection } from "./Grid";
import { cellRevisions } from "./cellAppearance";
import { clinicalFields, workClinicalFields, clinicalTitle } from "./clinical";

const priority = new Map([
  ["calculated.total", 0],
  ["calculated.amount", 1],
  ["specifics.route", 2],
  ["specifics.concentration", 3],
]);
const sourcePaths = new Set([
  "specifics.weight", "specifics.patientWeightKg", "specifics.patientWeight",
  "specifics.dosage", "specifics.dose", "specifics.doseValue",
]);

export function Details({
  selection,
  demo,
  zone,
  onClose,
  diagnostic = false,
  onEdit,
  onManage,
}: {
  selection: Selection;
  demo?: boolean;
  zone: string;
  onClose: () => void;
  diagnostic?: boolean;
  onEdit?: (revision: Revision, at: number, existing?: Result) => void;
  onManage?: (action: PrescriptionAction) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    { index, at, entries } = selection;
  useEffect(() => {
    const dialog = ref.current,
      previous = document.activeElement as HTMLElement | null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      previous?.focus();
    };
  }, []);
  const revisions: Revision[] = selection.revision
    ? [selection.revision]
    : entries?.length
      ? [...new Set(entries.map((e) => e.revision))]
      : at !== undefined
        ? [
            ...new Set(
              [
                ...cellRevisions(index, at, zone),
                enabledRevision(index.chain, at, zone),
              ].filter((r): r is Revision => !!r),
            ),
          ]
        : [
            [...index.chain.elements]
              .filter(
                (r) =>
                  r.start !== null &&
                  r.start <= Date.now() &&
                  (r.end === null || Date.now() < r.end),
              )
              .sort((a, b) => b.start! - a.start!)[0] ??
              lastKnownRevision(index.chain) ??
              index.chain.elements.at(-1),
          ].filter((r): r is Revision => !!r);
  const orderedRevisions = [...revisions].sort(
    (a, b) =>
      (a.start ?? instant(a.created) ?? Infinity) -
      (b.start ?? instant(b.created) ?? Infinity),
  );
  const versionStamp = (time: number) => `${formatStamp(time, zone)} ${zoneLabel(zone)}`;
  const multiple = index.chain.elements.length > 1;
  const actions = onEdit && selection.patient
    ? index.chain.elements.map((revision) => {
        const asNeeded = classifySchedule(revision) === "MANUAL_AS_NEEDED";
        const time =
          at ??
          (asNeeded
            ? Math.floor(Date.now() / 60000) * 60000
            : hourStart(Date.now(), zone));
        const manual = !hasScheduledTaskOn(revision, time, zone);
        const target: ResultTarget = {
          patient: selection.patient!,
          chainId: index.chain.id,
          revision,
          at: time,
          zone,
          chain: index.chain,
        };
        if (
          cellWriteProblem(target) ||
          (entries?.length ?? 0) > 0 ||
          revision.results.some((r) => r.at === time)
        )
          return null;
        return (
          <div className="mark-action" key={revision.id}>
            {multiple && revision.start !== null && (
              <small>Начало версии · {versionStamp(revision.start)}</small>
            )}
            {at === undefined && <small>Время отметки · {versionStamp(time)}</small>}
            <button className="primary full add-result" onClick={() => onEdit(revision, time)}>
              {manual
                ? "Добавить событие по необходимости"
                : `Открыть отметку на ${formatTime(time, zone)}`}
              <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
                <path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="2" />
              </svg>
            </button>
          </div>
        );
      }).filter(Boolean)
    : [];
  const status = entries?.length === 1
    ? STATUS[entries[0].result.status] || "Уточнить статус"
    : entries?.length
      ? `Отметок · ${entries.length}`
      : selection.scheduled ? "Без отметки" : null;

  function resultView(e: Entry) {
    const r = e.result;
    const interval = index.intervalByRevision.get(e.revision);
    const uncertain =
      diagnostic &&
      e.revision.start !== null &&
      classifySchedule(e.revision) !== "MANUAL_AS_NEEDED" &&
      (!interval ||
        interval.ambiguous ||
        r.at === null ||
        interval.start === null ||
        interval.end === null ||
        r.at < interval.start ||
        r.at >= interval.end);
    return (
      <article
        key={`${e.revision.id}-${r.id}`}
        className="result-detail"
        style={{ borderColor: safeColor(e.revision.color) }}
      >
        <h3>
          {r.color.trim() && (
            <i
              className="swatch result-color-swatch"
              aria-label="Индивидуальная подкраска отметки"
              title="Подкраска этой отметки"
              style={{ background: safeColor(r.color) }}
            />
          )}
          {STATUS[r.status] || r.status || "Статус не указан"}
        </h3>
        {diagnostic && (
          <p className="micro">API status: {r.status || "не указан"}</p>
        )}
        {uncertain && (
          <p className="micro warning">
            Принадлежность результата действующему интервалу редакции не
            подтверждена.
          </p>
        )}
        <dl>
          <dt>Время отметки</dt>
          <dd>{formatStamp(r.at, zone)}</dd>
          <dt>Запись создана</dt>
          <dd>{formatStamp(instant(r.created), zone)}</dd>
          {r.reason && (
            <>
              <dt>Причина</dt>
              <dd>
                {REASONS[r.reason] || r.reason}
                {diagnostic && REASONS[r.reason] ? ` · ${r.reason}` : ""}
              </dd>
            </>
          )}
          {r.comment && (
            <>
              <dt>Комментарий</dt>
              <dd className="pre-wrap">{r.comment}</dd>
            </>
          )}
        </dl>
        {onEdit && r.at !== null && selection.patient && multiple && e.revision.start !== null && (
          <p className="micro">Начало версии · {versionStamp(e.revision.start)}</p>
        )}
        {onEdit && r.at !== null && selection.patient && (
          <button
            className="secondary small"
            disabled={
              !!cellWriteProblem({
                patient: selection.patient,
                chainId: index.chain.id,
                revision: e.revision,
                at: r.at,
                zone,
                existing: r,
                chain: index.chain,
              })
            }
            onClick={() => onEdit(e.revision, r.at!, r)}
          >
            Изменить отметку
          </button>
        )}
        {diagnostic && (
          <p className="micro">
            Цвет результата: {r.color || "не указан"}; hour: {r.hour}
          </p>
        )}
      </article>
    );
  }
  return (
    <dialog
      ref={ref}
      className="bottom-sheet test3-dialog appointment-details"
      aria-labelledby="detail-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <AppointmentHeader
        patient={selection.patient}
        demo={demo}
        at={at}
        zone={zone}
        title="Детали"
        closeLabel="Закрыть детали"
        onClose={onClose}
      />
      <div className="detail-category">
        <p className="eyebrow">{LABELS[index.chain.type] || index.chain.type}</p>
        {status && <span>{status}</span>}
      </div>
      <h2 id="detail-title">
        {clinicalTitle(
          index.chain,
          orderedRevisions.length === 1 ? orderedRevisions[0] : undefined,
        )}
      </h2>
      {at !== undefined && (
        <div className="detail-hour">
          <div>
            <span>Выбранный час · {zoneLabel(zone)}</span>
            <strong>{formatTime(at, zone)}</strong> {shortDate(at, zone)}
          </div>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
          </svg>
        </div>
      )}
      {!diagnostic && !!selection.warnings?.length && entries === undefined && (
        <p className="notice">
          Расписание требует уточнения. Проверьте назначение в CleverVet.
        </p>
      )}
      {diagnostic && selection.warnings?.length ? (
        <p className="notice">{selection.warnings.join(" ")}</p>
      ) : null}
      {entries?.length === 0 && !selection.scheduled && (
        <p className="micro">Отметки для этой ячейки нет</p>
      )}
      {entries?.map(resultView)}
      {orderedRevisions.map((revision, i) => {
        const manual = classifySchedule(revision) === "MANUAL_AS_NEEDED",
          fields = clinicalFields(index.chain, revision),
          warnings = workClinicalFields(index.chain, revision).warnings;
        // Keep the prescribed weight and any inputs with calculation warnings in view.
        const source = warnings.length ? [] : fields.filter(f => sourcePaths.has(f.path));
        const main = fields.filter(f => !source.includes(f)).sort((a, b) =>
          (priority.get(a.path) ?? priority.size) - (priority.get(b.path) ?? priority.size),
        );
        const fieldList = (items: typeof fields) => (
          <dl className="detail-fields">
            {items.map(f => (
              <div key={f.path}>
                <dt>{f.label}</dt>
                <dd>{f.value}</dd>
              </div>
            ))}
          </dl>
        );
        return (
          <section key={revision.id} className="revision-detail">
            {manual && <p className="micro">{MANUAL_AS_NEEDED_LABEL}</p>}
            {warnings.length > 0 && (
              <p className="micro warning">{warnings.join(" · ")}</p>
            )}
            {main.length > 0 && fieldList(main)}
            {revision.instruction && (
              <div className="detail-instruction">
                <h3>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                    <path d="M5 3h14v12l-6 6H5zM13 21v-6h6M8 7h8M8 11h6" />
                  </svg>
                  Инструкция
                </h3>
                <p className="pre-wrap">{revision.instruction}</p>
              </div>
            )}
            <div className="detail-version">
              <h3>
                <i className="swatch" style={{ background: safeColor(revision.color) }} />
                {diagnostic ? `Редакция ${revision.id}` : "Версия назначения"}
                {!diagnostic && orderedRevisions.length > 1 && ` · ${i + 1}`}
              </h3>
              <div>Начало · {revision.start === null
                ? "Не задано · редакция неактивна"
                : versionStamp(revision.start)}</div>
              {revision.end !== null && <div>Окончание · {versionStamp(revision.end)}</div>}
            </div>
            {source.length > 0 && (
              <details className="detail-source">
                <summary>Исходные параметры</summary>
                {fieldList(source)}
              </details>
            )}
            {diagnostic && (
              <details>
                <summary>Диагностика и исходные параметры</summary>
                <dl>
                  <dt>prescription ID</dt>
                  <dd>{revision.id}</dd>
                  <dt>parentId</dt>
                  <dd>{revision.parentId || "—"}</dd>
                  <dt>dates.periodicity</dt>
                  <dd>
                    {revision.periodicity === null
                      ? "null"
                      : String(revision.periodicity)}
                  </dd>
                  <dt>Цвет редакции</dt>
                  <dd>{revision.color || "не указан"}</dd>
                  <dt>Создана</dt>
                  <dd>{formatStamp(instant(revision.created), zone)}</dd>
                  {parameters(revision.specifics).map(([key, value]) => (
                    <div key={key}>
                      <dt>{key}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            )}
          </section>
        );
      })}
      {onManage && (
        <details className="prescription-actions">
          <summary>Действия с назначением</summary>
          {index.chain.elements.length === 1 && index.chain.elements[0].start === null && !index.chain.elements[0].rawStart && !index.chain.elements[0].rawEnd && !index.chain.elements[0].results.length && !index.chain.elements[0].parentId && (
            <button className="secondary small" onClick={() => onManage("activate")}>Активировать</button>
          )}
          {index.chain.elements.at(-1)?.start != null && index.chain.elements.at(-1)?.end != null && index.chain.elements.at(-1)!.end! <= Date.now() && (
            <button className="secondary small" onClick={() => onManage("resume")}>Возобновить</button>
          )}
          {index.chain.elements.at(-1)?.start != null && index.chain.elements.at(-1)?.end != null && (
            <button className="secondary small" onClick={() => onManage("adjustEnd")}>Изменить дату прекращения</button>
          )}
          <button
            className="secondary small"
            disabled={
              index.chain.elements.at(-1)?.start == null ||
              index.chain.elements.at(-1)?.end !== null
            }
            onClick={() => onManage("revise")}
          >
            Изменить параметры
          </button>
          <button
            className="secondary small"
            disabled={
              index.chain.elements.at(-1)?.start == null ||
              index.chain.elements.at(-1)?.end !== null
            }
            onClick={() => onManage("finish")}
          >
            Завершить действие
          </button>
          {index.chain.elements.length > 1 && (
            <button
              className="secondary small"
              disabled={!!deletionProblem(index.chain, true)}
              onClick={() => onManage("deleteRevision")}
            >
              Удалить последнюю редакцию
            </button>
          )}
          <button
            className="quiet small danger-text"
            disabled={!!deletionProblem(index.chain, false, true)}
            onClick={() => onManage("deleteChain")}
          >
            Удалить назначение
          </button>
          {deletionProblem(index.chain, false, true) && (
            <p className="micro">
              Удаление недоступно: состояние истории не подтверждено.
            </p>
          )}
        </details>
      )}
      {index.unplaced.length > 0 && (
        <details>
          <summary>
            Отметки без точного времени ({index.unplaced.length})
          </summary>
          {index.unplaced.slice(0, 100).map(resultView)}
        </details>
      )}
      {actions.length ? (
        <footer className={actions.length === 1 ? "mark-footer" : "mark-options"}>
          {actions}
        </footer>
      ) : (
        <button className="secondary full" onClick={onClose}>Закрыть</button>
      )}
    </dialog>
  );
}
