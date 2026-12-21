// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { Workspace } from "../src/Workspace";
import { DESKTOP_THEME_KEY, useDesktopAppearance, type DesktopTheme } from "../src/desktopAppearance";
import { createMock, type Source } from "../src/source";
import type { Branch } from "../src/model";
import { saveDepartmentPreference } from "../src/preferences";

let root: Root, box: HTMLDivElement;
let width: number;
const mediaListeners = new Set<() => void>();

beforeEach(() => {
  width = 1366;
  mediaListeners.clear();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network request"))));
  vi.stubGlobal("matchMedia", vi.fn((media: string) => ({
    get matches() {
      const min = media.match(/min-width:\s*(\d+)px/)?.[1];
      return min ? width >= Number(min) : media === "(prefers-color-scheme: light)";
    },
    media,
    addEventListener: (type: string, callback: () => void) => {
      if (type === "change") mediaListeners.add(callback);
    },
    removeEventListener: (type: string, callback: () => void) => {
      if (type === "change") mediaListeners.delete(callback);
    },
  })));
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

function one<T extends Element = HTMLElement>(q: string, scope: ParentNode = box): T {
  const found = scope.querySelector<T>(q);
  if (!found) throw Error(`Missing ${q}`);
  return found;
}
function theme() { return one(".app").getAttribute("data-desktop-theme"); }
function button(name: string, scope: ParentNode = box): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll("button")).find(node =>
    node.innerText?.trim() === name || node.textContent?.trim().endsWith(name));
  if (!found) throw Error(`Missing button ${name}`);
  return found;
}
async function click(node: HTMLElement) { await act(async () => { node.click(); }); }
async function render() { await act(async () => root.render(<App />)); }
async function demo() { await click(button("Открыть демо")); }
async function settings() {
  await click(button("Настройки", one(theme() ? ".desktop-nav" : ".bottom-nav")));
}
async function select(node: HTMLSelectElement, next: string) {
  await act(async () => { node.value = next; node.dispatchEvent(new Event("change", { bubbles: true })); });
}
function themeSelect() { return one<HTMLSelectElement>(".desktop-theme-setting select"); }
async function chooseTheme(next: DesktopTheme) { await select(themeSelect(), next); }
async function resize(next: number) {
  await act(async () => { width = next; for (const listener of mediaListeners) listener(); });
}

it("uses dark on first desktop render and keeps the chosen palette across a department change, logout and a fresh mount", async () => {
  await render();
  expect(theme()).toBe("dark");
  expect(localStorage.getItem(DESKTOP_THEME_KEY)).toBeNull();
  await demo();
  await settings();
  expect(themeSelect().value).toBe("dark");
  await chooseTheme("light");
  expect(theme()).toBe("light");
  expect(localStorage.getItem(DESKTOP_THEME_KEY)).toBe("light");

  await select(one('main select[aria-label="Отделение"]'), "demo-empty");
  expect(themeSelect().value).toBe("light");
  expect(theme()).toBe("light");
  await click(button("Выйти и очистить данные", one("main")));
  expect(theme()).toBe("light");
  expect(localStorage.getItem(DESKTOP_THEME_KEY)).toBe("light");

  await act(async () => root.unmount());
  root = createRoot(box);
  await render();
  expect(theme()).toBe("light");
  await demo();
  await settings();
  expect(themeSelect().value).toBe("light");
  await chooseTheme("dark");
  expect(localStorage.getItem(DESKTOP_THEME_KEY)).toBe("dark");
  expect(theme()).toBe("dark");
});

it.each([390, 844, 932, 1023])("does not read or apply the saved desktop theme or show the selector at %s px", async (size) => {
  width = size;
  localStorage.setItem(DESKTOP_THEME_KEY, "light");
  const read = vi.spyOn(Storage.prototype, "getItem");
  await render();
  await demo();
  await settings();
  expect(theme()).toBeNull();
  expect(one("main.mobile-workspace").textContent).toContain("Настройки");
  expect(box.querySelector(".desktop-theme-setting")).toBeNull();
  expect(read).not.toHaveBeenCalledWith(DESKTOP_THEME_KEY);
});

it("applies the stored theme when crossing the desktop breakpoint and removes it again when returning to mobile", async () => {
  width = 932;
  localStorage.setItem(DESKTOP_THEME_KEY, "light");
  await render();
  await demo();
  await settings();
  expect(theme()).toBeNull();
  await resize(1024);
  expect(theme()).toBe("light");
  expect(themeSelect().value).toBe("light");
  await chooseTheme("dark");
  await resize(932);
  expect(theme()).toBeNull();
  expect(box.querySelector(".desktop-theme-setting")).toBeNull();
  await resize(1440);
  expect(theme()).toBe("dark");
  expect(themeSelect().value).toBe("dark");
});

it("still switches for the current tab when storage is denied, and labels the unsaved state", async () => {
  const getItem = Storage.prototype.getItem, setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function(this: Storage, key) {
    if (key === DESKTOP_THEME_KEY) throw new DOMException("Denied", "SecurityError");
    return getItem.call(this, key);
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function(this: Storage, key, value) {
    if (key === DESKTOP_THEME_KEY) throw new DOMException("Denied", "QuotaExceededError");
    return setItem.call(this, key, value);
  });
  await render();
  expect(theme()).toBe("dark");
  await demo();
  await settings();
  await chooseTheme("light");
  expect(theme()).toBe("light");
  expect(themeSelect().value).toBe("light");
  expect(one(".desktop-theme-setting [role='status']").textContent).toContain("не разрешил сохранить");
  expect(getItem.call(localStorage, DESKTOP_THEME_KEY)).toBeNull();
});

it("defaults to dark instead of applying an invalid persisted value", async () => {
  localStorage.setItem(DESKTOP_THEME_KEY, "auto");
  await render();
  expect(theme()).toBe("dark");
});

function ReadOnlyTestRoot({ source, branches }: { source: Source; branches: Branch[] }) {
  const appearance = useDesktopAppearance();
  return <div className="app" data-desktop-theme={appearance?.theme}>
    <Workspace source={source} branches={branches} desktopAppearance={appearance} onLogout={() => {}} onExpire={() => {}} />
  </div>;
}

it("does not require or alter editing permissions to choose a desktop theme", async () => {
  const source = { ...createMock(), demo: false };
  const branches = await source.branches();
  const branch = branches[0];
  saveDepartmentPreference({ branchId: branch.id, departmentId: branch.departments[0].id });
  const loadPatients = vi.spyOn(source, "patients");
  await act(async () => root.render(<ReadOnlyTestRoot source={source} branches={branches} />));
  await settings();
  expect(one(".test3-read-only").textContent).toContain("Только чтение");
  const initialReads = loadPatients.mock.calls.length;
  expect(themeSelect().disabled).toBe(false);
  await chooseTheme("light");
  expect(theme()).toBe("light");
  expect(one(".test3-read-only").textContent).toContain("Только чтение");
  expect(loadPatients).toHaveBeenCalledTimes(initialReads);
});
