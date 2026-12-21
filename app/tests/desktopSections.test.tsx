// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Workspace } from "../src/Workspace";
import { useDesktopAppearance } from "../src/desktopAppearance";
import type { Branch } from "../src/model";
import { noOrdersForPeriod } from "../src/desktopFeedState";
import { ApiError } from "../src/api";
import { createMock, markFetched, type Source } from "../src/source";
import { createMockArchive } from "../src/mockArchive";
import { normalizeChains } from "../src/model";

// Deliberately isolated: no accounts, transport, write services or patient records.
let box: HTMLDivElement, root: Root;
let source: Source;
let width = 1366;

beforeEach(() => {
  width = 1366;
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network request"))));
  vi.stubGlobal("matchMedia", vi.fn((q: string) => ({
    media: q, matches: width >= Number(q.match(/min-width:\s*(\d+)px/)?.[1] ?? Infinity),
    addEventListener() {}, removeEventListener() {},
  })));
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
  source = { ...createMock(), archive: createMockArchive() };
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
function DemoWorkspace({ initialTab, branches }: { initialTab: "patients" | "general"; branches: Branch[] }) {
  const desktopAppearance = useDesktopAppearance();
  return <div className="app"><Workspace desktopAppearance={desktopAppearance} initialTab={initialTab} source={source}
    branches={branches} onLogout={() => {}} onExpire={() => {}} /></div>;
}
async function mount(initialTab: "patients" | "general" = "patients") {
  const branches = await source.branches();
  await act(async () => root.render(<DemoWorkspace initialTab={initialTab} branches={branches} />));
}
function one<T extends Element = HTMLElement>(q: string, scope: ParentNode = box) {
  const node = scope.querySelector<T>(q);
  if (!node) throw Error(`Missing ${q}`);
  return node;
}
async function click(node: Element) {
  await act(async () => { node.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}
async function nav(label: string) {
  const target = Array.from(box.querySelectorAll(".desktop-nav button")).find(b => b.textContent?.includes(label));
  if (!target) throw Error(`Missing desktop tab ${label}`);
  await click(target);
}
async function search(term: string) {
  const input = one<HTMLInputElement>('.archive-search input[type="search"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, term);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { one("form.archive-search").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}

it("uses a single rendered desktop section and actually queries/opens the archive including off-page card and patient IDs", async () => {
  const page = vi.spyOn(source.archive!, "page");
  await mount();
  expect(box.querySelector(".mobile-workspace")).toBeNull();
  expect(page).not.toHaveBeenCalled();
  await nav("Архив");
  const main = one('main.desktop-secondary[data-section="archive"]');
  expect(box.querySelectorAll("main")).toHaveLength(1);
  expect(page.mock.calls[0][0]).toBe("demo-branch");
  expect(main.querySelectorAll(".archive-row")).toHaveLength(30);
  for (const id of ["archive-card-104", "archive-patient-104"]) {
    await search(id);
    expect(main.querySelectorAll(".archive-row")).toHaveLength(1);
    expect(one(".archive-row").textContent).toContain("ДЕМО · Архив 105");
  }
  await click(one(".archive-row"));
  expect(one(".archive-card").textContent).toContain("ДЕМО · Архив 105");
  expect(main.querySelector('[aria-label="Редактировать"]')).toBeNull();
});

it("keeps settings open on department change and refreshes the newly selected department", async () => {
  const patients = vi.spyOn(source, "patients");
  await mount();
  await nav("Настройки");
  const settings = one('main[data-section="settings"]');
  expect(settings.textContent).toContain("Демо · без подключения к API");
  expect(settings.textContent).toContain("Выйти и очистить данные");
  const dept = one<HTMLSelectElement>('select[aria-label="Отделение"]', settings);
  await act(async () => { dept.value = "demo-empty"; dept.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(one('main[data-section="settings"]').textContent).toContain("Настройки");
  await nav("Общая лента");
  expect(one('main[data-section="general"]').textContent).toContain("Активных назначений нет");
  await click(one('[aria-label="Обновить общую ленту"]'));
  expect(patients).toHaveBeenLastCalledWith("demo-branch", "demo-empty", expect.any(AbortSignal), true);
});

it("distinguishes schedule error, confirmed empty and an active prescription, without changing filters or issuing writes", async () => {
  const chains = vi.spyOn(source, "chains").mockRejectedValue(new ApiError("Forbidden", 403));
  await mount("general");
  expect(one("main").textContent).toContain("Рабочий список неполон");
  expect(one(".general-feed-heading .ward-sync").textContent).toContain("Данные неполны");
  expect(box.textContent).not.toContain("Активных назначений нет");
  chains.mockResolvedValue(markFetched([]));
  await click(one('[aria-label="Обновить общую ленту"]'));
  expect(one("main").textContent).toContain("Активных назначений нет");
  const now = Math.floor(Date.now() / 3600000) * 3600000;
  chains.mockResolvedValue(markFetched(normalizeChains([{ id: "test-order", type: "MEDICATION", name: "Учебное назначение",
    elements: [{ id: "test-revision", dates: { start: new Date(now).toISOString(), periodicity: 0 }, results: [] }] }])));
  await click(one('[aria-label="Обновить общую ленту"]'));
  expect(box.textContent).not.toContain("Активных назначений нет");
  await click(one(".compact-feed-patient-toggle"));
  expect(one(".work-board").textContent).toContain("Учебное назначение");
});

it("never declares data empty while a schedule request is still in flight", async () => {
  let finish!: (v: []) => void;
  const waiting = new Promise<[]>(resolve => { finish = resolve; });
  vi.spyOn(source, "chains").mockReturnValue(waiting);
  await mount("general");
  expect(one<HTMLButtonElement>('[aria-label="Обновить общую ленту"]').disabled).toBe(true);
  expect(box.textContent).not.toContain("Активных назначений нет");
  await act(async () => { finish([]); });
  expect(box.textContent).toContain("Активных назначений нет");
});

it("retains the archive error and real retry action instead of declaring the archive empty", async () => {
  vi.spyOn(source.archive!, "page").mockRejectedValueOnce(new ApiError("Forbidden", 403));
  await mount();
  await nav("Архив");
  expect(box.textContent).not.toContain("Архив пуст");
  expect(one('.archive-screen [role="alert"]').textContent).not.toBe("");
  await click(Array.from(box.querySelectorAll(".archive-search button")).find(b => b.textContent === "Обновить архив")!);
  expect(one(".archive-row").textContent).toContain("ДЕМО");
});

it.each([390, 844, 932])("leaves the existing phone workspace and navigation at %s px", async (size) => {
  width = size;
  await mount();
  expect(box.querySelector(".desktop-shell")).toBeNull();
  expect(one("main.mobile-workspace")).toBeDefined();
  expect(one(".bottom-nav")).toBeDefined();
});

it("declares explicit past/future prescriptions empty only for that shift, never hides ambiguous dates, manual orders or a recorded result", () => {
  const date = (d: number) => `2026-10-${d}T12:00:00Z`;
  const period = {start: Date.parse(date(18)), end: Date.parse(date(19)),
    source: "shift" as const, key: "demo", patients: 1, warnings: []};
  const empty = (data: Record<string, unknown>) => noOrdersForPeriod(normalizeChains([
    {id: "synthetic", type: "MONITORING", elements: [{ id: "v1", ...data }]}]), period, "UTC");
  expect(empty({dates: {start: date(15)}, endDate: date(17)})).toBe(true);
  expect(empty({dates: {start: date(20)}})).toBe(true);
  expect(empty({dates: {}})).toBe(true);
  expect(empty({dates: {start: "invalid"}})).toBe(false);
  expect(empty({dates: {start: date(17), periodicity: null}})).toBe(false);
  expect(empty({dates: {start: date(15)}, endDate: date(17), results: [{id: "r1", hour: date(18)}]})).toBe(false);
});
