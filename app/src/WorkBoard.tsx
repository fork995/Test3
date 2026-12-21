import { patientMeta } from "./AppointmentHeader";
import { useMemo, useRef, useState } from "react";
import type { Patient, IndexedChain } from "./model";
import type { CardData } from "./store";
import type { Period } from "./period";
import {
  API_SCHEDULE_POLICY,
  DEMO_SCHEDULE_POLICY,
  buildPatientSchedule,
  currentHourStart,
  summaryForHour,
  type PatientSchedule,
} from "./scheduleEngine";
import { formatTime, HOUR } from "./time";
import { WorkRow, type Row } from "./WorkRow";
import type { Selection } from "./Grid";
import { WindowedList } from "./WindowedList";
import { shortDate, WardIcon } from "./WardControls";
import { classifySchedule, hourColumns } from "./hourlySummary";
import { feedSlot, manualFeedResults } from "./generalFeedModel";
import { PatientPhoto } from "./PatientPhoto";

export type TimeView = "past" | "current" | "next" | "later" | number;

interface Prepared {
  patient: Patient;
  data?: CardData;
  schedule: PatientSchedule;
}
const rowId = (row: Row) => row.key;

export function WorkBoard({
  patients,
  snapshot,
  period,
  zone,
  now,
  category,
  demo,
  history,
  expanded,
  setExpanded,
  onSelect,
  onOpenPatient,
  onRetry,
  view,
  setView,
  renderFilters,
  summary,
  compact = false,
  individual = false,
}: {
  patients: Patient[];
  snapshot: Map<string, CardData>;
  period: Period | null;
  zone: string;
  now: number;
  category: string;
  demo: boolean;
  history: boolean;
  expanded: Set<string>;
  setExpanded: (fn: (old: Set<string>) => Set<string>) => void;
  onSelect: (s: Selection) => void;
  onOpenPatient: (p: Patient) => void;
  onRetry: (card: string) => void;
  view: TimeView;
  setView: (view: TimeView) => void;
  renderFilters?: (status?: React.ReactNode) => React.ReactNode;
  summary?: React.ReactNode;
  compact?: boolean;
  individual?: boolean;
}) {
  const policy = demo ? DEMO_SCHEDULE_POLICY : API_SCHEDULE_POLICY;
  const cache = useRef(
    new WeakMap<IndexedChain[], Map<string, PatientSchedule>>(),
  );
  const prepared = useMemo(
    () =>
      patients.map((patient) => {
        const data = snapshot.get(patient.cardId);
        const key = JSON.stringify([
          period?.key,
          period?.start,
          period?.end,
          zone,
          patient.treatmentStart,
          patient.sheets.map((s) => [s.start, s.end, s.source]),
          category,
          policy.id,
        ]);
        let schedule: PatientSchedule = {
          slots: [],
          tasks: [],
          issues: [],
          totalChains: 0,
          complete: false,
        };
        if (data?.hasData || data?.phase === "ready") {
          let entries = cache.current.get(data.indexes);
          if (!entries) {
            entries = new Map();
            cache.current.set(data.indexes, entries);
          }
          const found = entries.get(key);
          if (found) schedule = found;
          else {
            schedule = buildPatientSchedule(
              data.indexes,
              patient,
              period,
              policy,
              category,
              zone,
            );
            entries.set(key, schedule);
            while (entries.size > 4)
              entries.delete(entries.keys().next().value!);
          }
        }
        return { patient, data, schedule };
      }),
    [patients, snapshot, period, category, policy, zone],
  );
  const issues = prepared.reduce((sum, p) => sum + p.schedule.issues.length, 0),
    unloaded = prepared.filter(
      (p) => !p.data?.hasData && p.data?.phase !== "ready",
    ),
    stale = prepared.filter((p) => p.data?.phase === "error");
  const refreshing = prepared.filter(
    (p) => p.data?.hasData && ["queued", "loading"].includes(p.data.phase),
  );
  const incomplete =
    issues > 0 ||
    unloaded.length > 0 ||
    stale.length > 0 ||
    refreshing.length > 0 ||
    !period;
  const [historyOpen, setHistoryOpen] = useState(new Map<number, boolean>());
  const [feedFilter, setFeedFilter] = useState<"all" | "required" | "missed">("all");
  const start = currentHourStart(now, zone);
  const bucketAt = (at: number) =>
    at < start
      ? "overdue"
      : at < start + HOUR
        ? "current"
        : at < start + 2 * HOUR
          ? "next"
          : "later";
  function toggle(key: string) {
    setExpanded((old) => {
      const next = new Set(old);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  function groupIdentity(patient: Patient) {
    return <span className="group-identity">
      <strong>{[patient.name, patient.cage].filter(Boolean).join(" · ")}</strong>
      {patientMeta(patient)}
    </span>;
  }
  function patientRows(
    key: string,
    groups: { prepared: Prepared; rows: Row[] }[],
    caption?: string,
    historyHour?: number,
  ) {
    return groups.map(({ prepared: p, rows }) => {
      const expansion = JSON.stringify([key, p.patient.id, p.patient.cardId]),
        open = individual ? !expanded.has(`collapsed:${expansion}`) : expanded.has(expansion);
      return (
        <section className="work-patient" key={expansion}>
          <div className="work-group-heading" data-pinned={open}>
            {open && caption && groupIdentity(p.patient)}
            <button
              className="work-patient-toggle"
              aria-expanded={open}
              aria-label={`${open ? "Свернуть" : "Раскрыть"} ${p.patient.name}, ${rows.length} назначений, ${caption || key}`}
              onClick={() => toggle(individual ? `collapsed:${expansion}` : expansion)}
            >
              {caption ? <span className="work-patient-name">{caption}</span> : (
                <span className="work-identity">
                  {groupIdentity(p.patient)}
                  {historyHour !== undefined && (
                    <span className="group-hour">{formatTime(historyHour, zone)} · {shortDate(historyHour, zone)}</span>
                  )}
                </span>
              )}
              <b className="work-count">{rows.length}</b>
              <span aria-hidden="true">{open ? "⌃" : "⌄"}</span>
            </button>
            {caption && selected !== "later" && renderFilters?.()}
          </div>
          {open && (
            <>
              {!individual && <button
                className="quiet work-open-patient"
                onClick={() => onOpenPatient(p.patient)}
              >
                Открыть пациента ›
              </button>}
              <WindowedList
                items={rows}
                id={rowId}
                render={(row) => (
                  <WorkRow
                    row={row}
                    showDate={key === "overdue"}
                    zone={zone}
                    onSelect={(s) => onSelect({ ...s, patient: p.patient })}
                  />
                )}
              />
            </>
          )}
        </section>
      );
    });
  }
  function taskRows(
    bucket: "overdue" | "current" | "next" | "later",
    hour?: number,
  ) {
    return prepared
      .map((p) => ({
        prepared: p,
        rows: p.schedule.tasks
          .filter(
            (task) =>
              bucketAt(task.at) === bucket &&
              (hour === undefined ||
                (task.at >= hour && task.at < hour + HOUR)),
          )
          .map((task) => ({ ...task, warnings: [], scheduled: true })),
      }))
      .filter((p) => p.rows.length);
  }
  function count(groups: { rows: Row[] }[]) {
    return groups.reduce((sum, p) => sum + p.rows.length, 0);
  }
  const hourDone = (at: number) =>
    !unloaded.length &&
    !stale.length &&
    !refreshing.length &&
    !!period &&
    prepared.reduce(
      (sum, p) => sum + summaryForHour(p.schedule, at, now, zone).scheduled,
      0,
    ) > 0 &&
    prepared.every(
      (p) => summaryForHour(p.schedule, at, now, zone).unmarked === 0,
    );
  const historyGroups = useMemo(() => {
    const map = new Map<number, { prepared: Prepared; rows: Row[] }[]>();
    if (!history || !period) return map;
    for (const p of prepared) {
      const byHour = new Map<number, Row[]>();
      for (const index of p.data?.indexes ?? []) {
        if (category !== "ALL" && index.chain.type !== category) continue;
        for (const entry of index.entries) {
          if (
            entry.result.at! < period.start ||
            entry.result.at! >= period.end ||
            (!compact && !["EXECUTED", "NOT_EXECUTED"].includes(entry.result.status) &&
              classifySchedule(entry.revision) !== "MANUAL_AS_NEEDED")
          )
            continue;
          const hour = currentHourStart(entry.result.at!, zone);
          const bucket = byHour.get(hour) ?? [];
          bucket.push({
            key: `${index.chain.id}:${entry.revision.id}:${entry.result.id}:${entry.result.at}`,
            index,
            revision: entry.revision,
            entry,
            at: entry.result.at,
            warnings: [],
          });
          byHour.set(hour, bucket);
        }
      }
      for (const [hour, rows] of byHour) {
        rows.sort((a, b) => a.at! - b.at!);
        map.set(hour, [...(map.get(hour) ?? []), { prepared: p, rows }]);
      }
    }
    return map;
  }, [history, period, prepared, category, zone, compact]);
  const allSlots = prepared.flatMap(p => p.schedule.slots.map(slot => ({ ...feedSlot(slot), patient: p.patient })));
  const manualUnknown = period ? prepared.flatMap(p => (p.data?.indexes ?? [])
    .filter(index => category === "ALL" || index.chain.type === category)
    .flatMap(index => manualFeedResults(index, period.start, period.end))
    .filter(item => item.state === "unknown")
    .map(item => ({ slot: item, entries: item.entries, state: item.state, patient: p.patient }))) : [];
  const working = [...allSlots.filter(item => item.state === "unmarked" || item.state === "unknown"), ...manualUnknown];
  const missedCount = working.filter(item => item.state === "unmarked" && bucketAt(item.slot.at) === "overdue").length;
  const unmarked = working.filter(item => item.state === "unmarked").length;
  const displayed = working.filter(item => feedFilter === "all" || (item.state === "unmarked" && (feedFilter === "required" || bucketAt(item.slot.at) === "overdue")));
  function compactItems(bucket: "overdue" | "current" | "next" | "later", hour?: number) {
    return displayed.filter(item => bucketAt(item.slot.at) === bucket && (hour === undefined || (item.slot.at >= hour && item.slot.at < hour + HOUR))).sort((a,b) => a.slot.at - b.slot.at);
  }
  function compactRows(items: typeof displayed, scope: string, caption: string) {
    const groups = new Map<string, { patient: Patient; rows: Row[] }>();
    for (const item of items) {
      const id = JSON.stringify([item.patient.id, item.patient.cardId]);
      const group = groups.get(id) ?? { patient: item.patient, rows: [] };
      group.rows.push({ ...item.slot, at: item.slot.at, warnings: [], scheduled: item.state === "unmarked", undefinedStatus: item.state === "unknown", entries: item.entries });
      groups.set(id, group);
    }
    return [...groups].map(([id, group]) => {
      const key = `compact:${scope}:${id}`;
      const open = expanded.has(key);
      const { patient } = group;
      const name = [patient.name, patient.cage].filter(Boolean).join(" · ");
      const meta = patientMeta(patient);
      return <section className="compact-feed-patient" key={key}>
        <div className="compact-feed-patient-head" data-pinned={open}>
          <button type="button" className="compact-feed-patient-photo" aria-label={`Открыть карту пациента ${name}`} onClick={() => onOpenPatient(patient)}>
            <PatientPhoto patient={patient} demo={demo} animalFallback />
          </button>
          <button
            type="button"
            className="compact-feed-patient-toggle"
            aria-expanded={open}
            aria-label={`${open ? "Свернуть" : "Раскрыть"} ${name}, ${meta ? meta + ", " : ""}${group.rows.length} назначений, ${caption}`}
            onClick={() => toggle(key)}
          >
            <span className="work-identity">
              <strong>{name}</strong>
              {meta && <span>{meta}</span>}
              {open && <span className="group-hour">{caption}</span>}
            </span>
            <span className="compact-feed-patient-count">{group.rows.length}</span>
            <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <path d={open ? "M4 8h8" : "m4 6 4 4 4-4"} />
            </svg>
          </button>
          <button type="button" className="work-card-link" aria-label={`Карта · ${name}`} onClick={() => onOpenPatient(patient)}>Карта</button>
        </div>
        {open && <WindowedList items={group.rows} id={rowId} render={row => (
          <WorkRow row={row} showDate={scope === "overdue"} zone={zone}
            onSelect={selection => onSelect({ ...selection, patient: group.patient })} />
        )} />}
      </section>;
    });
  }

  const idlePatients = prepared.filter(
    p => p.data?.hasData && p.schedule.complete && p.schedule.tasks.length === 0,
  );
  const hours = useMemo(() => {
    if (!period) return [];
    // A shift starting at e.g. 08:30 also has a final partial clock hour.
    return hourColumns({ start: currentHourStart(period.start, zone), end: period.end }, zone);
  }, [period, zone]);
  const hourOptions = useMemo(() => hours.map(at =>
    <option value={at} key={at}>{formatTime(at, zone)} · {shortDate(at, zone)}</option>
  ), [hours, zone]);
  const currentInShift = !period || (start < period.end && start + HOUR > period.start);
  const nextInShift = !period || (start + HOUR < period.end && start + 2 * HOUR > period.start);
  const defaultView = currentInShift ? "current" : period && period.end <= start ? "past" : hours[0] ?? "current";
  const outsideShift = typeof view === "number" ? !hours.includes(view) : view === "next" && !nextInShift;
  const selected = view === "current" || outsideShift ? defaultView : view;
  const earlier = compact ? displayed.filter(item => bucketAt(item.slot.at) === "overdue") : [];
  const pastCount = compact ? earlier.length : count(taskRows("overdue"));
  const earlierUnknown = earlier.filter(item => item.state === "unknown").length;
  const laterItems = compact ? compactItems("later").map(item => item.slot.at)
    : taskRows("later").flatMap(group => group.rows.map(row => row.at));
  const laterHours = selected === "later"
    ? [...new Set(laterItems.map(at => currentHourStart(at, zone)))].sort((a,b) => a-b)
    : [];
  const statuses = compact && !history && (
    <nav className="compact-feed-filters" aria-label="Фильтр заданий">
      {([["all", "Все", working.length], ["required", "Требуют", unmarked], ["missed", "Пропущенные", missedCount]] as const).map(([value,label,total]) => (
        <button key={value} className={feedFilter === value ? "active" : ""}
          aria-pressed={feedFilter === value} onClick={() => {
            setFeedFilter(value);
            if (value === "missed") setView("past");
          }}>{label} · {total}</button>
      ))}
    </nav>
  );

  function timeSection(at: number | null) {
    const bucket = at === null ? "overdue" : bucketAt(at);
    // Relative tabs follow the clock without closing a patient's expanded rows.
    const hour = typeof selected === "number" || selected === "later" ? at ?? undefined : undefined;
    const scope = hour === undefined ? bucket : `hour:${hour}`;
    const caption = at === null ? "Прошедшие часы" : `${formatTime(at, zone)} · ${shortDate(at, zone)}`;
    const individualRows = compact ? [] : taskRows(bucket, hour);
    const items = compact ? compactItems(bucket, hour) : [];
    const amount = compact ? items.length : count(individualRows);
    const unknown = items.filter(item => item.state === "unknown").length;
    const done = amount === 0 && at !== null && hourDone(at);
    return (
      <section className={`time-block ${bucket === "overdue" ? "past" : bucket}-block`} key={at ?? "past"}>
        {compact ? <>
          <h2 className="work-time-title">
            {at === null ? caption : formatTime(at, zone)} · {unknown ? "Задания" : "Без отметки"}
            <span data-status={done ? "done" : "planned"}>{amount}</span>
            {at !== null && <small>{shortDate(at, zone)}</small>}
          </h2>
          {unknown > 0 && <p className="micro">Без отметки · {amount - unknown} · Статус не определён · {unknown}</p>}
          {compactRows(items, scope, caption)}
        </> : amount ? patientRows(scope, individualRows, caption) : (
          <div className="work-group-heading"><h2>{caption}</h2>{renderFilters?.()}</div>
        )}
        {!amount && <p className="work-empty">
          {done ? "Все рассчитанные назначения имеют отметку" : "Подтверждённых заданий в выборке нет"}
          {incomplete ? " · см. уточнения" : ""}.
        </p>}
      </section>
    );
  }
  function chooseTime(value: TimeView) {
    setView(value);
    if (value !== "past" && feedFilter === "missed") setFeedFilter("all");
  }
  const pickedHour = selected === "current" ? start : selected === "next" ? start + HOUR : selected;
  return (
    <div className="work-board">
      {compact && renderFilters?.(statuses)}
      {incomplete && (
        <p className="schedule-alert" role="status">
          Рабочий список неполон
          {issues ? ` · расписание требует уточнения: ${issues}` : ""}
          {unloaded.length
            ? ` · загружается пациентов: ${unloaded.length}`
            : ""}
          {stale.length ? ` · ошибок обновления: ${stale.length}` : ""}
          {refreshing.length ? " · обновляются ранее полученные данные" : ""}.
        </p>
      )}
      {history ? (
        <section className="work-history">
          <div className="work-group-heading">
            <h2>История отметок</h2>
            {individual && renderFilters?.()}
          </div>
          {[...historyGroups].sort(([a],[b]) => b - a).map(([hour, groups], position) => {
            const open = historyOpen.get(hour) ?? (individual && position === 0);
            return (
              <section key={hour} className="time-block">
                <button className="time-toggle" data-pinned={open && individual} aria-expanded={open} onClick={() =>
                  setHistoryOpen(old => new Map(old).set(hour, !open))
                }>
                  {open && individual && groupIdentity(groups[0].prepared.patient)}
                  {shortDate(hour, zone)} · {formatTime(hour, zone)}
                  <span>{count(groups)} {open ? "⌃" : "⌄"}</span>
                </button>
                {open && (individual ? groups.map(({ prepared: p, rows }) =>
                  <WindowedList key={p.patient.cardId} items={rows} id={rowId} render={row =>
                    <WorkRow row={row} zone={zone} onSelect={s => onSelect({ ...s, patient: p.patient })} />
                  } />
                ) : patientRows(`history:${hour}`, groups, undefined, hour))}
              </section>
            );
          })}
          {!historyGroups.size && <p className="work-empty">За выбранный интервал отметок не найдено.</p>}
        </section>
      ) : (
        <>
          <nav className="ward-hours" aria-label="Время назначений">
            <button type="button" className="ward-past" aria-pressed={selected === "past"}
              aria-label={earlierUnknown ? `Ранее · ${pastCount}, из них статус не определён · ${earlierUnknown}` : undefined}
              onClick={() => chooseTime("past")}>Ранее<b>{pastCount}{earlierUnknown > 0 && " ?"}</b></button>
            <button type="button" className="ward-now" disabled={!currentInShift} aria-pressed={selected === "current"}
              onClick={() => chooseTime("current")}>Сейчас<b>{formatTime(start, zone)}</b></button>
            <button type="button" className="ward-next" disabled={!nextInShift} aria-pressed={selected === "next"}
              onClick={() => chooseTime("next")}>Далее<b>{formatTime(start + HOUR, zone)}</b></button>
            <label className="ward-picker" data-active={typeof selected === "number" || selected === "later"}>
              <WardIcon name="calendar" size={17}/>Часы
              <select aria-label="Часы смены" value={typeof selected === "number" || selected === "later" ? selected : ""}
                onChange={e => chooseTime(e.target.value === "later" ? "later" : Number(e.target.value))}>
                <option disabled value="">Выберите час</option>
                <option value="later">Позже в смене · {laterItems.length}</option>
                {hourOptions}
              </select>
            </label>
          </nav>
          {compact && feedFilter !== "all" && <button className="ward-reset" onClick={() => setFeedFilter("all")}>
            {feedFilter === "missed" ? "Пропущенные" : "Требуют отметки"} · Сбросить ×
          </button>}
          {pickedHour === "later" ? (
            <div className="later-block">
              {individual && laterHours.length > 0 && <div className="work-group-heading">
                <h2>Позже в смене</h2>{renderFilters?.()}
              </div>}
              {laterHours.map(at => timeSection(at))}
              {!laterHours.length && <div className="work-group-heading">
                <p className="work-empty">В оставшиеся часы заданий нет.</p>{individual && renderFilters?.()}
              </div>}
            </div>
          ) : timeSection(pickedHour === "past" ? null : pickedHour)}
        </>
      )}
      {summary}
      {issues > 0 && (
        <section
          className={`schedule-clarification ${issues ? "has-issues" : ""}`}
          aria-label="Расписание требует уточнения"
        >
          <h2>
            Расписание требует уточнения <span>{issues}</span>
          </h2>
          {issues > 0 ? (
            patientRows(
              "unclear",
              prepared
                .map((p) => ({
                  prepared: p,
                  rows: p.schedule.issues.map((issue) => ({
                    key: issue.key,
                    index: issue.index,
                    revision: issue.revision,
                    at: null,
                    warnings: issue.reasons,
                  })),
                }))
                .filter((p) => p.rows.length),
            )
          ) : (
            <p className="work-empty">
              {unloaded.length
                ? "Проверка ещё не завершена."
                : "Неподтверждённых назначений в текущем фильтре нет."}
            </p>
          )}
        </section>
      )}
      {unloaded.length > 0 && (
        <section className="work-unloaded">
          <h2>Данные пациентов</h2>
          {unloaded.map((p) => (
            <div className="work-load-row" key={p.patient.cardId}>
              <button
                className="quiet"
                onClick={() => onOpenPatient(p.patient)}
              >
                {p.patient.name}
              </button>
              <span>
                {p.data?.phase === "error" ? "Ошибка загрузки" : "Загрузка…"}
              </span>
              {p.data?.phase === "error" && (
                <button
                  className="secondary small"
                  onClick={() => onRetry(p.patient.cardId)}
                >
                  Повторить
                </button>
              )}
            </div>
          ))}
        </section>
      )}
      {!history && (compact ? idlePatients.length > 0 && (
        <details className="time-block idle-patients" open={expanded.has("compact:idle")} onToggle={event => {
          const open = event.currentTarget.open;
          setExpanded(old => {
            if (old.has("compact:idle") === open) return old;
            const next = new Set(old);
            if (open) next.add("compact:idle"); else next.delete("compact:idle");
            return next;
          });
        }}>
          <summary className="time-toggle">Без открытых подтверждённых заданий · {idlePatients.length}</summary>
          {idlePatients.map(p => <div key={p.patient.cardId} className="work-idle-patient">
            <button className="quiet" onClick={() => onOpenPatient(p.patient)}>{p.patient.name}</button>
            <span>0 открытых подтверждённых заданий</span>
          </div>)}
        </details>
      ) : idlePatients.map(p => (
        <div key={p.patient.cardId} className="work-idle-patient">
          <button className="quiet" onClick={() => onOpenPatient(p.patient)}>{p.patient.name}</button>
          <span>0 открытых подтверждённых заданий</span>
        </div>
      )))}
    </div>
  );
}
