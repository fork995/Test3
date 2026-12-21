// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopWorkspace } from "../src/DesktopWorkspace";
import { normalizePatients, type Patient } from "../src/model";

const patient = normalizePatients([{
  id: "synthetic-patient-id", name: "Учебный пациент", gender: "MALE", species: "Кошка",
  weightKg: 4.2, age: { years: 4, months: 2, days: 0 }, severity: "MODERATE",
  card: { id: "synthetic-card-id", status: "ACTIVE", hospital: "ROUND_THE_CLOCK" },
}])[0];
const branch = { id: "branch", name: "Учебный филиал", workShiftStart: "08:00", departments: [
  { id: "surg", name: "хирургическое" }, { id: "icu", name: "ОРИТ" },
] };
const select = vi.fn();
const show = vi.fn();
const props: ComponentProps<typeof DesktopWorkspace> = {
  tab: "patients", branches: [branch], branch, departmentId: "surg", selectors: null,
  connectionLabel: "Демо без API", onTab: vi.fn(), onLogout: vi.fn(),
  patients: [patient], visible: [patient], selected: patient, demo: true, loading: false,
  error: "", showUnknown: false, unknownCount: 0, onShowUnknown: show, onSelect: select,
  onRefresh: vi.fn(), refreshing: false, canAdd: false, onClearSelection: vi.fn(),
  patientContent: { overview: "Учебный диагноз", prescriptions: "Назначения из приложения", measurements: "Температура: 38,5", history: "История пациента", photos: "Фото пациента" },
};
let el: HTMLElement;
let root: ReturnType<typeof createRoot>;
const render = (extra: Partial<typeof props> = {}) => act(async () => root.render(<DesktopWorkspace {...props} {...extra} />));

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("desktop ward and selected patient", () => {
  it("uses an icon-only collapsed sidebar and can reopen it after navigating", async () => {
    await render();
    const sidebar = el.querySelector(".desktop-sidebar")!;
    const expand = sidebar.querySelector<HTMLButtonElement>(".desktop-collapse")!;
    expand.focus();
    expect(expand.getAttribute("aria-expanded")).toBe("true");
    expect(sidebar.querySelector(".desktop-brand-copy")?.textContent).toContain("CleverVet");
    await act(async () => expand.click());
    expect(sidebar.classList.contains("is-collapsed")).toBe(true);
    expect(sidebar.querySelector(".desktop-brand-copy")).toBeNull();
    expect(sidebar.querySelector(".desktop-brand-mark")?.textContent).toBe("CV");
    expect(sidebar.querySelector(".desktop-session-card")).toBeNull();
    expect(expand.getAttribute("aria-label")).toBe("Развернуть меню");
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(expand);
    const archive = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Архив"]')!;
    await act(async () => archive.click());
    expect(props.onTab).toHaveBeenCalledWith("archive");
    await render({ tab: "archive" });
    expect(archive.getAttribute("aria-current")).toBe("page");
    expect(sidebar.classList.contains("is-collapsed")).toBe(true);
    await act(async () => expand.click());
    expect(sidebar.classList.contains("is-collapsed")).toBe(false);
    expect(sidebar.querySelector(".desktop-brand-copy")?.textContent).toContain("CleverVet");
    expect(expand.getAttribute("aria-expanded")).toBe("true");
  });

  it("uses the selected department once in the list and avoids internal IDs and hospital enums in its rows", async () => {
    await render();
    expect(el.querySelector("h1")?.textContent).toBe("Хирургическое отделение");
    expect(el.querySelectorAll("th")).toHaveLength(2);
    const row = el.querySelector("tbody tr")!;
    expect(row.textContent).toContain("Учебный пациент");
    expect(row.textContent).toContain("Кошка · Самец · 4.2 кг");
    expect(row.textContent).toContain("Активна");
    expect(row.textContent).toContain("Средней тяжести");
    for (const hidden of [patient.id, patient.cardId, "ROUND_THE_CLOCK", "MODERATE", "хирургическое"]) {
      expect(row.textContent).not.toContain(hidden);
    }
    await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(select).toHaveBeenCalledWith(patient);
    await render({ departmentId: "icu" });
    expect(el.querySelector("h1")?.textContent).toBe("ОРИТ");
    await render({ departmentId: "" });
    expect(el.querySelector("h1")?.textContent).toBe("Отделение не выбрано");
  });

  it("keeps the card number out of the header and copies precisely the selected card on demand", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText: write } }));
    await render();
    const header = el.querySelector(".desktop-card-header")!;
    expect(header.textContent).toContain("Возраст: 4 г. 2 мес.");
    expect(header.textContent).not.toContain(patient.cardId);
    expect(el.querySelector(".desktop-session-card")?.textContent).toContain("Демо без API");
    const number = el.querySelector<HTMLDetailsElement>(".desktop-card-number")!;
    expect(number.open).toBe(false);
    await act(async () => number.querySelector("summary")!.click());
    expect(number.open).toBe(true);
    await act(async () => number.querySelector("button")!.click());
    expect(write).toHaveBeenCalledExactlyOnceWith(patient.cardId);
    expect(number.querySelector('[role="status"]')?.textContent).toBe("Номер скопирован");
  });

  it("opens existing patient sections and resets to overview on a patient switch", async () => {
    await render();
    const tabs = [...el.querySelectorAll<HTMLButtonElement>(".desktop-card-tabs button")];
    expect(tabs.map(b => b.textContent)).toEqual(["Общее", "Назначения", "Измерения", "Фотографии", "История"]);
    for (const [index, expected] of [[1, "Назначения из приложения"], [2, "Температура: 38,5"], [3, "Фото пациента"], [4, "История пациента"]] as const) {
      await act(async () => tabs[index].click());
      expect(el.querySelector(".desktop-card-content")?.textContent).toContain(expected);
    }
    const next = { ...patient, id: "second-patient", cardId: "second-card", age: undefined };
    await render({ selected: next });
    expect(el.querySelector('.desktop-card-tabs [aria-current="page"]')?.textContent).toBe("Общее");
    expect(el.querySelector(".desktop-card-header")?.textContent).toContain("Возраст не указан");
    expect(el.querySelector(".desktop-card-number code")?.textContent).toBe(next.cardId);
  });

  it("does not confuse unknown status with an active card, or render enum names as patient facts", async () => {
    const unknown: Patient = { ...patient, cardStatus: "NEW_FUTURE_STATE", severity: "UNRECOGNIZED_SEVERITY", gender: "UNKNOWN", species: "unknown species", weight: "" };
    await render({ patients: [unknown], visible: [unknown], selected: unknown, unknownCount: 1 });
    const check = el.querySelector<HTMLInputElement>('.desktop-unknown-toggle input')!;
    await act(async () => check.click());
    expect(show).toHaveBeenCalledWith(true);
    const row = el.querySelector("tbody tr")!;
    expect(row.textContent).toContain("Не подтверждён");
    expect(row.textContent).not.toMatch(/FUTURE|UNRECOGNIZED|UNKNOWN|кг/);
    expect(el.querySelector(".desktop-card-header")?.textContent).toContain("Статус карты не подтверждён");
  });
});

describe("confirmed patient age (display only)", () => {
  const age = { years: 0, months: 0, days: 0 };
  const make = (extra: Record<string, unknown>) => normalizePatients([{ id: "one", ...extra }])[0].age;
  it("accepts direct data or a matching nested patient and preserves explicit newborn zeroes", () => {
    expect(make({ age })).toEqual(age);
    expect(make({ patient: { id: "one", age } })).toEqual(age);
    expect(make({ patient: { id: "different", age } })).toBeUndefined();
  });
  it("never synthesizes age from absence, partial data, invalid integers or treatment timestamps", () => {
    for (const input of [{}, { age: { years: 3 } }, { age: { ...age, days: -2 } }, { age: { ...age, months: "4" } }, { age: { ...age, days: 1.5 } }, { age: { ...age, months: 13 } }]) {
      expect(make(input)).toBeUndefined();
    }
  });
});
