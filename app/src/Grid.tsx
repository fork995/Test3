import { ReadOnlyBanner } from "./ReadOnlyBanner";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  entriesInRange,
  safeColor,
  STATUS,
  lastKnownRevision,
  type IndexedChain,
  type Patient,
  type Entry,
  type Revision,
} from "./model";
import { clinicalParameters } from "./clinical";
import { cellRevisions, cellPaint, EMPTY_CELL_FILL } from "./cellAppearance";
import { classifySchedule } from "./hourlySummary";
import { HOUR, hours, formatTime, formatDate } from "./time";
import "./gridLayout.css";
export interface Selection {
  index: IndexedChain;
  patient?: import("./model").Patient;
  revision?: Revision;
  warnings?: string[];
  scheduled?: boolean;
  at?: number;
  entries?: Entry[];
}
export const GRID_ROW = 64,
  GRID_HOUR = 48,
  GRID_HEADER = 40;
const ROW = GRID_ROW;
const EXTRA_COLUMNS = 4;
const NAME_WIDTH = 145, DESKTOP_NAME_WIDTH = 216;

// Only the live patient grid has controls. The archive keeps its read-only layout.
interface GridControls {
  patient: Pick<Patient, "name" | "cage" | "species" | "weight">;
  categories: string[][];
  onCategoryChange: (value: string) => void;
}

function emptySlot(index: IndexedChain, revisions: Revision[], at: number) {
  if (revisions.length > 1 || index.intervals.some(({ revision, start, end }) =>
    start !== null && start < at + HOUR && (end === null || at < end) &&
    classifySchedule(revision) === "UNCONFIRMED"
  )) return { sign: "?", label: "Уточнить расписание" };
  if (!revisions.length) return { sign: "—", label: "Нет задачи" };
  return classifySchedule(revisions[0]) === "MANUAL_AS_NEEDED"
    ? { sign: "", label: "По необходимости, ручной режим" }
    : { sign: "○", label: "Без отметки" };
}

function GridFilters({
  ticks, zone, now, category, controls, onJump, firstColumn, visibleColumns,
}: {
  ticks: number[];
  zone: string;
  now: number;
  category: string;
  controls: GridControls;
  onJump: (column: number) => void;
  firstColumn: number;
  visibleColumns: number;
}) {
  const labels = useMemo(() => ticks.map(at => ({
    date: formatDate(at, zone).slice(0, 6),
    time: formatTime(at, zone),
  })), [ticks, zone]);
  const [chosen, setChosen] = useState<number>();
  const current = ticks.findIndex((at) => now >= at && now < at + HOUR);
  const focus = chosen ?? current;
  const selected = focus >= firstColumn && focus < firstColumn + visibleColumns
    ? focus : firstColumn;
  const stamp = labels[selected] ?? labels[0];
  const categoryLabel = category === "ALL" ? "Все" :
    controls.categories.find(([value]) => value === category)?.[1] ?? category;
  return (
    <div className={category === "ALL" ? "grid-filters" : "grid-filters filtered"}>
      <label className="grid-hour-filter">
        <span className="grid-stamp" aria-hidden="true">
          <small>{stamp.date}</small><b>{stamp.time}</b>
        </span>
        <select
          aria-label="Перейти к часу"
          value={selected}
          onChange={(event) => {
            const column = Number(event.target.value);
            setChosen(column);
            onJump(column);
          }}
        >
          {labels.map(({ date, time }, i) => <option key={ticks[i]} value={i}>{date} · {time}</option>)}
        </select>
      </label>
      <label className="grid-category-filter" title={categoryLabel}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M3 6h18M6 12h12M9 18h6" />
        </svg>
        <span aria-hidden="true">{categoryLabel}</span>
        <select
          aria-label="Категория назначений в сетке"
          value={category}
          onChange={(event) => controls.onCategoryChange(event.target.value)}
        >
          {controls.categories.map(([value, title]) =>
            <option key={value} value={value}>{value === "ALL" ? "Все" : title}</option>
          )}
        </select>
      </label>
      {category !== "ALL" && (
        <button type="button" aria-label="Сбросить категорию" onClick={() => controls.onCategoryChange("ALL")}>×</button>
      )}
    </div>
  );
}

const GridRow = memo(function GridRow({
  index,
  showPlan,
  ticks,
  end,
  zone,
  now,
  onSelect,
  position,
  height,
  rowNumber,
  fromColumn,
  toColumn,
}: {
  index: IndexedChain;
  showPlan: boolean;
  ticks: number[];
  end: number;
  zone: string;
  now: number;
  onSelect: (s: Selection) => void;
  position: number;
  height: number;
  rowNumber: number;
  fromColumn: number;
  toColumn: number;
}) {
  const buckets = useMemo(() => {
    const map = new Map<number, Entry[]>();
    if (!ticks.length) return map;
    entriesInRange(index, ticks[0], end).forEach((e) => {
      const bucket = Math.floor((e.result.at! - ticks[0]) / HOUR);
      map.set(bucket, [...(map.get(bucket) || []), e]);
    });
    return map;
  }, [index, ticks, end]);
  const last = lastKnownRevision(index.chain);
  const summary = useMemo(() => {
    const relevant = [
      ...new Set(
        ticks.flatMap((at, i) =>
          cellRevisions(index, at, zone, buckets.get(i) ?? []),
        ),
      ),
    ];
    const revisions = relevant.length
      ? relevant
      : last
        ? [last]
        : index.chain.elements.slice(-1);
    const byId = new Map(
      revisions.map((r) => [r.id, clinicalParameters(index.chain, r)]),
    );
    const distinct = [...new Set(byId.values())];
    return {
      byId,
      shared: distinct.length === 1 ? distinct[0] : "",
      varied: distinct.length > 1,
    };
  }, [index, ticks, zone, buckets, last]);
  return (
    <div
      className="grid-row"
      role="row"
      aria-rowindex={rowNumber + 2}
      style={{ top: position, height }}
    >
      <button
        role="rowheader"
        className="name-cell"
        title={[
          index.chain.name,
          summary.shared,
          index.unplaced.length ? `${index.unplaced.length} вне сетки` : "",
        ]
          .filter(Boolean)
          .join(" · ")}
        onClick={() => onSelect({ index })}
        style={
          { "--revision-color": safeColor(last?.color || "") } as CSSProperties
        }
      >
        <span className="chain-name">{index.chain.name}</span>
        {(summary.shared || summary.varied) && (
          <span className="grid-clinical">
            {summary.varied
              ? "Дозировка менялась · см. ячейки"
              : summary.shared}
          </span>
        )}
        {index.unplaced.length > 0 && (
          <span className="micro">{index.unplaced.length} вне сетки</span>
        )}
      </button>
      {ticks.slice(fromColumn, toColumn).map((at, offset) => {
        const i = fromColumn + offset;
        const entries = buckets.get(i) || [],
          executed = entries.every((e) => e.result.status === "EXECUTED"),
          missed = entries.some((e) => e.result.status === "NOT_EXECUTED");
        const revisions = cellRevisions(index, at, zone, entries);
        const paint = cellPaint(revisions, entries);
        const slot = showPlan && !entries.length ? emptySlot(index, revisions, at) : null;
        // A manual slot without an explicit paint must stay unpainted.
        const hasColor = showPlan && (
          entries.some(({ result }) => result.color.trim()) ||
          revisions.some((r) => r.color.trim() && classifySchedule(r) !== "MANUAL_AS_NEEDED")
        );
        const parameters = [
          ...new Set(
            revisions
              .map(
                (r) =>
                  summary.byId.get(r.id) ?? clinicalParameters(index.chain, r),
              )
              .filter(Boolean),
          ),
        ].join(" / ");
        const description = entries.length
          ? entries.map(({ result }) => {
              const status = STATUS[result.status] || result.status || "Статус неизвестен";
              if (!showPlan) return status;
              const time = result.at !== null && result.at !== at ? formatTime(result.at, zone) + " " : "";
              return time + (STATUS[result.status] ? status : "Уточнить: " + status);
            }).join(", ")
          : slot?.label ?? "Нет достоверного результата";
        return (
          <button
            key={at}
            role="cell"
            className={`hour-cell ${now >= at && now < Math.min(at + HOUR, end) ? "current" : ""} ${entries.length ? (missed ? "missed" : executed ? "done" : "unknown") : ""}`}
            style={
              {
                gridColumn: i + 2,
                "--cell-fill": paint ?? EMPTY_CELL_FILL,
              } as CSSProperties
            }
            data-unpainted={paint === undefined || undefined}
            onClick={() => onSelect({ index, at, entries })}
            title={parameters || index.chain.name}
            aria-label={`${index.chain.name}${parameters ? ` · ${parameters}` : ""}, ${formatTime(at, zone)}: ${description}`}
          >
            <span className="cell-status" aria-hidden="true" data-sign={slot?.sign}>
              {entries.length
                ? entries.length > 1
                  ? entries.length
                  : missed
                    ? "×"
                    : executed
                      ? "✓"
                      : "?"
                : slot?.sign ?? "—"}
            </span>
            {hasColor && <span className="grid-color-strip" aria-hidden="true" />}
            {summary.varied && parameters && (
              <span className="grid-cell-clinical">{parameters}</span>
            )}
            {entries.length > 1 && <small>рез.</small>}
          </button>
        );
      })}
    </div>
  );
});
export function Grid({
  indexes,
  controls,
  desktopFill = false,
  readOnly = false,
  start,
  end,
  zone,
  now,
  onSelect,
  onCreate,
  category,
}: {
  indexes: IndexedChain[];
  onCreate?: (type: import("./model").Category) => void;
  category?: string;
  controls?: GridControls;
  desktopFill?: boolean;
  readOnly?: boolean;
  start: number;
  end: number;
  zone: string;
  now: number;
  onSelect: (s: Selection) => void;
}) {
  const ticks = useMemo(() => hours(start, end), [start, end]);
  const [viewport, setViewport] = useState({
    row: 0,
    count: 12,
    column: 0,
    columns: 10,
    nameWidth: desktopFill ? DESKTOP_NAME_WIDTH : NAME_WIDTH,
  });
  const container = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const initialHour = useRef(now);
  const patient = controls?.patient;
  const headerHeight = controls ? 32 : GRID_HEADER;
  useEffect(() => {
    if (category === undefined) return;
    if (container.current) container.current.scrollTop = 0;
    setViewport((v) => v.row === 0 ? v : { ...v, row: 0 });
  }, [category]);
  useEffect(() => {
    const el = container.current;
    if (!el || !ticks.length) return;
    const column = Math.max(0, Math.min(ticks.length - 1, Math.floor((initialHour.current - ticks[0]) / HOUR)));
    el.scrollLeft = Math.max(0, (column - 1) * GRID_HOUR);
    setViewport((v) => ({ ...v, column: Math.floor(el.scrollLeft / GRID_HOUR) }));
  }, []);
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    let x = 0, y = 0, originX = 0, originY = 0, direction = "";
    const startTouch = (e: TouchEvent) => {
      if (e.touches.length !== 1) { direction = "cancel"; return; }
      x = e.touches[0].clientX; y = e.touches[0].clientY;
      originX = el.scrollLeft; originY = el.scrollTop; direction = "";
    };
    const moveTouch = (e: TouchEvent) => {
      if (e.touches.length !== 1 || direction === "cancel") return;
      const dx = e.touches[0].clientX - x, dy = e.touches[0].clientY - y;
      if (!direction && Math.max(Math.abs(dx), Math.abs(dy)) > 8)
        direction = Math.abs(dx) > Math.abs(dy) * 1.2 ? "horizontal" : "vertical";
      if (direction && e.cancelable) {
        e.preventDefault();
        if (direction === "horizontal") { el.scrollTop = originY; el.scrollLeft = originX - dx * 0.7; }
        else { el.scrollLeft = originX; el.scrollTop = originY - dy; }
      }
    };
    const endTouch = () => { direction = "cancel"; };
    el.addEventListener("touchend", endTouch);
    el.addEventListener("touchcancel", endTouch);
    el.addEventListener("touchstart", startTouch, { passive: true });
    el.addEventListener("touchmove", moveTouch, { passive: false });
    return () => { el.removeEventListener("touchstart", startTouch); el.removeEventListener("touchmove", moveTouch); el.removeEventListener("touchend", endTouch); el.removeEventListener("touchcancel", endTouch); };
  }, []);
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const resize = () =>
      setViewport((v) => ({
        ...v,
        count: Math.ceil(el.clientHeight / ROW) || 12,
        columns: Math.max(
          3,
          Math.ceil(((el.clientWidth || 375) - v.nameWidth) / GRID_HOUR) + EXTRA_COLUMNS,
        ),
      }));
    resize();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    observer?.observe(el);
    window.addEventListener("resize", resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", resize);
    };
  }, []);
  const grouped = useMemo(() => {
    const groups = [
      ["MONITORING", "Мониторинг"],
      ["ACTIVITY", "Оценка состояния"],
      ["SOLUTION", "Растворы"],
      ["MEDICATION", "Медикаменты"],
      ["PROCEDURE", "Процедуры"],
      ["NURSING", "Уход"],
    ] as const;
    const known = new Set<string>(groups.map(([type]) => type));
    const rows: ({ kind: "heading"; label: string; type?: import("./model").Category; top: number } | { kind: "item"; index: IndexedChain; top: number; height: number })[] = [];
    let top = 0;
    const add = (label: string, items: IndexedChain[], type?: import("./model").Category) => {
      if (!items.length && !(onCreate && type && (!category || category === "ALL" || category === type))) return;
      rows.push({ kind: "heading", label, type, top }); top += onCreate && type ? 44 : 28;
      for (const index of items) { const height = Math.max(ROW, Math.ceil(index.chain.name.length / 14) * 17 + (["MEDICATION", "SOLUTION"].includes(index.chain.type) ? 36 : 0) + 24);
        rows.push({ kind: "item", index, top, height }); top += height; }
    };
    groups.forEach(([type, label]) => add(label, indexes.filter((index) => index.chain.type === type), type));
    add("Без категории", indexes.filter((index) => !known.has(index.chain.type)));
    return { rows, height: top };
  }, [indexes, onCreate, category]);
  const visibleRow = grouped.rows.findIndex((_r, i) => (grouped.rows[i + 1]?.top ?? grouped.height) > viewport.row);
  const first = Math.max(0, (visibleRow < 0 ? grouped.rows.length - 1 : visibleRow) - 3);
  const last = Math.min(grouped.rows.length, first + viewport.count + 12);
  const width = viewport.nameWidth + ticks.length * GRID_HOUR;
  const fromColumn = Math.max(0, viewport.column - 2),
    toColumn = Math.min(ticks.length, viewport.column + viewport.columns);
  return (
    <div className={`grid-frame${controls ? " live-grid" : ""}${expanded ? " grid-frame-expanded" : ""}${desktopFill ? " desktop-grid-fill" : ""}`}>
      {expanded && readOnly && <ReadOnlyBanner />}
      <div className="grid-toolbar">
        {!desktopFill && <span className="test3-grid-context">
          {patient ? (
            <>
              <strong>{[patient.name, patient.cage].filter(Boolean).join(" · ")}</strong>
              {[patient.species, patient.weight && patient.weight.replace(/^(\d+)\.(\d+)$/, "$1,$2") + " кг"].filter(Boolean).join(" · ")}
            </>
          ) : formatDate(start, zone) + " · " + zone}
        </span>}
        {controls && ticks.length > 0 && (
          <GridFilters
            ticks={ticks}
            now={now}
            zone={zone}
            controls={controls}
            category={category ?? "ALL"}
            firstColumn={viewport.column}
            visibleColumns={Math.max(1, viewport.columns - EXTRA_COLUMNS)}
            onJump={(column) => {
              if (container.current) container.current.scrollLeft = column * GRID_HOUR;
            }}
          />
        )}
        {!desktopFill && <button
          type="button"
          className="grid-expand"
          aria-label={expanded ? "Свернуть сетку" : "Расширить сетку"}
          onClick={() => setExpanded((v) => !v)}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {expanded ? (
              <path d="M4 9h5V4M20 15h-5v5M9 9 3 3M15 15l6 6"/>
            ) : controls ? (
              <path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/>
            ) : (
              <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>
            )}
          </svg>
        </button>}
      </div>
    <div
      ref={container}
      className="grid-scroll"
      tabIndex={0}
      aria-label="Сетка результатов: прокрутка по часам и назначениям"
      onScroll={(e) => {
        const el = e.currentTarget;
        const row = Math.max(0, Math.floor(el.scrollTop - headerHeight)),
          count = Math.ceil(el.clientHeight / ROW) || 12,
          column = Math.max(0, Math.floor(el.scrollLeft / GRID_HOUR)),
          columns = Math.max(
            3,
            Math.ceil(
              ((el.clientWidth || 375) - viewport.nameWidth) / GRID_HOUR,
            ) + EXTRA_COLUMNS,
          );
        setViewport((v) =>
          v.row === row &&
          v.count === count &&
          v.column === column &&
          v.columns === columns
            ? v
            : { ...v, row, count, column, columns },
        );
      }}
    >
      <div
        role="table"
        aria-label="Результаты выполнения назначений"
        aria-rowcount={grouped.rows.length + 1}
        aria-colcount={ticks.length + 1}
        style={
          {
            width,
            // The desktop viewport stretches short/standard intervals to fill
            // the canvas. On overflow tracks keep their exact fixed minimum,
            // so the existing scroll offsets and column window remain valid.
            "--columns": `${viewport.nameWidth}px repeat(${ticks.length},${desktopFill ? `minmax(${GRID_HOUR}px, 1fr)` : `${GRID_HOUR}px`})`,
          } as CSSProperties
        }
      >
        <div role="row" className="grid-head" style={{ height: headerHeight }}>
          <div role="columnheader" className="name-head">
            Назначение
            {controls && <small title={zone}>{zone === "Europe/Moscow" ? "МСК" : zone}</small>}
          </div>
          {ticks.slice(fromColumn, toColumn).map((at, offset) => {
            const time = formatTime(at, zone);
            const date = formatDate(at, zone);
            const stamp = controls && date + " · " + time;
            return (
              <div
                role="columnheader"
                style={{ gridColumn: fromColumn + offset + 2 }}
                key={at}
                title={stamp}
                aria-label={stamp}
                className={
                  now >= at && now < Math.min(at + HOUR, end) ? "current" : ""
                }
              >
                <b>{controls ? time.replace(/:00$/, "") : time}</b>
                <small>{date.slice(0, 6)}</small>
              </div>
            );
          })}
        </div>
        <div className="grid-body" style={{ height: grouped.height }}>
          {grouped.rows.slice(first, last).map((row, i) => row.kind === "heading" ? (
            <div key={`group:${row.label}`} role="row" aria-rowindex={first + i + 2} className="grid-category" style={{ top: row.top, height: row.type && onCreate ? 44 : 28 }}><div style={{ position: "sticky", left: 0, width: row.type && onCreate ? Math.max(viewport.nameWidth, 190) : viewport.nameWidth, height: "100%", display: "flex", alignItems: "center", justifyContent: "space-between", background: "inherit", boxSizing: "border-box" }}><span role="rowheader" style={{ position: "static", height: "auto", minWidth: 0, whiteSpace: "normal" }}>{row.label}</span>{row.type && onCreate && <button className="grid-add" type="button" style={{ flex: "0 0 44px", marginLeft: 0, fontSize: 24, color: "var(--warm-accent, currentColor)" }} aria-label={`Добавить: ${row.label}`} onClick={() => onCreate(row.type!)}>+</button>}</div></div>
          ) : (
            <GridRow showPlan={!!controls} key={row.index.chain.id} index={row.index} position={row.top} height={row.height} rowNumber={first + i} ticks={ticks} end={end} zone={zone} now={now} onSelect={onSelect} fromColumn={fromColumn} toColumn={toColumn} />
          ))}
        </div>
      </div>
    </div>
    </div>
  );
}
