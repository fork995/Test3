import { memo, useMemo, type CSSProperties } from "react";
import {
  type Category,
  type IndexedChain,
  type Revision,
  type Entry,
  STATUS,
  safeColor,
} from "./model";
import { formatTime } from "./time";
import { shortDate } from "./WardControls";
import { workClinicalFields, clinicalParameters } from "./clinical";
import type { Selection } from "./Grid";
import "./workRow.css";

export interface Row {
  key: string;
  index: IndexedChain;
  revision?: Revision;
  at: number | null;
  entry?: Entry;
  warnings: string[];
  scheduled?: boolean;
  entries?: Entry[];
  undefinedStatus?: boolean;
  patientName?: string;
}

const categoryIcons = {
  MONITORING: <path d="M10 13.5V5a2 2 0 0 1 4 0v8.5a4.5 4.5 0 1 1-4 0ZM12 10v7m5-12h2m-2 4h2"/>,
  ACTIVITY: <>
    <path d="M7.5 13.5c2-3.5 3-4.3 4.5-4.3s2.5.8 4.5 4.3c4.2 4.8 1.2 7.3-2.6 6.1a7 7 0 0 0-3.8 0c-3.8 1.2-6.8-1.3-2.6-6.1Z"/>
    <ellipse cx="4" cy="9" rx="1.5" ry="2.4" transform="rotate(-25 4 9)"/>
    <ellipse cx="9.3" cy="5.1" rx="1.5" ry="2.4"/>
    <ellipse cx="14.7" cy="5.1" rx="1.5" ry="2.4"/>
    <ellipse cx="20" cy="9" rx="1.5" ry="2.4" transform="rotate(25 20 9)"/>
  </>,
  SOLUTION: <path d="M12 2C10 6 5 10 5 14a7 7 0 1 0 14 0c0-4-5-8-7-12ZM9 14a3 3 0 0 0 3 3"/>,
  MEDICATION: <path d="M4.6 12.2a5.1 5.1 0 1 0 7.2 7.2l7.6-7.6a5.1 5.1 0 1 0-7.2-7.2ZM8.4 8.4l7.2 7.2"/>,
  PROCEDURE: <path d="M4 20V8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12H4ZM9 6V3h6v3m-6 7h6m-3-3v6"/>,
  NURSING: <path d="M12 21 4 13C-2 6 7 0 12 7c5-7 14-1 8 6Z"/>,
} satisfies Record<Category, React.ReactNode>;

export const WorkRow = memo(function WorkRow({
  row,
  showDate,
  zone,
  onSelect,
}: {
  row: Row;
  showDate?: boolean;
  zone: string;
  onSelect: (s: Selection) => void;
}) {
  const { chain } = row.index;
  const clinical = useMemo(
    () => workClinicalFields(chain, row.revision),
    [chain, row.revision],
  );
  const warnings = [...row.warnings, ...clinical.warnings];
  const parameters = clinicalParameters(chain, row.revision);
  const displayFields = clinical.fields.filter(
    (f) =>
      !["Доза из API", "Путь введения", "Скорость инфузии"].includes(f.label),
  );
  const time = row.at === null ? "Уточнить" : formatTime(row.at, zone);
  const result = row.entry?.result;
  const executed = result?.status === "EXECUTED";
  const missed = result?.status === "NOT_EXECUTED";
  return (
    <button
      type="button"
      className="work-item"
      style={
        {
          "--prescription-color": safeColor(row.revision?.color || ""),
        } as CSSProperties
      }
      onClick={() =>
        onSelect({
          index: row.index,
          revision: row.revision,
          at: row.at ?? undefined,
          entries: row.entries ?? (row.entry ? [row.entry] : row.scheduled ? [] : undefined),
          scheduled: row.scheduled,
          warnings,
        })
      }
    >
      <span className="work-category" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          {Object.hasOwn(categoryIcons, chain.type)
            ? categoryIcons[chain.type as Category]
            : <path d="M5 5h14v14H5zM9 10h6m-6 4h4"/>}
        </svg>
      </span>
      <span className="work-content">
        <span className="work-row-top">
          <time className={time.endsWith(":00") ? "work-whole-hour" : undefined}>{showDate && row.at !== null && `${shortDate(row.at, zone)} · `}{time}</time>
          <strong>
            {row.patientName ? `${row.patientName} · ` : ""}{chain.name}
            {parameters && <span className="work-dose"><span className="work-sr"> · </span>{parameters}</span>}
          </strong>
          {displayFields.map((field) => (
            <span className="work-dose" key={field.path}>
              {field.label === "Доза" ? field.value : `${field.label}: ${field.value}`}
            </span>
          ))}
          {warnings.length > 0 && (
            <span
              className="work-warning-icon"
              title="Требуется уточнение. Подробности в деталях."
              aria-label="Есть предупреждение, открыть детали"
            >
              ⚠
            </span>
          )}
        </span>
        {clinical.warnings.length > 0 && (
          <span className="work-instruction warning">{clinical.warnings[0]}</span>
        )}
        <span className="work-state">
          {row.undefinedStatus && <span className="work-mark unknown">Статус не определён</span>}
          {row.scheduled && (
            <span className="work-mark"><span className="work-sr">Запланировано, </span>без отметки</span>
          )}
          {result && !row.undefinedStatus && (
            <span className={`work-mark ${executed ? "executed" : missed ? "not-executed" : "unknown"}`}>
              <i
                aria-hidden="true"
                style={
                  result.color.trim()
                    ? { boxShadow: `inset 0 -3px 0 ${safeColor(result.color)}` }
                    : undefined
                }
              >
                {executed ? "✓" : missed ? "×" : "?"}
              </i>
              {STATUS[result.status] || result.status}
              {result.comment ? ` · ${result.comment}` : ""}
            </span>
          )}
          {row.revision?.instruction && (
            <span className="work-note">
              <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                <path d="M3 2h10v8l-4 4H3ZM9 14v-4h4M5 5h6M5 8h4"/>
              </svg>
              Инструкция<span className="work-sr">. {row.revision.instruction}</span>
            </span>
          )}
        </span>
      </span>
      <span className="work-color" aria-hidden="true" />
      <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <path d="m6 4 4 4-4 4"/>
      </svg>
    </button>
  );
});
