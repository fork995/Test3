// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { Workspace } from "../src/Workspace";
import { createMock, type Source } from "../src/source";
import { saveDepartmentPreference } from "../src/preferences";

let root: Root, box: HTMLDivElement;
let width: number;
const shown: HTMLDialogElement[] = [];

beforeEach(() => {
  width = 1440;
  shown.length = 0;
  localStorage.clear();
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-18T08:42:00Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected fetch with synthetic records"))));
  vi.stubGlobal("matchMedia", vi.fn((media: string) => ({
    media,
    matches: width >= Number(media.match(/min-width:\s*(\d+)px/)?.[1] ?? Infinity),
    addEventListener() {}, removeEventListener() {},
  })));
  HTMLDialogElement.prototype.showModal = function () { shown.push(this); this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  try { expect(fetch).not.toHaveBeenCalled(); }
  finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
function query<T extends HTMLElement = HTMLElement>(q: string, scope: ParentNode = box): T {
  const node = scope.querySelector<T>(q);
  if (!node) throw Error(`Missing ${q}`);
  return node;
}
function button(name: string, scope: ParentNode = box) {
  const found = [...scope.querySelectorAll("button")].find(b => b.textContent?.trim().endsWith(name));
  if (!found) throw Error(`Missing button ${name}`);
  return found;
}
async function click(el: HTMLElement) {
  await act(async () => { el.focus(); el.click(); });
}
async function editSelect(node: HTMLSelectElement, value: string) {
  await act(async () => { node.value = value; node.dispatchEvent(new Event("change", { bubbles: true })); });
}
async function dialogCancel(dialog: HTMLDialogElement) {
  // In Chromium/WebKit, Escape delivers cancel only to the topmost modal.
  await act(async () => { dialog.dispatchEvent(new Event("cancel", { bubbles: false, cancelable: true })); });
}
async function startDemo() {
  await act(async () => root.render(<App />));
  await click(button("Открыть демо"));
}
async function openDesktopCard() {
  await click(button("Пациенты", query(".desktop-nav")));
  await click(query(".desktop-patients-table tbody tr"));
  await click(button("Назначения", query(".desktop-card-tabs")));
}
function grid() { return query<HTMLDialogElement>("dialog.desktop-grid-dialog[open]"); }
function frame() { return query(".desktop-grid-fill", grid()); }
function category() { return query<HTMLSelectElement>('[aria-label="Категория назначений в сетке"]', grid()); }

it("opens the desktop grid directly, keeps shift and categories, and returns to the same patient's prescriptions", async () => {
  await startDemo();
  await openDesktopCard();
  const card = query(".desktop-card-header").textContent;
  const open = button("Сетка", query(".desktop-appointments"));
  expect(box.querySelector(".grid-scroll")).toBeNull();
  await click(open);
  expect(grid().textContent).toContain("Демо · Барс");
  expect(frame().querySelector('[role="table"]')?.getAttribute("style")).toContain("216px repeat(24,minmax(48px, 1fr))");
  expect(frame().querySelector(".grid-head .current")).not.toBeNull();
  expect(frame().querySelector('[aria-label="Перейти к часу"]')).not.toBeNull();
  expect(grid().querySelector('[aria-label="Предыдущая смена"]')).not.toBeNull();
  await editSelect(category(), "MONITORING");
  expect(category().value).toBe("MONITORING");
  await click(query(".desktop-grid-back", grid()));
  expect(box.querySelector("dialog.desktop-grid-dialog")).toBeNull();
  expect(query(".desktop-card-header").textContent).toBe(card);
  expect(document.activeElement).toBe(open);
  await click(open);
  expect(category().value).toBe("MONITORING");
  await dialogCancel(grid());
  expect(box.querySelector("dialog.desktop-grid-dialog")).toBeNull();
  expect(document.activeElement).toBe(open);
});

it("closes a grid result dialog without closing the grid beneath it", async () => {
  await startDemo();
  await openDesktopCard();
  await click(button("Сетка", query(".desktop-appointments")));
  const parent = grid();
  await click(query(".hour-cell", parent));
  const details = query<HTMLDialogElement>("dialog.appointment-details[open]");
  expect(shown.slice(-2)).toEqual([parent, details]);
  await dialogCancel(details);
  expect(box.querySelector("dialog.appointment-details[open]")).toBeNull();
  expect(grid()).toBe(parent);
  await dialogCancel(parent);
  expect(box.querySelector("dialog[open]")).toBeNull();
});

it("retains the read-only warning and does not add prescription controls without grants", async () => {
  const source: Source = { ...createMock(), demo: false };
  const branches = await source.branches();
  const branch = branches[0];
  saveDepartmentPreference({ branchId: branch.id, departmentId: branch.departments[0].id });
  await act(async () => root.render(<div className="app"><Workspace
    desktopAppearance={{ theme: "dark", saveFailed: false, selectTheme() {} }}
    source={source} branches={branches} initialTab="patients" onExpire={() => {}} onLogout={() => {}} />
  </div>));
  await click(query(".desktop-patients-table tbody tr"));
  await click(button("Назначения", query(".desktop-card-tabs")));
  await click(button("Сетка", query(".desktop-appointments")));
  expect(query(".test3-read-only", grid()).textContent).toBe("Только чтение");
  expect(grid().querySelector(".grid-add")).toBeNull();
});

it.each([390, 844, 932])("leaves the existing phone grid and optional expand button in place at %s px", async (size) => {
  width = size;
  await startDemo();
  await click(button("Пациенты", query(".bottom-nav")));
  await click(query(".patient-tile .patient-card"));
  await click(button("Сетка", query(".bottom-nav")));
  const legacyGrid = query(".mobile-workspace .live-grid");
  expect(box.querySelector(".desktop-grid-dialog")).toBeNull();
  expect(legacyGrid.querySelector('[role="table"]')?.getAttribute("style")).toContain("145px repeat(24,48px)");
  await click(query('[aria-label="Расширить сетку"]', legacyGrid));
  expect(legacyGrid.classList.contains("grid-frame-expanded")).toBe(true);
  await click(query('[aria-label="Свернуть сетку"]', legacyGrid));
  expect(legacyGrid.classList.contains("grid-frame-expanded")).toBe(false);
});
