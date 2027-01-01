import { useEffect, useRef, type ReactNode } from "react";
import type { Period } from "./period";
import { formatTime } from "./time";

const icons = {
  patients: <><ellipse cx="4" cy="8" rx="2" ry="3" transform="rotate(-20 4 8)" /><ellipse cx="9.5" cy="5" rx="2" ry="3" /><ellipse cx="15" cy="5" rx="2" ry="3" /><ellipse cx="20" cy="9" rx="2" ry="3" transform="rotate(20 20 9)" /><path d="M5 18q3-7 7-7t7 7q.5 4-4 2t-6 0q-4 2-4-2Z" /></>,
  general: <><path d="M9 5h12M9 12h12M9 19h12"/><circle cx="4" cy="5" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="19" r="1"/></>,
  archive: <path d="M3 4h18v5H3zM5 9v11h14V9M10 13h4"/>,
  settings: <path d="M3 6h4m4 0h10M3 12h11m4 0h3M3 18h4m4 0h10M7 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0M14 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0M7 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0"/>,
  feed: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M8 9h8m-8 5h5"/></>,
  grid: <path d="M3 3h18v18H3zM9 3v18M15 3v18M3 9h18M3 15h18"/>,
  history: <path d="M3 5v5h5M3 10a9 9 0 1 1 2 8M12 7v5l3 2"/>,
  add: <path d="M4 12h16M12 4v16"/>,
  filter: <path d="M3 6h18M6 12h12M9 18h6"/>,
  calendar: <path d="M4 5h16v16H4zM8 3v4m8-4v4M4 10h16M9 15h4"/>,
  down: <path d="m6 9 6 6 6-6"/>,
};
export function WardIcon({ name, size = 21 }: { name: keyof typeof icons; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" aria-hidden="true">{icons[name]}</svg>;
}

export type Tab = "patients" | "general" | "archive" | "settings";
type CardView = "feed" | "grid" | "history";
const tabs = [["patients", "Пациенты"], ["general", "Общая лента"], ["archive", "Архив"], ["settings", "Настройки"]] as const;
const cardTabs = [["general", "Отделение"], ["feed", "Лента"], ["grid", "Сетка"], ["history", "История"]] as const;

export function WardNavigation({ tab, onTab, warnings, cardView, onView, canAdd, onAdd }: {
  tab: Tab; onTab: (tab: Tab) => void; warnings: number;
  cardView: CardView | null; onView: (mode: CardView) => void;
  canAdd: boolean; onAdd: () => void;
}) {
  const active = cardView ?? tab;
  return <nav className={`bottom-nav ward-nav${cardView ? " view-switch" : ""}`}
    aria-label={cardView ? "Вид назначений" : "Основная навигация"}>
    {(cardView ? cardTabs : tabs).map(([value, label]) => (
      <button key={value} type="button" className={value === active ? "active" : ""}
        aria-current={value === active ? "page" : undefined}
        aria-label={cardView && value === "general" ? "Отделение · Общая лента" : undefined}
        onClick={() => value === "feed" || value === "grid" || value === "history" ? onView(value) : onTab(value)}>
        <WardIcon name={value}/>{label}
        {value === "settings" && warnings > 0 && <small className="nav-warning" aria-label={`Предупреждений: ${warnings}`}>!</small>}
      </button>
    ))}
    {cardView && <button className="ward-create" title="Добавить назначение" type="button" disabled={!canAdd} onClick={onAdd}>
      <WardIcon name="add" size={24}/><span className="ward-sr">+ Назначение</span>
    </button>}
  </nav>;
}

export function WardMenu({ className, label, title, children }: {
  className: string; label: string; title: ReactNode; children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const menu = ref.current!;
    function fitPanel() {
      if (!menu.open) return;
      const panel = menu.querySelector<HTMLElement>(".ward-dropdown")!;
      const { top, bottom } = menu.getBoundingClientRect();
      const nav = document.querySelector(".ward-nav");
      const limit = nav?.getBoundingClientRect().top || window.innerHeight;
      const above = top - 12, below = limit - bottom - 12;
      panel.classList.toggle("opens-up", above > below);
      panel.style.maxHeight = `${Math.max(0, above, below)}px`;
    }
    function outside(e: Event) {
      if (e.target instanceof Node && !menu.contains(e.target)) menu.open = false;
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape" && menu.open) {
        if (import.meta.env.LOCAL_BUILD && menu.closest("dialog")) e.preventDefault();
        menu.open = false;
        menu.querySelector("summary")?.focus();
      }
    }
    menu.addEventListener("toggle", fitPanel);
    window.addEventListener("resize", fitPanel);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      menu.removeEventListener("toggle", fitPanel);
      window.removeEventListener("resize", fitPanel);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  return <details className={`ward-menu ${className}`} ref={ref}>
    <summary aria-label={label}>{title}</summary>
    <div className="ward-dropdown" onClick={e => {
      if (e.target instanceof Element && e.target.closest("button") && !e.target.closest(".shift-options"))
        ref.current!.open = false;
    }}>{children}</div>
  </details>;
}

export function shortDate(at: number, zone: string) {
  return new Intl.DateTimeFormat("ru", { timeZone: zone, day: "2-digit", month: "short" }).format(at).replace(/\.$/, "");
}
function dateRange(period: Period, zone: string) {
  const from = shortDate(period.start, zone), to = shortDate(period.end, zone);
  if (from === to) return from;
  return (from.slice(2) === to.slice(2) ? from.slice(0, 2) : from) + "–" + to;
}
export function WardShift({ period, zone, now, children }: {
  period: Period | null; zone: string; now: number; children: ReactNode;
}) {
  return <div className="ward-shift">
    <WardMenu className="ward-days" label="Выбрать смену" title={<>
      <WardIcon name="calendar" size={18}/>
      {period ? <span>{dateRange(period, zone)} · {formatTime(period.start, zone)}–{formatTime(period.end, zone)}</span> : "Указать смену"}
      <WardIcon name="down" size={15}/>
    </>}>{children}</WardMenu>
    <span>{zone === "Europe/Moscow" ? "МСК" : zone} · {formatTime(now, zone)}</span>
  </div>;
}
