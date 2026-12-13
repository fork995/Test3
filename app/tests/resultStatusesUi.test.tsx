// @vitest-environment jsdom
import { stubWriteFetch } from "./writeAccessFixture";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Grid, GRID_HOUR, type Selection } from "../src/Grid";
import { Details } from "../src/Details";
import { ResultEditor } from "../src/ResultEditor";
import { HourlyOverview } from "../src/HourlyOverview";
import { App } from "../src/App";
import {
  normalizePatients,
  normalizeChains,
  indexChains,
  type Chain,
} from "../src/model";
import { type ResultTarget, type ResultWriter } from "../src/resultWriter";
import {
  buildPatientSchedule,
  API_SCHEDULE_POLICY,
} from "../src/scheduleEngine";
import { type CardData } from "../src/store";
import { API } from "../src/api";
const H = 3600000,
  at = Date.parse("2026-10-19T07:00:00Z"),
  now = at + 3 * H,
  iso = (t: number) => new Date(t).toISOString(),
  zone = "Europe/Moscow";
const patientRaw = () => ({
  id: "patient",
  name: "Учебный пациент",
  card: {
    id: "record",
    status: "ACTIVE",
    treatment: {
      start: iso(at - 2 * H),
      sheets: [
        {
          id: "sheet",
          start: iso(at - 2 * H),
          end: iso(at + 22 * H),
          locked: false,
        },
      ],
    },
  },
});
const rawChain = (status?: string, periodicity: unknown = 0, n = 0) => ({
  id: `chain-${n}`,
  name: `Учебное назначение ${n + 1}`,
  type: "NURSING",
  elements: [
    {
      id: `revision-${n}`,
      color: "yellow",
      dates: { start: iso(at), periodicity },
      results: status
        ? [
            {
              id: `result-${n}`,
              status,
              reason: status === "NOT_EXECUTED" ? "DEVICE_ABSENT" : undefined,
              comment: status === "EXECUTED" ? "Учебная запись" : "",
              color: "violet",
              hour: iso(at),
              creationDate: iso(now - 60000),
            },
          ]
        : [],
    },
  ],
});
const period = {
  start: at - 2 * H,
  end: at + 22 * H,
  source: "sheet" as const,
  key: "shift",
  patients: 1,
  warnings: [],
};
let root: Root, box: HTMLDivElement;
beforeEach(() => {
  localStorage.clear();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const original = new Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
    ...original,
    timeZone: zone,
  });
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  stubWriteFetch(vi.fn(() => Promise.reject(Error("No live API"))),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const button = (text: string, scope: ParentNode = box) => {
  const b = [...scope.querySelectorAll("button")].find(
    (b) =>
      b.textContent?.trim() === text || b.textContent?.trim().endsWith(text),
  );
  if (!b) throw Error("Missing " + text);
  return b;
};
async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}
async function text(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function setup(status?: string, p: unknown = 0) {
  const chain = normalizeChains([rawChain(status, p)])[0],
    patient = normalizePatients([patientRaw()])[0],
    target: ResultTarget = {
      patient,
      chainId: chain.id,
      revision: chain.elements[0],
      at,
      zone,
      existing: chain.elements[0].results[0],
    };
  const save = vi.fn(async () => ({ patient, chains: [chain] })),
    remove = vi.fn(async () => ({ patient, chains: [chain] })),
    onSaved = vi.fn();
  const writer: ResultWriter = {
    save,
    remove,
    setEnabled: vi.fn(),
    isEnabled: () => true,
    close: vi.fn(),
  };
  return { chain, target, writer, save, remove, onSaved };
}
async function editor(f: ReturnType<typeof setup>) {
  await act(async () =>
    root.render(
      <ResultEditor
        initial={f.target}
        chain={f.chain}
        writer={f.writer}
        onClose={() => {}}
        onSaved={f.onSaved}
        onRefresh={async () => {}}
        onExpire={() => {}}
      />,
    ),
  );
}
it("missing result starts planned, not executed; no-op save sends nothing", async () => {
  const f = setup();
  await editor(f);
  expect(button("Запланировано").getAttribute("aria-pressed")).toBe("true");
  expect(box.textContent).toContain("Сейчас: Запланировано");
  expect(box.querySelector("textarea")).toBeNull();
  expect(button("Сохранить").disabled).toBe(true);
  expect(f.save).not.toHaveBeenCalled();
  expect(f.remove).not.toHaveBeenCalled();
});
it.each(["EXECUTED", "NOT_EXECUTED"])(
  "%s → planned hides reason/comment/color, deletes only on Save and verifies before callback",
  async (status) => {
    const f = setup(status);
    let resolve!: (v: any) => void;
    f.remove.mockImplementation(() => new Promise((r) => (resolve = r)));
    await editor(f);
    await click(button("Запланировано"));
    expect(f.remove).not.toHaveBeenCalled();
    expect(box.querySelector("textarea")).toBeNull();
    expect(box.querySelector("select")).toBeNull();
    expect(box.querySelector(".result-paint")).toBeNull();
    expect(box.textContent).toContain("Если час прошёл");
    await click(button("Сохранить"));
    expect(f.save).not.toHaveBeenCalled();
    expect(f.remove).toHaveBeenCalledTimes(1);
    expect(f.onSaved).not.toHaveBeenCalled();
    await act(async () =>
      resolve({ patient: f.target.patient, chains: [f.chain] }),
    );
    expect(f.onSaved.mock.calls[0][1]).toBe(true);
  },
);
it("manual empty result uses No mark and does not label it scheduled or overdue", async () => {
  const f = setup(undefined, null);
  await editor(f);
  expect(button("Без отметки").getAttribute("aria-pressed")).toBe("true");
  expect(box.textContent).not.toContain("Запланировано");
  expect(box.textContent).toContain("Автоматического задания нет");
  await click(button("✓ Выполнено"));
  expect(box.querySelector("textarea")).not.toBeNull();
});
it("unknown API status is not falsely preselected; user explicitly chooses state", async () => {
  const f = setup("UNKNOWN_API");
  await editor(f);
  expect(
    box.querySelector(".result-status-options [aria-pressed=true]"),
  ).toBeNull();
  expect(button("Сохранить").disabled).toBe(true);
  await click(button("Запланировано"));
  expect(button("Сохранить").disabled).toBe(false);
});
it("double Save to planned sends one DELETE", async () => {
  const f = setup("EXECUTED");
  let resolve!: (v: any) => void;
  f.remove.mockImplementation(() => new Promise((r) => (resolve = r)));
  await editor(f);
  await click(button("Запланировано"));
  const b = button("Сохранить");
  await act(async () => {
    b.click();
    b.click();
  });
  expect(f.remove).toHaveBeenCalledTimes(1);
  await act(async () =>
    resolve({ patient: f.target.patient, chains: [f.chain] }),
  );
});
it("DELETE error keeps actual existing status and never calls success callback", async () => {
  const f = setup("EXECUTED");
  f.remove.mockRejectedValue(new Error("PRIVATE"));
  await editor(f);
  await click(button("Запланировано"));
  await click(button("Сохранить"));
  expect(box.textContent).toContain("Сейчас: Выполнено");
  expect(box.querySelector("[role=alert]")).not.toBeNull();
  expect(box.textContent).not.toContain("PRIVATE");
  expect(f.onSaved).not.toHaveBeenCalled();
});
async function overview(chains: Chain[], clock = now) {
  const patient = normalizePatients([patientRaw()])[0],
    data: CardData = {
      phase: "ready",
      chains,
      indexes: indexChains(chains),
      receivedAt: now,
      error: "",
      diagnostic: false,
      hasData: true,
    };
  await act(async () =>
    root.render(
      <HourlyOverview
        open
        onToggle={() => {}}
        patients={[patient]}
        snapshot={new Map([["record", data]])}
        schedules={
          new Map([
            [
              "record",
              buildPatientSchedule(
                data.indexes,
                patient,
                period,
                API_SCHEDULE_POLICY,
                "ALL",
                zone,
              ),
            ],
          ])
        }
        period={period}
        zone={zone}
        now={clock}
        onPatient={() => {}}
      />,
    ),
  );
}
const summaryCell = () =>
  box.querySelector(`.overview-cell[data-hour="${at}"]`)!;
it("summary immediately shows overdue 1, 2, 3; any registered status clears pending", async () => {
  for (let count = 1; count <= 3; count++) {
    await overview(
      normalizeChains(
        Array.from({ length: 3 }, (_, i) =>
          rawChain(
            i < count ? undefined : i % 2 ? "NOT_EXECUTED" : "EXECUTED",
            0,
            i,
          ),
        ),
      ),
    );
    expect(summaryCell().getAttribute("data-status")).toBe("overdue");
    expect(summaryCell().textContent).toBe(String(count));
  }
  await overview(
    normalizeChains([
      rawChain("EXECUTED", 0, 0),
      rawChain("NOT_EXECUTED", 0, 1),
    ]),
  );
  expect(summaryCell().getAttribute("data-status")).toBe("done");
  expect(summaryCell().textContent).toBe("✓");
  expect(fetch).not.toHaveBeenCalled();
});
it("future pending is not overdue; manual and inactive slots do not create counts", async () => {
  await overview(normalizeChains([rawChain(undefined)]), at - H);
  expect(summaryCell().getAttribute("data-status")).toBe("planned");
  const manual = rawChain(undefined, null),
    inactive = rawChain(undefined, 1, 1) as any;
  delete inactive.elements[0].dates.start;
  await overview(normalizeChains([manual, inactive]));
  expect(summaryCell().getAttribute("data-status")).toBe("nothing");
  expect(summaryCell().textContent).toBe("—");
});
it.each(["EXECUTED", "NOT_EXECUTED"])(
  "App: past %s → planned updates grid, overdue feed and opened overview without page reload",
  async (status) => {
    let data = [rawChain(status)];
    const calls: { method: string; path: string }[] = [];
    stubWriteFetch(vi.fn(async (u: string | URL | Request, o?: RequestInit) => {
        const path = String(u).replace(API, ""),
          method = o?.method ?? "GET";
        calls.push({ path, method });
        if (method === "DELETE") {
          expect(path).toBe(
            "/medical-records/record/prescriptions/revision-0/execution-results/result-0",
          );
          data[0].elements[0].results = [];
          return new Response(null, { status: 200 });
        }
        expect(method).toBe("GET");
        if (path === "/branches")
          return Response.json([
            {
              id: "b",
              name: "ИВЦ Запад",
              workShiftStart: "08:00",
              departments: [{ id: "d", name: "Хирургический стационар" }],
            },
          ]);
        if (path.endsWith("/prescription-chains")) return Response.json(data);
        if (path.endsWith("/patients")) return Response.json([patientRaw()]);
        throw Error("Unexpected mocked endpoint");
      }),
    );
    await act(async () => root.render(<App />));
    await text(box.querySelector("#jwt")!, "MOCK_NOT_JWT");
    await click(button("Подключиться →"));
    await act(async () => {
      const d = box.querySelector(".hourly-overview") as HTMLDetailsElement;
      d.open = true;
      d.dispatchEvent(new Event("toggle"));
    });
    expect(summaryCell().textContent).toBe("✓");
    await click(summaryCell());
    await click(box.querySelector('.hour-cell[aria-label*="10:00"]')!);
    await click(button("Изменить отметку"));
    await click(button("Запланировано"));
    await click(button("Сохранить"));
    expect(box.textContent).toContain("Статус сохранён");
    expect(
      box.querySelector('.hour-cell[aria-label*="10:00"] .cell-status')!
        .textContent,
    ).toBe("○");
    expect(box.querySelector('.hour-cell[aria-label*="10:00"]')?.getAttribute("aria-label"))
      .toContain("Без отметки");
    expect(
      (
        box.querySelector('.hour-cell[aria-label*="10:00"]') as HTMLElement
      ).style.getPropertyValue("--cell-fill"),
    ).toBe("yellow");
    await click(button("Отделение", box.querySelector(".bottom-nav")!));
    expect(
      (box.querySelector(".hourly-overview") as HTMLDetailsElement).open,
    ).toBe(true);
    expect(summaryCell().textContent).toBe("1");
    expect(summaryCell().getAttribute("data-status")).toBe("overdue");
    const pastTab = box.querySelector(".ward-past")!;
    expect(pastTab.textContent).toContain("1");
    await click(pastTab);
    const past = box.querySelector(".past-block")!;
    await click(past.querySelector(".compact-feed-patient-toggle")!);
    expect(past.querySelector(".work-item")).not.toBeNull();
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    expect(calls.at(-1)!.method).toBe("GET");
  },
);

const gridControls = {
  patient: { name: "Демо", species: "Кошка", weight: "4.2", cage: "А-03" },
  categories: [["ALL", "Все назначения"], ["NURSING", "Уход"]],
  onCategoryChange: vi.fn(),
};

it("patient grid separates status, source and historical colors without inventing a scheduled task", async () => {
  const indexes = indexChains(normalizeChains([
    rawChain(undefined, 0, 0), rawChain(undefined, null, 1),
    rawChain("UNKNOWN", 1, 2), rawChain("EXECUTED", 1, 3),
    rawChain("NOT_EXECUTED", 1, 4), rawChain(undefined, -1, 5),
  ]));
  const props = { indexes, zone, now: at, start: at, end: at + 2 * H, onSelect: vi.fn() };
  const signs = () => [...box.querySelectorAll(".cell-status")].map((s) => s.textContent);
  await act(async () => root.render(<Grid {...props} controls={gridControls} />));
  const cells = box.querySelectorAll<HTMLButtonElement>(".hour-cell");
  expect(signs()).toEqual(["○", "—", "ПН", "ПН", "?", "○", "✓", "○", "×", "○", "?", "?"]);
  expect(cells[0].getAttribute("aria-label")).toContain("10:00: Без отметки");
  expect(cells[1].getAttribute("aria-label")).toContain("Нет задачи");
  expect(cells[2].getAttribute("aria-label")).toContain("По необходимости");
  expect(cells[4].getAttribute("aria-label")).toContain("Уточнить");
  expect(cells[10].getAttribute("aria-label")).toContain("Уточнить расписание");
  for (const i of [0, 4, 6, 8]) {
    expect(cells[i].querySelector(".grid-color-strip")).not.toBeNull();
    expect(cells[i].style.getPropertyValue("--cell-fill")).toBe(i ? "violet" : "yellow");
  }
  for (const i of [1, 2, 3, 10]) expect(cells[i].querySelector(".grid-color-strip")).toBeNull();
  await click(cells[2]);
  expect(props.onSelect).toHaveBeenCalledWith({ index: indexes[1], at, entries: [] });
  // An archive has no working-patient controls.
  await act(async () => root.render(<Grid {...props} />));
  expect(box.querySelector(".grid-filters,.grid-legend,.grid-color-strip")).toBeNull();
  expect(signs().slice(0, 4)).toEqual(["—", "—", "—", "—"]);
  expect(fetch).not.toHaveBeenCalled();
});

it("opens each recorded minute and paint separately when an hour has multiple manual entries", async () => {
  const raw = rawChain("EXECUTED", null);
  const results = raw.elements[0].results;
  results[0].hour = iso(at + 7 * 60000);
  results.push({ ...results[0], id: "second", hour: iso(at + 41 * 60000), color: "blue" });
  const indexes = indexChains(normalizeChains([raw]));
  const saved = structuredClone(results);
  const open = vi.fn<(selection: Selection) => void>();
  await act(async () => root.render(
    <Grid controls={gridControls} indexes={indexes} zone={zone} now={at} start={at} end={at + 2 * H} onSelect={open} />
  ));
  const cell = box.querySelector<HTMLButtonElement>(".hour-cell")!;
  expect(cell.querySelector(".cell-status")?.textContent).toBe("2");
  expect(cell.getAttribute("aria-label")).toMatch(/10:07.*10:41/);
  expect(cell.style.getPropertyValue("--cell-fill")).toContain("violet,blue");
  await click(cell);
  const selection = open.mock.calls[0][0];
  expect(selection.entries?.map((e) => e.result.id)).toEqual(["result-0", "second"]);
  const patient = normalizePatients([patientRaw()])[0];
  const edit = vi.fn();
  await act(async () => root.render(
    <Details selection={{ ...selection, patient }} zone={zone} onClose={() => {}} onEdit={edit} />
  ));
  const details = box.querySelectorAll(".result-detail");
  expect(details).toHaveLength(2);
  for (const [i, minute] of [7, 41].entries()) {
    expect(details[i].textContent).toContain(i ? "10:41" : "10:07");
    const action = button("Изменить отметку", details[i]);
    expect(action.disabled).toBe(false);
    await click(action);
    expect(edit.mock.calls[i][1]).toBe(at + minute * 60000);
    expect(edit.mock.calls[i][2].id).toBe(results[i].id);
  }
  expect(results).toEqual(saved);
  expect(fetch).not.toHaveBeenCalled();
});

it("compact grid keeps patient identity, time and filters without reserving space for a legend", async () => {
  const start = at + 13.5 * H;
  const props = {
    indexes: indexChains(normalizeChains([rawChain(undefined, 1)])),
    controls: gridControls, start, end: start + 4 * H, zone, now: start, onSelect: vi.fn(),
  };
  await act(async () => root.render(<Grid {...props} category="ALL" />));
  expect(box.querySelector(".grid-legend")).toBeNull();
  await click(box.querySelector(".grid-expand")!);
  expect(box.querySelector(".grid-frame-expanded .grid-legend")).toBeNull();
  expect(box.querySelector(".grid-stamp b")?.textContent).toBe("23:30");
  expect(box.querySelector(".test3-grid-context")?.textContent).toContain("Демо · А-03");
  expect(box.querySelector(".test3-grid-context")?.textContent).toContain("Кошка · 4,2 кг");
  expect(box.querySelector(".name-head")?.textContent).toContain("МСК");
  const heads = box.querySelectorAll(".grid-head b");
  expect(heads[0].textContent).toBe("23:30");
  expect(heads[1].textContent).toBe("00:30");
  const [hour, category] = box.querySelectorAll<HTMLSelectElement>(".grid-filters select");
  expect(hour.options[1].textContent).toContain("20 окт · 00:30");
  async function choose(el: HTMLSelectElement, value: string) {
    await act(async () => {
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  await choose(hour, "1");
  expect(box.querySelector(".grid-stamp b")?.textContent).toBe("00:30");
  expect(box.querySelector(".grid-stamp small")?.textContent).toBe("20 окт");
  expect(box.querySelector(".grid-scroll")!.scrollLeft).toBe(GRID_HOUR);
  await choose(category, "NURSING");
  expect(gridControls.onCategoryChange).toHaveBeenCalledWith("NURSING");
  await act(async () => root.render(<Grid {...props} category="NURSING" />));
  expect(box.querySelector(".grid-category-filter span")?.textContent).toBe("Уход");
  await click(box.querySelector('.grid-frame-expanded [aria-label="Сбросить категорию"]')!);
  expect(gridControls.onCategoryChange).toHaveBeenLastCalledWith("ALL");
  expect(box.querySelector(".grid-scroll")!.scrollLeft).toBe(GRID_HOUR);
  expect(fetch).not.toHaveBeenCalled();
});
