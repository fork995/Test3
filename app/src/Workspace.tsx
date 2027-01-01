import { PatientHero } from "./PatientHero";
import { PrescriptionDialog } from "./PrescriptionDialog";
import type { PrescriptionAction } from "./prescriptions";
import { HourlyOverview } from "./HourlyOverview";
import { Archive } from "./Archive";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ApiError, safeError } from "./api";
import { cardState, CATEGORIES, LABELS, type Branch, type Patient } from "./model";
import { type Source, receivedAt } from "./source";
import { PrescriptionStore, type CardData } from "./store";
import { WorkBoard, type TimeView } from "./WorkBoard";
import { Feed } from "./Feed";
import { ScheduleDiagnostics } from "./ScheduleDiagnostics";
import { useOptionalRefresh } from "./useRefresh";
import { Grid, type Selection } from "./Grid";
import { Details } from "./Details";
import { ResultEditor } from "./ResultEditor";
import { DischargeDialog } from "./DischargeDialog";
import { TransferDialog } from "./TransferDialog";
import type { TransferReceipt } from "./transfer";
import { sameLocation, type WriteScope } from "./writeAccess";
import { ReadOnlyBanner } from "./ReadOnlyBanner";
import { BelongingsPanel } from "./BelongingsPanel";
import { PatientEntityDialog } from "./PatientEntityDialog";
import { SeverityBadge } from "./patientPresentation";
import { PatientPhoto } from "./PatientPhoto";
import { PatientPhotoDialog } from "./PatientPhotoDialog";
import { SaveNotice } from "./SaveNotice";
import { type ResultTarget } from "./resultWriter";
import { ErrorBox, Loader } from "./ui";
import {
  readPreferences,
  saveEditingPreference,
  saveDepartmentPreference,
} from "./preferences";
import { initialDepartment } from "./departmentSelection";
import { hasScheduledTaskOn } from "./hourlySummary";
import { noOrdersForPeriod } from "./desktopFeedState";
import {
  deviceZone,
  validZone,
  shiftClock,
  formatTime,
  formatDate,
  formatStamp,
  addDay,
  HOUR,
} from "./time";
import {
  initialDay,
  sheetPeriods,
  resolvePeriod,
  adjacentPeriod,
  patientPeriodWarnings,
} from "./period";
import { revisionDiagnostics } from "./feedModel";
import {
  buildPatientSchedule,
  API_SCHEDULE_POLICY,
  DEMO_SCHEDULE_POLICY,
  currentHourStart,
  summaryForHour,
} from "./scheduleEngine";
import { WardMenu, WardShift, WardNavigation, WardIcon, type Tab } from "./WardControls";
import { DesktopWorkspace } from "./DesktopWorkspace";
import { DesktopGridDialog } from "./DesktopGridDialog";
import type { DesktopAppearance } from "./desktopAppearance";
const localMobile = import.meta.env.LOCAL_BUILD === true;
const intervalNotice = localMobile
  ? "Не удалось определить интервал. Проверьте лист или время в меню смены."
  : "Укажите интервал в настройках.";
const FILTERS = [
  ["ALL", "Все назначения"],
  ["MEDICATION", "Препараты"],
  ["SOLUTION", "Растворы"],
  ["MONITORING", "Мониторинг"],
  ["PROCEDURE", "Процедуры"],
  ["NURSING", "Уход"],
  ["ACTIVITY", "Активность"],
];
export function Workspace({
  desktopAppearance,
  source,
  branches,
  initialTab,
  onExpire,
  onLogout,
}: {
  desktopAppearance?: DesktopAppearance;
  source: Source;
  branches: Branch[];
  initialTab?: Tab;
  onExpire: (message?: string) => void;
  onLogout: () => void;
}) {
  const desktopViewport = desktopAppearance !== undefined;
  // Keep the open desktop section on a department change. The keyed Department
  // must still discard the old patients, requests, selections and write context.
  const desktopTab = useRef<Tab | undefined>(initialTab);
  const localRefresh = useState(false);
  const rememberTab = useCallback((tab: Tab) => { desktopTab.current = tab; }, []);
  const [location, setLocation] = useState(() =>
    initialDepartment(
      branches,
      readPreferences(source.demo || source.stand).department,
      source.demo || source.stand,
    ),
  );
  const [preferenceWarning, setPreferenceWarning] = useState("");
  const { branchId, departmentId } = location;
  const branch = branches.find((b) => b.id === branchId);
  const [arrival, setArrival] = useState<Patient | null>(null);
  const access = source.writeAccess;
  const [authorization, setAuthorization] = useState<{ access: typeof access; grant: WriteScope | null }>();
  const scope = authorization?.access === access ? authorization?.grant : null;
  useEffect(() => {
    if (!access) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    void access.scope(controller.signal).then(grant => {
      if (controller.signal.aborted) return;
      setAuthorization({ access, grant });
      if (grant && Number.isFinite(grant.expiresAt))
        timer = setTimeout(() => setAuthorization(undefined), Math.min(2147483647, Math.max(0, grant.expiresAt - Date.now())));
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [access]);
  useLayoutEffect(() => {
    access?.select(branchId && departmentId ? { branchId, departmentId } : null);
    return () => access?.select(null);
  }, [access, branchId, departmentId]);
  function arrived(receipt: TransferReceipt) {
    access?.select(null);
    setArrival(receipt.patient);
    setLocation({ ...receipt.destination, notice: "" });
  }
  const selectors = (
    <section className="selectors compact-selectors">
      <label>
        Филиал
        <select
          aria-label="Филиал"
          value={branchId}
          onChange={(e) => {
            access?.select(null);
            setArrival(null);
            const next = branches.find((b) => b.id === e.target.value);
            setLocation({
              branchId: next?.id ?? "",
              departmentId: "",
              notice: next?.departments.length
                ? "Выберите отделение."
                : "В выбранном филиале нет доступных отделений. Выберите другой филиал.",
            });
          }}
        >
          <option value="" disabled>
            Выберите филиал
          </option>
          {branches.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Отделение
        <select
          aria-label="Отделение"
          value={departmentId}
          disabled={!branch?.departments.length}
          onChange={(e) => {
            const id = e.target.value;
            if (!branch?.departments.some((d) => d.id === id)) return;
            if (id === departmentId) return;
            access?.select(null);
            setArrival(null);
            setLocation({ branchId: branch.id, departmentId: id, notice: "" });
            setPreferenceWarning(
              saveDepartmentPreference(
                { branchId: branch.id, departmentId: id },
                source.demo || source.stand,
              )
                ? ""
                : "Не удалось сохранить настройки в браузере. Выбор действует в текущем сеансе.",
            );
          }}
        >
          {!!branch?.departments.length && (
            <option value="" disabled>
              Выберите отделение
            </option>
          )}
          {!branch?.departments.length && (
            <option value="">Нет отделений в ответе API</option>
          )}
          {branch?.departments.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      </label>
    </section>
  );
  return (
    <Department
      key={`${branchId}/${departmentId}`}
      source={source}
      branches={branches}
      initialTab={arrival ? "patients" : desktopViewport || localMobile ? desktopTab.current : initialTab}
      refreshPreference={localMobile ? localRefresh : undefined}
      desktopAppearance={desktopAppearance}
      onDesktopTab={rememberTab}
      arrival={arrival}
      allowWrite={source.demo || (!!scope && scope.expiresAt > Date.now() && sameLocation(scope, location))}
      onTransferred={arrived}
      branch={branch}
      departmentId={departmentId}
      selectors={selectors}
      selectionNotice={location.notice}
      preferenceWarning={preferenceWarning}
      onExpire={onExpire}
      onLogout={onLogout}
    />
  );
}
function MaleIcon() {
  return <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="6" cy="10" r="3.5"/><path d="M8.5 7.5 14 2M10.5 2H14v3.5"/></svg>;
}
function FemaleIcon() {
  return <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="8" cy="5.5" r="3.5"/><path d="M8 9v5.5M5.5 12h5"/></svg>;
}
function Department({
  source,
  branches,
  initialTab,
  branch,
  departmentId,
  desktopAppearance,
  onDesktopTab,
  refreshPreference,
  selectors,
  arrival,
  allowWrite,
  onTransferred,
  selectionNotice,
  preferenceWarning,
  onExpire,
  onLogout,
}: {
  source: Source;
  branches: Branch[];
  initialTab?: Tab;
  branch?: Branch;
  departmentId: string;
  desktopAppearance?: DesktopAppearance;
  onDesktopTab: (tab: Tab) => void;
  refreshPreference?: [boolean, (value: boolean) => void];
  selectors: React.ReactNode;
  arrival: Patient | null;
  allowWrite: boolean;
  onTransferred: (receipt: TransferReceipt) => void;
  selectionNotice: string;
  preferenceWarning: string;
  onExpire: (message?: string) => void;
  onLogout: () => void;
}) {
  const desktopViewport = desktopAppearance !== undefined;
  const showCounters = localMobile || source.stand;
  const [detailDiagnostics, setDetailDiagnostics] = useState(false);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [editingEnabled, setEditingEnabled] = useState(
    () => readPreferences(source.demo || source.stand).editingEnabled,
  );
  const writeEnabled = allowWrite && editingEnabled;
  const [editingPreferenceWarning, setEditingPreferenceWarning] = useState("");
  const [editing, setEditing] = useState<{
    target: ResultTarget;
    chain: import("./model").Chain;
    defaultPaintColor?: string;
  } | null>(null);
  const [writeNotice, setWriteNotice] = useState(arrival ? "Пациент переведён" : "");
  const clearWriteNotice = useCallback(() => setWriteNotice(""), []);
  const [discharging, setDischarging] = useState<Patient | null>(null);
  const [moving, setMoving] = useState<Patient | null>(null);
  const [photoPatient, setPhotoPatient] = useState<Patient | null>(null);
  const [patientEntity, setPatientEntity] = useState<{
    patient?: Patient;
  } | null>(null);
  const [prescriptionEdit, setPrescriptionEdit] = useState<{
    patient: Patient;
    chain?: import("./model").Chain;
    action: "create" | PrescriptionAction;
    type?: import("./prescriptions").PrescriptionType;
  } | null>(null);
  const dischargingRef = useRef(false);
  useLayoutEffect(() => {
    source.prescriptions?.setEnabled(writeEnabled);
    source.results?.setEnabled(writeEnabled);
    source.discharge?.setEnabled(writeEnabled);
    source.transfer?.setEnabled(writeEnabled);
    source.entities?.setEnabled(writeEnabled);
    return () => {
      source.prescriptions?.setEnabled(false);
      source.results?.setEnabled(false);
      source.discharge?.setEnabled(false);
      source.transfer?.setEnabled(false);
      source.entities?.setEnabled(false);
    };
  }, [source, writeEnabled]);
  const [tab, setTab] = useState<Tab>(initialTab ?? "general"),
    [selected, setSelected] = useState<Patient | null>(arrival),
    [patientActionsOpen, setPatientActionsOpen] = useState(false),
    [mode, setMode] = useState<"feed" | "grid">("feed");
  const [desktopGridOpen, setDesktopGridOpen] = useState(false);
  useEffect(() => { if (!desktopViewport) setDesktopGridOpen(false); }, [desktopViewport]);
  useLayoutEffect(() => {
    if (desktopViewport || localMobile) onDesktopTab(tab);
  }, [tab, desktopViewport, onDesktopTab]);
  const selectedOrigin = selected && source.transfer?.origin(selected);
  const movingOrigin = moving && source.transfer?.origin(moving);
  const movingBranch = branches.find(value => value.id === movingOrigin?.branchId);
  const canTransfer = writeEnabled && sameLocation(selectedOrigin, { branchId: branch?.id ?? "", departmentId });
  const [patients, setPatients] = useState<Patient[]>([]),
    [patientsLoading, setPatientsLoading] = useState(true),
    [patientsError, setPatientsError] = useState(""),
    [patientsRefresh, setPatientsRefresh] = useState(arrival ? 1 : 0),
    [patientsTime, setPatientsTime] = useState<number | null>(null),
    [unknown, setUnknown] = useState(false);
  const expire = useRef(onExpire);
  expire.current = onExpire;
  const [store] = useState(
    () => new PrescriptionStore(source, () => expire.current()),
  );
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(
    () => () => {
      store.close();
      source.clearCache?.();
    },
    [store, source],
  );
  useEffect(() => {
    const controller = new AbortController();
    let live = true;
    setPatientsError("");
    if (!branch || !departmentId) {
      setPatientsLoading(false);
      return () => controller.abort();
    }
    setPatientsLoading(true);
    source
      .patients(branch.id, departmentId, controller.signal, patientsRefresh > 0)
      .then((data) => {
        if (live) {
          setPatients(data);
          setPatientsTime(receivedAt(data));
          store.prune(new Set(data.map((p) => p.cardId)));
          setSelected((old) =>
            old ? (data.find((p) => p.cardId === old.cardId) ?? null) : null,
          );
        }
      })
      .catch((error) => {
        if (live) {
          if (error instanceof ApiError && error.kind === "Unauthorized")
            expire.current();
          else setPatientsError(safeError(error));
        }
      })
      .finally(() => {
        if (live) setPatientsLoading(false);
      });
    return () => {
      live = false;
      controller.abort();
    };
  }, [source, branch, departmentId, patientsRefresh, store]);
  const active = useMemo(
    () => patients.filter((p) => cardState(p) === "active"),
    [patients],
  );
  const unknownPatients = useMemo(
    () => patients.filter((p) => cardState(p) === "unknown"),
    [patients],
  );
  const visible = useMemo(
    () =>
      patients.filter(
        (p) =>
          cardState(p) === "active" || (unknown && cardState(p) === "unknown"),
      ),
    [patients, unknown],
  );
  useEffect(() => {
    if (localMobile || tab === "general" || (source.stand && tab === "patients"))
      active.forEach((p) => {
        void store.request(p.cardId);
      });
  }, [active, tab, store, source.stand]);
  useEffect(() => {
    if (selected) void store.request(selected.cardId);
  }, [selected, store]);
  const clinicZone = source.stand ? "Europe/Moscow"
    : localMobile && branch?.timeZone && validZone(branch.timeZone) ? branch.timeZone : null;
  const [zone, setZone] = useState(() => clinicZone ?? deviceZone()),
    [zoneDraft, setZoneDraft] = useState(zone),
    [zoneError, setZoneError] = useState(""),
    [manualClock, setManualClock] = useState<string | null>(null);
  const clock =
    manualClock ?? shiftClock(branch?.workShiftStart || "", zone) ?? "";
  const [reference, setReference] = useState(Date.now),
    [now, setNow] = useState(Date.now),
    [day, setDay] = useState(() => initialDay(Date.now(), clock, zone)),
    [choice, setChoice] = useState("auto");
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    const update = () => setNow(Date.now());
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
    };
  }, []);
  useEffect(() => {
    setDay(initialDay(Date.now(), clock, zone));
    setChoice("auto");
  }, [clock, zone]);
  const periodPatients = useMemo(
    () =>
      selected && cardState(selected) !== "active"
        ? [...active, selected]
        : active,
    [active, selected],
  );
  const periods = useMemo(() => sheetPeriods(periodPatients), [periodPatients]);
  const period = useMemo(
    () => resolvePeriod(periods, day, clock, zone, choice, reference),
    [periods, day, clock, zone, choice, reference],
  );
  const [category, setCategory] = useState("ALL"),
    [selection, setSelection] = useState<(Selection & { gridCell?: boolean }) | null>(null),
    [expanded, setExpanded] = useState(new Set<string>()),
    [history, setHistory] = useState(false);
  const select = useCallback(
    (s: Selection & { gridCell?: boolean }) =>
      setSelection({ ...s, patient: s.patient ?? selected ?? undefined }),
    [selected],
  );
  const selectGrid = useCallback(
    (s: Selection) => select({ ...s, gridCell: s.at !== undefined }),
    [select],
  );
  const [departmentTime, setDepartmentTime] = useState<TimeView>("current");
  const [patientTime, setPatientTime] = useState<TimeView>("current");
  const cardOpen = tab === "patients" && !!selected;
  useEffect(() => {
    // Switching between the list and a card must not inherit the previous scroll.
    if (window.scrollY) window.scrollTo(0, 0);
  }, [tab, selected?.cardId, mode, history]);
  const openPatient = (p: Patient, openActions = false) => {
    setSelected(p);
    setPatientActionsOpen(openActions);
    setPatientTime(tab === "general" && !history ? departmentTime : "current");
    setMode("feed");
    setDesktopGridOpen(false);
    setHistory(false);
    setTab("patients");
    setSelection(null);
  };
  const changeTab = (next: Tab) => {
    setDesktopGridOpen(false);
    setSelection(null);
    if (next === "general" || next === "patients") {
      setSelected(null);
      setPatientActionsOpen(false);
    }
    if (cardOpen) setHistory(false);
    setTab(next);
  };
  const selectedData = selected ? snapshot.get(selected.cardId) : undefined;
  const errors = active.filter(
    (p) => snapshot.get(p.cardId)?.phase === "error",
  ).length;
  const finished = active.filter((p) =>
    ["ready", "error"].includes(snapshot.get(p.cardId)?.phase || ""),
  ).length;
  const complete =
    finished === active.length && !patientsLoading && !patientsError;
  const pending =
    patientsLoading ||
    active.some(
      (p) => !["ready", "error"].includes(snapshot.get(p.cardId)?.phase || ""),
    );
  // Cards without a snapshot have not started loading on a cold Patients screen.
  const patientSchedulesInFlight = active.some((p) => {
    const phase = snapshot.get(p.cardId)?.phase;
    return phase === "queued" || phase === "loading";
  });
  const extraCategories = useMemo(
    () =>
      [
        ...new Set(
          [...snapshot.values()].flatMap((d) => d.chains.map((c) => c.type)),
        ),
      ].filter((t) => !FILTERS.some(([key]) => key === t)),
    [snapshot],
  );
  const diagnostics = useMemo(
    () =>
      [...snapshot].flatMap(([card, data]) =>
        data.indexes.flatMap((index) =>
          revisionDiagnostics(index).map((message) => ({
            card,
            name: index.chain.name,
            message,
          })),
        ),
      ),
    [snapshot],
  );
  const intervalWarningCount = useMemo(
    () =>
      active.filter((p) => patientPeriodWarnings(p, period).length > 0).length +
      (period?.warnings.length || 0),
    [active, period],
  );
  const patientSchedules = useMemo(
    () =>
      new Map(
        active.flatMap((p) => {
          const data = snapshot.get(p.cardId);
          if (!data?.hasData && data?.phase !== "ready") return [];
          return [
            [
              p.cardId,
              buildPatientSchedule(
                data.indexes,
                p,
                period,
                source.demo ? DEMO_SCHEDULE_POLICY : API_SCHEDULE_POLICY,
                "ALL",
                zone,
              ),
            ] as const,
          ];
        }),
      ),
    [active, snapshot, period, source.demo, zone],
  );
  function patientCounters(p: Patient) {
    const counters = [0, 1].map((offset) => {
      const at = currentHourStart(now, zone) + offset * HOUR;
      const data = snapshot.get(p.cardId);
      let schedule = patientSchedules.get(p.cardId);
      if (showCounters && data?.hasData && (!period || at < period.start || at >= period.end)) {
        const hourPeriod = resolvePeriod(sheetPeriods([p]), initialDay(at, clock, zone), clock, zone, "auto", at);
        schedule = hourPeriod && hourPeriod.start <= at && at < hourPeriod.end
          ? buildPatientSchedule(data.indexes, p, hourPeriod, source.demo ? DEMO_SCHEDULE_POLICY : API_SCHEDULE_POLICY, "ALL", zone)
          : undefined;
      }
      const summary = schedule
        ? summaryForHour(schedule, at, now, zone)
        : null;
      return {
        at,
        label: offset === 0 ? "Сейчас" : "След. час",
        icon: offset === 0 ? "⌁" : "◷",
        status: showCounters && data?.phase === "error" ? "unknown" : summary?.status ?? "loading",
        value: summary && (!showCounters || schedule?.complete || summary.unmarked)
          ? summary.unmarked : null,
        partial: showCounters
          ? data?.phase === "error" || (data?.phase === "ready" && !schedule?.complete)
          : !schedule?.complete || data?.phase !== "ready",
        failed: data?.phase === "error" && !data?.hasData,
        unavailable: showCounters && data?.phase === "ready" && !schedule?.complete,
      };
    });
    return (
      <span
        className={showCounters ? "patient-card-counters stand-counters" : "patient-card-counters"}
        aria-label="Почасовая сводка"
      >
        {counters.map((counter, offset) => (
          <span
            className={
              offset === 0
                ? "patient-hour-now"
                : "patient-hour-next"
            }
            key={counter.at}
            data-status={counter.status}
          >
            <span className="patient-hour-icon" aria-hidden="true">
              {counter.icon}
            </span>
            <span>{counter.label}: </span>
            <b>
              {counter.failed ? "Ошибка" : counter.value !== null ? counter.value
                : counter.unavailable ? "—" : showCounters ? "Загрузка…" : "…"}
            </b>
            {counter.partial && <span className="patient-counter-warning" aria-label="Данные неполные">⚠</span>}
          </span>
        ))}
      </span>
    );
  }
  const scheduleDiagnostics = useMemo(
    () =>
      active.flatMap((p) =>
        (patientSchedules.get(p.cardId)?.issues ?? []).map((issue) => ({
          patient: p.name,
          name: issue.index.chain.name,
          reasons: issue.reasons,
        })),
      ),
    [active, patientSchedules],
  );
  const warningCount =
    diagnostics.length +
    intervalWarningCount +
    errors +
    scheduleDiagnostics.length;
  function move(direction: -1 | 1) {
    if (period?.source === "sheet") {
      const next = adjacentPeriod(periods, period, direction);
      if (next) setChoice(next.key);
    } else {
      setDay((d) => addDay(d, direction));
      setChoice("shift");
    }
  }
  function today() {
    setReference(Date.now());
    setDay(initialDay(Date.now(), clock, zone));
    setChoice("auto");
  }
  const timeControls = (
    <>
      <label>
        Часовой пояс IANA
        <div className="inline">
          <input
            aria-label="Часовой пояс IANA"
            value={zoneDraft}
            onChange={(e) => setZoneDraft(e.target.value)}
            placeholder="Europe/Moscow"
          />
          <button
            className="secondary small"
            onClick={() => {
              if (validZone(zoneDraft)) {
                setZone(zoneDraft);
                setZoneError("");
              } else
                setZoneError(
                  "Неизвестный часовой пояс. Пример: Europe/Moscow",
                );
            }}
          >
            Применить
          </button>
        </div>
      </label>
      {zoneError && <ErrorBox message={zoneError} />}
      <p className="micro">
        {clinicZone ? "Часовой пояс клиники — " + clinicZone : "По умолчанию зона устройства. Сверьте её с зоной клиники."}
      </p>
      <label>
        Начало смены
        <input
          aria-label="Начало смены"
          type="time"
          value={clock}
          onChange={(e) => setManualClock(e.target.value)}
        />
      </label>
      <p className="micro">
        {manualClock !== null
          ? "Задано вручную."
          : clock
            ? localMobile ? "По расписанию филиала." : "Из workShiftStart филиала."
            : "Формат начала смены неизвестен. Укажите время вручную."}{" "}
        При наличии соответствующего листа режим «Авто» использует его
        реальные границы.
      </p>
    </>
  );
  const intervalControls = (
    <>
      <label>
        Источник интервала
        <select
          aria-label="Источник интервала"
          value={choice}
          onChange={(e) => setChoice(e.target.value)}
        >
          <option value="auto">
            Авто · реальные листы, затем начало смены
          </option>
          <option value="shift">
            Начало смены · соседние календарные сутки
          </option>
          {periods.map((p) => (
            <option key={p.key} value={p.key}>
              Лист {formatStamp(p.start, zone)} →{" "}
              {formatStamp(p.end, zone)} · {p.patients} карт
            </option>
          ))}
        </select>
      </label>
      <p className="micro">
        {period
          ? `${period.source === "sheet" ? "Реальные границы листа" : "Интервал от начала смены"}: ${formatStamp(period.start, zone)} → ${formatStamp(period.end, zone)}`
          : "Интервал не определён. Неоднозначное время DST не выбирается автоматически."}
      </p>
      {period?.warnings.map((w) => (
        <p key={w} className="notice">
          {w}
        </p>
      ))}
      {selected &&
        patientPeriodWarnings(selected, period).map((w) => (
          <p key={w} className="notice">
            {w}
          </p>
        ))}
    </>
  );
  const periodBar = (
    <WardShift period={period} now={now} zone={zone}>
      <div className="day-nav compact-day">
        <button
          className="icon-button"
          aria-label="Предыдущая смена"
          disabled={
            period?.source === "sheet" && !adjacentPeriod(periods, period, -1)
          }
          onClick={() => move(-1)}
        >
          ‹
        </button>
        <div>
          <b>
            {period ? formatDate(period.start, zone) : "Интервал не определён"}
          </b>
          <small>
            {period
              ? `${formatTime(period.start, zone)} → ${tab === "general" && formatDate(period.start, zone) === formatDate(period.end, zone) ? "" : formatDate(period.end, zone) + " "}${formatTime(period.end, zone)}`
              : localMobile ? "Проверьте время смены" : "Откройте настройки времени"}
          </small>
        </div>
        <button
          className="icon-button"
          aria-label="Следующая смена"
          disabled={
            period?.source === "sheet" && !adjacentPeriod(periods, period, 1)
          }
          onClick={() => move(1)}
        >
          ›
        </button>
      </div>
      <div className="shift-meta">
        <button className="quiet small" onClick={today}>
          Текущая смена
        </button>
        <span>{tab === "general" && zone === "Europe/Moscow" ? "МСК" : zone}</span>
      </div>
      {localMobile && (
        <div className="shift-options">
          {intervalControls}
          <details>
            <summary>Часовой пояс и начало смены</summary>
            {timeControls}
          </details>
        </div>
      )}
    </WardShift>
  );
  const categories = [...FILTERS, ...extraCategories.map((c) => [c, LABELS[c] || c])];
  const filters = (
    <nav className="category-tabs" aria-label="Категории назначений">
      {categories.map(
        ([value, label]) => (
          <button
            key={value}
            className={category === value ? "active" : ""}
            aria-pressed={category === value}
            onClick={() => setCategory(value)}
          >
            {label}
          </button>
        ),
      )}
    </nav>
  );
  const filterLabel = category === "ALL" ? "Все категории" :
    categories.find(([value]) => value === category)?.[1] || category;
  const categoryMenu = (status?: React.ReactNode) => (
    <WardMenu className="feed-extra ward-category" label={`Категория назначений · ${filterLabel}`}
      title={<><WardIcon name="filter" size={17}/>{filterLabel}<WardIcon name="down" size={15}/></>}>
      <div className="feed-extra-panel">{filters}{status}</div>
    </WardMenu>
  );
  const individualPatients = useMemo(
    () => (selected ? [selected] : []),
    [selected],
  );
  const departmentRefresh = useState(false);
  const [autoRefresh, setAutoRefresh] = refreshPreference ?? departmentRefresh,
    [refreshingAll, setRefreshingAll] = useState(false),
    [lastSuccess, setLastSuccess] = useState<number | null>(null);
  const refreshingRef = useRef(false),
    alive = useRef(true),
    refreshController = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      alive.current = false;
      refreshController.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (complete && !errors && lastSuccess === null)
      setLastSuccess(
        Math.max(
          patientsTime ?? 0,
          ...active.map((p) => snapshot.get(p.cardId)?.receivedAt ?? 0),
        ) || null,
      );
  }, [complete, errors, lastSuccess, patientsTime, active, snapshot]);
  async function refreshDepartment(fromPatients = false) {
    if (
      refreshingRef.current ||
      dischargingRef.current ||
      patientsLoading ||
      (fromPatients ? patientSchedulesInFlight : pending) ||
      !branch ||
      !departmentId
    )
      return;
    refreshingRef.current = true;
    setRefreshingAll(true);
    const controller = new AbortController();
    refreshController.current = controller;
    try {
      const data = await source.patients(
        branch.id,
        departmentId,
        controller.signal,
        true,
      );
      if (!alive.current) return;
      setPatients(data);
      setPatientsTime(receivedAt(data));
      setPatientsError("");
      setSelected((old) =>
        old ? (data.find((p) => p.cardId === old.cardId) ?? null) : null,
      );
      store.prune(new Set(data.map((p) => p.cardId)));
      const cards = data.filter((p) => cardState(p) === "active");
      await Promise.all(cards.map((p) => store.request(p.cardId, true)));
      if (
        alive.current &&
        cards.every((p) => store.getSnapshot().get(p.cardId)?.phase === "ready")
      )
        setLastSuccess(Date.now());
    } catch (error) {
      if (alive.current) {
        if (error instanceof ApiError && error.kind === "Unauthorized")
          expire.current();
        else setPatientsError(safeError(error));
      }
    } finally {
      refreshingRef.current = false;
      if (alive.current) setRefreshingAll(false);
    }
  }
  useOptionalRefresh(autoRefresh && tab !== "archive", refreshDepartment);
  const connectionLabel = source.stand ? (localMobile ? "Учебные данные" : "Тестовый стенд · учебные данные")
    : source.demo ? "Демо · без подключения к API"
    : !branch || !departmentId ? "Отделение не выбрано"
    : patientsLoading || refreshingAll ? "Обновление данных…"
    : patientsError ? "Не удалось обновить пациентов"
    : errors ? "Назначения загружены не полностью"
    : patientsTime ? "Список пациентов получен" : localMobile ? "Подключение…" : "Ожидаем ответ API";
  // An empty hour/category, a failed request or an unknown card status is not
  // evidence that the department has no active prescriptions. Use all categories.
  const confirmedNoOrders = desktopViewport && tab === "general" && !history &&
    !!branch && !!departmentId && complete && !errors &&
    !refreshingAll && !unknownPatients.length && active.every(patient => {
      const card = snapshot.get(patient.cardId);
      return card?.phase === "ready" && card.hasData && noOrdersForPeriod(card.chains, period, zone);
    });
  const feedSyncText = refreshingAll ? "Обновление…"
    : desktopViewport && patientsError ? "Не обновлено"
    : desktopViewport && !pending && errors ? "Данные неполны"
    : lastSuccess ? formatTime(lastSuccess, zone)
    : confirmedNoOrders ? "Проверено" : "Загрузка…";
  const refreshFeed = (
    <button type="button" className={desktopViewport ? "secondary desktop-feed-refresh" : "secondary feed-refresh"}
      aria-label="Обновить общую ленту" aria-busy={refreshingAll}
      disabled={pending || refreshingAll || !departmentId}
      onClick={() => void refreshDepartment()}>Обновить</button>
  );
  const viewFilter = (
    <div className="work-view-filter" aria-label="Фильтр ленты">
      <button
        className={!history ? "active" : ""}
        aria-pressed={!history}
        onClick={() => setHistory(false)}
      >
        Требуют отметки
      </button>
      <button
        className={history ? "active" : ""}
        aria-pressed={history}
        onClick={() => setHistory(true)}
      >
        История отметок
      </button>
    </div>
  );
  const generalFilters = (status?: React.ReactNode) => (
    <div className="ward-category-line">
      {categoryMenu(status)}
      <span>{branch?.departments.find(d => d.id === departmentId)?.name}</span>
    </div>
  );
  const desktopPatientActions = selected && source.discharge && cardState(selected) === "active" ? (
    <details className="patient-actions" open={patientActionsOpen} onToggle={(event) => setPatientActionsOpen(event.currentTarget.open)}>
      <summary>Действия с пациентом</summary>
      <p className="micro">Завершение лечения выполняется отдельно от отметок назначений.</p>
      <button className="secondary danger-text" disabled={!writeEnabled || patientsLoading || refreshingAll || !!editing} onClick={() => { dischargingRef.current = true; setDischarging(selected); setWriteNotice(""); }}>Завершить лечение</button>
      {source.transfer && <button className="secondary" disabled={!canTransfer || patientsLoading || refreshingAll || !!editing} onClick={() => { dischargingRef.current = true; if (canTransfer) setMoving(selected); setWriteNotice(""); }}>Перевести в другое отделение</button>}
      {source.entities && <button className="quiet small danger-text" disabled={!writeEnabled || patientsLoading || refreshingAll || !!editing} onClick={() => { dischargingRef.current = true; setPatientEntity({ patient: selected }); }}>Удалить пациента</button>}
      {allowWrite && !writeEnabled && <p className="micro">Редактирование отключено в настройках.</p>}
    </details>
  ) : null;
  const desktopOverview = selected ? (
    <div className="desktop-overview">
      <section className="desktop-overview-section"><h3>Диагноз</h3><p>{selected.diagnoses || "Диагноз не указан"}</p></section>
      <section className="desktop-overview-section"><h3>Владелец</h3><p>{selected.ownerName || "Данные не указаны"}</p></section>
      {desktopPatientActions}
      {source.entities && <section className="desktop-overview-section"><h3>Вещи пациента</h3><BelongingsPanel key={`desktop-${selected.id}`} patientId={selected.id} service={source.entities} enabled={writeEnabled} zone={zone} onExpire={() => expire.current()} /></section>}
    </div>
  ) : null;
  const desktopGridVisible = desktopViewport && tab === "patients" && !!selected && desktopGridOpen;
  const closeDesktopGrid = () => setDesktopGridOpen(false);
  const desktopAppointments = selected ? (
    <div className="desktop-appointments">
      {periodBar}
      <div className="view-switch" aria-label="Вид назначений">
        <button type="button" className={!desktopGridVisible ? "active" : ""} aria-pressed={!desktopGridVisible} onClick={closeDesktopGrid}>Лента</button>
        <button type="button" className={desktopGridVisible ? "active" : ""} aria-pressed={desktopGridVisible} aria-haspopup="dialog" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setDesktopGridOpen(true); }}>Сетка</button>
      </div>
      {categoryMenu()}
      {viewFilter}
      <DataState data={selectedData} onRetry={() => void store.request(selected.cardId, true)} />
      {selectedData && (selectedData.hasData || selectedData.phase === "ready") && (
        <WorkBoard individual view={patientTime} setView={setPatientTime} renderFilters={categoryMenu} patients={individualPatients} snapshot={snapshot} period={period} zone={zone} now={now} category={category} demo={source.demo} history={history} expanded={expanded} setExpanded={setExpanded} onSelect={select} onOpenPatient={openPatient} onRetry={(card) => void store.request(card, true)} />
      )}
    </div>
  ) : null;
  const desktopGrid = desktopGridVisible && selected ? (
    <DesktopGridDialog onClose={closeDesktopGrid}>
      <header className="desktop-grid-header">
        <button type="button" className="secondary desktop-grid-back" aria-label="Вернуться к назначениям" onClick={closeDesktopGrid}>‹ К назначениям</button>
        <div className="test3-grid-context desktop-grid-identity">
          <strong>{[selected.name, selected.cage].filter(Boolean).join(" · ")}</strong>
          <span>{[selected.species, selected.weight && selected.weight.replace(/^(\d+)\.(\d+)$/, "$1,$2") + " кг"].filter(Boolean).join(" · ")}</span>
        </div>
        {periodBar}
      </header>
      {!allowWrite && <ReadOnlyBanner />}
      <SaveNotice key={writeNotice} message={writeNotice} onExpire={clearWriteNotice} />
      <DataState data={selectedData} onRetry={() => void store.request(selected.cardId, true)} />
      {selectedData && (selectedData.hasData || selectedData.phase === "ready") && (period ? (
        <Grid
          desktopFill
          readOnly={!allowWrite}
          category={category}
          onCreate={source.prescriptions && writeEnabled && !editing ? (type) => { dischargingRef.current = true; setPrescriptionEdit({ patient: selected, action: "create", type }); setWriteNotice(""); } : undefined}
          controls={{ patient: selected, categories, onCategoryChange: setCategory }}
          key={`desktop-${selected.cardId}:${period.key}`}
          indexes={selectedData.indexes.filter((item) => category === "ALL" || item.chain.type === category)}
          start={period.start}
          end={period.end}
          zone={zone}
          now={now}
          onSelect={selectGrid}
        />
      ) : <p className="notice">{intervalNotice}</p>)}
    </DesktopGridDialog>
  ) : null;
  const desktopMeasurements = selected ? (
    <div className="desktop-appointments">
      {periodBar}
      <DataState data={selectedData} onRetry={() => void store.request(selected.cardId, true)} />
      {selectedData?.phase === "ready" && (period
        ? <Feed indexes={selectedData.indexes} period={period} zone={zone} category="MONITORING" onSelect={select} />
        : <p className="notice">{intervalNotice}</p>)}
    </div>
  ) : null;
  const desktopHistory = selected ? (
    <div className="desktop-history">
      <p className="micro">История отметок за выбранный интервал.</p>
      <WorkBoard individual view={patientTime} setView={setPatientTime} renderFilters={categoryMenu} patients={individualPatients} snapshot={snapshot} period={period} zone={zone} now={now} category={category} demo={source.demo} history expanded={expanded} setExpanded={setExpanded} onSelect={select} onOpenPatient={openPatient} onRetry={(card) => void store.request(card, true)} />
    </div>
  ) : null;
  const desktopPhotos = selected ? (
    <div className="desktop-photos">
      <div className="desktop-photo-frame"><PatientPhoto patient={selected} demo={source.demo} large animalFallback /></div>
      <h3>{selected.photo ? "Фотография пациента" : "Фотография не загружена"}</h3>
      <p className="micro">Используется существующий механизм работы с фотографией пациента.</p>
      {writeEnabled && <button type="button" className="secondary" onClick={() => setPhotoPatient(selected)}>{selected.photo ? "Заменить фотографию" : "Добавить фотографию"}</button>}
      {!writeEnabled && <p className="micro">Изменение фотографий отключено в настройках.</p>}
    </div>
  ) : null;
  const appearanceSetting = desktopAppearance && (
    <section className={localMobile ? "desktop-theme-setting" : "panel desktop-theme-setting"}>
      <h2>Оформление на компьютере</h2>
      <label>
        {localMobile ? "Тема" : "Тема интерфейса"}
        <select aria-label="Тема интерфейса" value={desktopAppearance.theme} onChange={(event) =>
          desktopAppearance.selectTheme(event.currentTarget.value === "light" ? "light" : "dark")
        }>
          <option value="dark">Тёмная</option>
          <option value="light">Светлая</option>
        </select>
      </label>
      {desktopAppearance.saveFailed && (
        <p className="micro warning" role="status">Тема изменена, но браузер не разрешил сохранить выбор. При следующем открытии он может сброситься.</p>
      )}
    </section>
  );
  const editingControl = (
    <label className="checkbox">
      <input
        type="checkbox"
        aria-label="Разрешить редактирование"
        disabled={!allowWrite}
        checked={writeEnabled}
        onChange={(e) => {
          setEditingEnabled(e.target.checked);
          setWriteNotice("");
          setEditingPreferenceWarning(
            saveEditingPreference(e.target.checked, source.demo || source.stand)
              ? ""
              : "Не удалось сохранить настройку в браузере. Выбор действует в текущем сеансе.",
          );
        }}
      />
      Разрешить редактирование
    </label>
  );
  const updateStatus = !branch || !departmentId ? "Выберите отделение"
    : patientsError ? "Список пациентов не обновлён"
    : errors ? "Часть назначений не загружена"
    : pending || refreshingAll ? "Обновление данных…"
    : lastSuccess ? "Данные обновлены в " + formatTime(lastSuccess, zone) : "Получение данных…";
  return (
    <>
      {!allowWrite && <ReadOnlyBanner />}
      {desktopViewport && <DesktopWorkspace connectionLabel={connectionLabel} tab={tab} branches={branches} branch={branch} departmentId={departmentId} selectors={selectors} onTab={changeTab} onLogout={onLogout} patients={patients} visible={visible} selected={selected} selectedData={selectedData} patientCounters={showCounters ? patientCounters : undefined} demo={source.demo} loading={patientsLoading} error={patientsError} showUnknown={unknown} unknownCount={unknownPatients.length} onShowUnknown={setUnknown} onSelect={openPatient} onRefresh={() => void refreshDepartment(true)} refreshing={refreshingAll} onAdd={source.entities && branch && departmentId ? () => { dischargingRef.current = true; setPatientEntity({}); } : undefined} canAdd={!!source.entities && !!branch && !!departmentId && writeEnabled && !patientsLoading && !refreshingAll} onClearSelection={() => { setSelected(null); setPatientActionsOpen(false); }} patientContent={{ overview: desktopOverview, prescriptions: desktopAppointments, measurements: desktopMeasurements, history: desktopHistory, photos: desktopPhotos }} />}
      {desktopViewport && tab === "patients" && !desktopGridVisible && (
        <SaveNotice key={writeNotice} message={writeNotice} onExpire={clearWriteNotice} />
      )}
      {(!desktopViewport || tab !== "patients") && <main
        data-section={desktopViewport ? tab : undefined}
        className={`workspace ${desktopViewport ? "desktop-secondary" : "mobile-workspace"} ${cardOpen ? "individual-workspace test3-patient" : tab === "general" ? "ward-general" : ""}`}
      >
        {selectionNotice && tab !== "archive" && (
          <section className="panel" aria-label="Выбор отделения">
            <p role="status">{selectionNotice}</p>
            {!desktopViewport && (tab === "general" || (tab === "patients" && !!selected)) &&
              selectors}
          </section>
        )}
        <SaveNotice
          key={writeNotice}
          message={writeNotice}
          onExpire={clearWriteNotice}
        />
        {localMobile && source.stand && !desktopViewport && tab !== "settings" && (
          <p className="practice-note">Учебное отделение · вымышленные данные</p>
        )}
        {source.demo && tab !== "general" && !cardOpen && (
          <p className="demo-banner">
            ДЕМО · Вымышленные данные · без запросов к API
          </p>
        )}
        {tab === "archive" ? (
          source.archive ? (
            <Archive
              api={source.archive}
              searchIds={desktopViewport}
              branches={branches}
              initialBranch={branch?.id ?? ""}
              zone={zone}
              demo={source.demo}
              onExpire={() => expire.current()}
            />
          ) : (
            <p className="notice">Архив недоступен в этом источнике данных.</p>
          )
        ) : tab === "settings" && localMobile ? (
          <article className="panel compact-settings" aria-labelledby="settings-heading">
            <h1 id="settings-heading">Настройки</h1>
            <section>
              <h2>Отделение</h2>
              {selectors}
              {preferenceWarning && <p className="micro warning">{preferenceWarning}</p>}
            </section>
            <section>
              <h2>Подключение</h2>
              <div className="connection-row">
                <p>{source.stand ? "Учебное отделение" : source.demo ? "Примеры Test3" : "Подключено к CleverVet"}</p>
                <button type="button" className="secondary" onClick={onLogout}>Выйти</button>
              </div>
            </section>
            {source.results && (
              <section>
                <h2>Отметки выполнения</h2>
                {editingControl}
                {!allowWrite && <p className="micro">В этом отделении доступен только просмотр.</p>}
                {editingPreferenceWarning && <p className="micro warning">{editingPreferenceWarning}</p>}
              </section>
            )}
            <section>
              <h2>Обновление</h2>
              <label className="checkbox">
                <input type="checkbox" aria-label="Автообновление каждые 60 секунд"
                  checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
                Обновлять автоматически раз в минуту
              </label>
              <p className="micro" role="status">{updateStatus}</p>
              {(patientsError || errors > 0) && (
                <button className="secondary" disabled={pending || refreshingAll}
                  onClick={() => void refreshDepartment()}>Повторить обновление</button>
              )}
            </section>
            {appearanceSetting}
          </article>
        ) : tab === "settings" ? (
          <>
            <div className="page-title">
              <h1>Настройки</h1>
              <span className="read-badge">
                v0.5.1 · {writeEnabled ? "Редактирование" : "Просмотр"}
              </span>
            </div>
            {appearanceSetting}
            <section className="panel">
              <h2>Отделение</h2>
              {selectors}
              {preferenceWarning && (
                <p className="micro warning">{preferenceWarning}</p>
              )}
            </section>
            <section className="panel">
              <h2>Подключение</h2>
              <p>{desktopViewport || source.stand ? connectionLabel : source.demo ? "Локальное демо" : "Подключено"}</p>
              {source.stand ? (
                <p className="micro">Открытая вкладка сохраняет доступ до выхода, отзыва или истечения приглашённого сеанса.</p>
              ) : desktopViewport ? (
                <p className="micro">{source.demo ? "Учебный сеанс. Данные демонстрационные." : "Текущий сеанс CleverVet. При истечении доступа потребуется повторный вход."}</p>
              ) : <p className="micro">
                Токен сохраняется в хранилище Test2 до выхода или истечения.{" "}
                {source.demo
                  ? "API не используется."
                  : "Ошибки 401 завершают сеанс; 403 означает запрет доступа."}
              </p>}
              <p className="micro">
                Пациенты:{" "}
                {patientsTime
                  ? formatStamp(patientsTime, zone)
                  : "нет полученного ответа"}
                . Активных карт: {active.length}. Статус неизвестен:{" "}
                {unknownPatients.length}.
              </p>
              <p className="micro">
                Назначения: готово {finished - errors} / {active.length}, ошибок{" "}
                {errors}, незавершённых {active.length - finished}.
                {!source.stand && " Не все endpoints CORS проверены до реального запроса."}
              </p>
              <button className="secondary full" onClick={onLogout}>
                Выйти и очистить данные
              </button>
            </section>
            {source.results && (
              <section className="panel">
                <h2>Отметки выполнения</h2>
                {editingControl}
                <p className="micro">
                  {source.demo
                    ? "Только вымышленные данные; изменения остаются в памяти демо."
                    : "Изменения назначений, отметок и выписка требуют подтверждения. Права доступа проверяются сервером."}
                </p>
                {editingPreferenceWarning && (
                  <p className="micro warning">{editingPreferenceWarning}</p>
                )}
                <p className="micro">
                  По умолчанию включено. Ваш выбор сохраняется в этом браузере;
                  токен и медицинские данные не сохраняются.
                </p>
              </section>
            )}
            <section className="panel">
              <h2>Обновление</h2>
              <label className="checkbox">
                <input
                  aria-label="Автообновление каждые 60 секунд"
                  type="checkbox"
                  checked={autoRefresh}
                  onChange={(e) => setAutoRefresh(e.target.checked)}
                />
                Автообновление каждые 60 секунд
              </label>
              <p className="micro">
                По умолчанию выключено. Только GET, очередь до 3 запросов, без
                наложения циклов. В скрытой вкладке опрос приостанавливается.
              </p>
              <p className="micro">
                Последнее полное успешное обновление:{" "}
                {lastSuccess
                  ? formatStamp(lastSuccess, zone)
                  : "ещё не завершено"}
              </p>
              {patientsError && <ErrorBox message={patientsError} />}
            </section>
            <ScheduleDiagnostics
              snapshot={snapshot}
              demo={source.demo}
              zone={zone}
            />
            <section className="panel">
              <h2>Время и интервал</h2>
              {timeControls}
              {intervalControls}
            </section>
            <section className="panel">
              <h2>Диагностика</h2>
              <label className="checkbox">
                <input
                  type="checkbox"
                  aria-label="Технические детали назначений"
                  checked={detailDiagnostics}
                  onChange={(e) => setDetailDiagnostics(e.target.checked)}
                />
                Технические детали назначений
              </label>
              <p className="micro">
                Расписание создаётся только по подтверждённым правилам
                scheduleEngine, внутри действующей редакции и листа. Нет отметки
                ≠ подтверждённое невыполнение. Неоднозначные исторические записи
                доступны в сетке и деталях.
              </p>
              <p className="micro">
                Рабочая лента сгруппирована по времени и пациентам, без
                пагинации. Длинные раскрытые списки и сетка виртуализированы.
                Переключения и прокрутка не создают запросов.
              </p>
              <p className="micro">
                Данные лент сохраняются в RAM выбранного отделения до ручного
                обновления/смены отделения/выхода. Время получения не
                обновляется при переключении.
              </p>
              {active
                .filter((p) => patientPeriodWarnings(p, period).length > 0)
                .map((p) => (
                  <p className="notice micro" key={p.cardId}>
                    {p.name}: {patientPeriodWarnings(p, period).join(" ")}
                  </p>
                ))}
              <p className="micro">
                Предупреждений о редакциях: {diagnostics.length}
              </p>
              <p className="micro">
                Расписание требует уточнения: {scheduleDiagnostics.length}{" "}
                цепочек (все категории).
              </p>
              {scheduleDiagnostics.slice(0, 50).map((d, i) => (
                <p className="micro warning" key={`schedule-${i}`}>
                  {d.patient}: {d.name} — {d.reasons.join(" ")}
                </p>
              ))}
              {scheduleDiagnostics.length > 50 && (
                <p className="micro">
                  Здесь первые 50 цепочек; остальные доступны в разделе
                  уточнения ленты.
                </p>
              )}
              {diagnostics.slice(0, 50).map((d, i) => (
                <p key={`${d.card}-${i}`} className="micro warning">
                  {patients.find((p) => p.cardId === d.card)?.name}: {d.name} —{" "}
                  {d.message}
                </p>
              ))}
              {diagnostics.length > 50 && (
                <p className="micro">
                  Здесь показаны первые 50 предупреждений. Остальные доступны в
                  деталях назначений.
                </p>
              )}
              {patients
                .filter((p) => snapshot.get(p.cardId)?.phase === "error")
                .map((p) => (
                  <div key={p.cardId} className="diagnostic-patient">
                    <b>{p.name}</b>
                    <ErrorBox message={snapshot.get(p.cardId)!.error} />
                    <button
                      className="secondary full"
                      onClick={() => void store.request(p.cardId, true, true)}
                    >
                      Диагностика: 6 GET по категориям
                    </button>
                  </div>
                ))}
            </section>
          </>
        ) : tab === "patients" && !selected ? (
          <>
            {localMobile && <h1 className="ward-sr">Пациенты</h1>}
            <div className="patient-home-header">
              <div className="patient-home-brand"><span className="patient-home-paw" aria-hidden="true"><svg viewBox="0 0 48 48" width="34" height="34" fill="currentColor"><ellipse cx="24" cy="31" rx="12" ry="9"/><ellipse cx="10" cy="19" rx="5" ry="7" transform="rotate(-25 10 19)"/><ellipse cx="19" cy="12" rx="5" ry="7"/><ellipse cx="30" cy="12" rx="5" ry="7"/><ellipse cx="39" cy="19" rx="5" ry="7" transform="rotate(25 39 19)"/></svg></span><span><b>CleverVet Mobile</b><small>СТАЦИОНАР</small></span></div>
              <div className="patient-home-actions">
                <span className="patient-count" aria-label={`Пациентов: ${patientsLoading || patientsError || !departmentId ? "данные недоступны" : active.length}`}>{patientsLoading || patientsError || !departmentId ? "…" : active.length}</span>
                {source.entities && branch && departmentId && <button type="button" className="patient-header-button" aria-label="Добавить пациента" disabled={!writeEnabled || patientsLoading || refreshingAll} onClick={() => { dischargingRef.current = true; setPatientEntity({}); }}>+</button>}
                <button type="button" className="patient-refresh" aria-busy={refreshingAll} disabled={patientSchedulesInFlight || patientsLoading || refreshingAll || !departmentId} onClick={() => void refreshDepartment(true)} aria-label="Обновить пациентов" title="Обновить пациентов">{refreshingAll ? "…" : "↻"}</button>
              </div>
            </div>
            {unknownPatients.length > 0 && (
              <label className="notice checkbox">
                <input
                  type="checkbox"
                  checked={unknown}
                  onChange={(e) => setUnknown(e.target.checked)}
                />
                Показать карты с неподтверждённым статусом (
                {unknownPatients.length})
              </label>
            )}
            <div className="patient-list">
              {visible.map((p) => {
                const meta = [p.species && "species", (p.gender === "MALE" || p.gender === "FEMALE") && "gender", p.weight && "weight"].filter(Boolean);
                return (
                  <article className="patient-tile" key={p.id}>
                    <button
                      type="button"
                      className="patient-card"
                      aria-label={`Открыть карту пациента ${p.name}`}
                      onClick={() => openPatient(p)}
                    >
                      <span className="patient-card-photo">
                        <PatientPhoto patient={p} demo={source.demo} />
                      </span>
                      <span className="patient-card-body">
                        <strong className="patient-card-name">{p.name}</strong>
                        <span className="patient-card-meta">
                          {meta.length ? meta.map((part, i) => <span className="patient-meta-part" key={String(part)}>{i > 0 && <span className="patient-separator" aria-hidden="true">·</span>}{part === "gender" ? <span className="patient-gender-icon" role="img" aria-label={p.gender === "MALE" ? "Самец" : "Самка"}>{p.gender === "MALE" ? <MaleIcon /> : <FemaleIcon />}</span> : <span>{part === "species" ? p.species : `${p.weight} кг`}</span>}</span>) : "Данные не указаны"}
                        </span>
                        <span
                          className={`patient-card-diagnosis${p.diagnoses ? "" : " is-empty"}`}
                        >
                          {p.diagnoses}
                        </span>
                        <span className="patient-card-severity">
                          <SeverityBadge value={p.severity} />
                        </span>
                        {patientCounters(p)}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="patient-card-menu"
                      aria-label={`Действия с пациентом ${p.name}`}
                      onClick={() => openPatient(p, true)}
                    >
                      •••
                    </button>
                  </article>
                );
              })}
            </div>
            {!patientsLoading &&
              !patientsError &&
              departmentId &&
              !visible.length && (
                <p className="empty">
                  Нет пациентов с подтверждёнными активными картами.
                </p>
              )}
          </>
        ) : selected && tab === "patients" ? (
          <>
            <PatientHero patient={selected} demo={source.demo} showActions={patientActionsOpen}
              received={selectedData?.receivedAt ? formatStamp(selectedData.receivedAt, zone) : undefined}
              status={<span className="ward-sync" data-stale={!selectedData?.receivedAt || selectedData.phase !== "ready"}>
                {source.demo ? "Демо · " : "Получено · "}{selectedData?.receivedAt ? formatTime(selectedData.receivedAt, zone) : "—"}
              </span>}
              onBack={() => changeTab("patients")}
              onPhotoEdit={writeEnabled ? () => setPhotoPatient(selected) : undefined}
              onRefresh={() => void store.request(selected.cardId, true)}
              refreshing={selectedData?.phase === "queued" || selectedData?.phase === "loading"}
              belongings={<>            {source.entities && (
              <BelongingsPanel
                key={selected.id}
                patientId={selected.id}
                service={source.entities}
                enabled={writeEnabled}
                zone={zone}
                onExpire={() => expire.current()}
              />
            )}
</>}>
            {source.discharge && cardState(selected) === "active" && (
              <details
                className="patient-actions"
                open={patientActionsOpen}
                onToggle={(event) =>
                  setPatientActionsOpen(event.currentTarget.open)
                }
              >
                <summary>Действия с пациентом</summary>
                <p className="micro">
                  Завершение лечения выполняется отдельно от отметок назначений.
                </p>
                <button
                  className="secondary danger-text"
                  disabled={
                    !writeEnabled ||
                    patientsLoading ||
                    refreshingAll ||
                    !!editing
                  }
                  onClick={() => {
                    dischargingRef.current = true;
                    setDischarging(selected);
                    setWriteNotice("");
                  }}
                >
                  Завершить лечение
                </button>
                {source.transfer && (
                  <button
                    className="secondary"
                    disabled={
                      !canTransfer ||
                      patientsLoading ||
                      refreshingAll ||
                      !!editing
                    }
                    onClick={() => {
                      dischargingRef.current = true;
                      if (canTransfer) setMoving(selected);
                      setWriteNotice("");
                    }}
                  >
                    Перевести в другое отделение
                  </button>
                )}
                {source.entities && (
                  <button
                    className="quiet small danger-text"
                    disabled={
                      !writeEnabled ||
                      patientsLoading ||
                      refreshingAll ||
                      !!editing
                    }
                    onClick={() => {
                      dischargingRef.current = true;
                      setPatientEntity({ patient: selected });
                    }}
                  >
                    Удалить пациента
                  </button>
                )}
                {allowWrite && !writeEnabled && (
                  <p className="micro">
                    Редактирование отключено в настройках.
                  </p>
                )}
              </details>
            )}
            </PatientHero>
            {periodBar}
            {(!selectedData?.hasData && selectedData?.phase !== "ready" || !period && mode === "grid") && categoryMenu()}
            <DataState
              data={selectedData}
              onRetry={() => void store.request(selected.cardId, true)}
            />
            {selectedData &&
              (selectedData.hasData || selectedData.phase === "ready") && (
                <>
                  {mode === "feed" ? (
                    <WorkBoard
                      individual
                      view={patientTime}
                      setView={setPatientTime}
                      renderFilters={categoryMenu}
                      patients={individualPatients}
                      snapshot={snapshot}
                      period={period}
                      zone={zone}
                      now={now}
                      category={category}
                      demo={source.demo}
                      history={history}
                      expanded={expanded}
                      setExpanded={setExpanded}
                      onSelect={select}
                      onOpenPatient={openPatient}
                      onRetry={(card) => void store.request(card, true)}
                    />
                  ) : period ? (
                    <Grid
                      readOnly={!allowWrite}
                      category={category}
                      onCreate={source.prescriptions && writeEnabled && !editing ? (type) => {
                        dischargingRef.current = true;
                        setPrescriptionEdit({patient: selected, action: "create", type});
                        setWriteNotice("");
                      } : undefined}
                      controls={{ patient: selected, categories, onCategoryChange: setCategory }}
                      key={period.key}
                      indexes={selectedData.indexes.filter(
                        (i) =>
                          category === "ALL" || i.chain.type === category,
                      )}
                      start={period.start}
                      end={period.end}
                      zone={zone}
                      now={now}
                      onSelect={selectGrid}
                    />
                  ) : (
                    <p className="notice">{intervalNotice}</p>
                  )}
                </>
              )}
          </>
        ) : (
          <>
            <div className="general-feed-heading">
              <h1><WardIcon name="patients" size={24}/>Общая лента</h1>
              <span className="ward-sync" role="status" data-stale={!lastSuccess || !complete || errors > 0 || refreshingAll}>
                {source.demo ? "Демо · " : ""}{feedSyncText}
              </span>
              {desktopViewport && refreshFeed}
              <WardMenu className="ward-controls" label="Режим ленты и обновление" title="⋯">
                <p className="micro">{branch?.name} · {branch?.departments.find(d => d.id === departmentId)?.name}</p>
                {source.demo && <p className="micro">ДЕМО · Вымышленные данные · без запросов к API</p>}
                {viewFilter}
                <p className="refresh-status">
                  {lastSuccess ? `Успешное обновление: ${formatStamp(lastSuccess, zone)}` : "Получение данных…"}
                  {autoRefresh ? " · авто 60 с" : ""}
                </p>
                {!desktopViewport && refreshFeed}
              </WardMenu>
            </div>
            {periodBar}
            {(!active.length || confirmedNoOrders) && generalFilters()}
            {desktopViewport && unknownPatients.length > 0 && (
              <p className="schedule-alert" role="status">Не включены в ленту карты с неподтверждённым статусом: {unknownPatients.length}.</p>
            )}
            {patientsError && (
              <p className="schedule-alert" role="status">
                Список пациентов не обновлён. Отображаются ранее полученные
                данные; рабочий список может быть неполным.
              </p>
            )}
            {!!active.length && (!complete || errors > 0) && (
              <div className="load-progress" role="status" aria-live="polite">
                <progress
                  max={active.length}
                  value={finished}
                  aria-label="Прогресс загрузки пациентов"
                />
                <span>
                  {!complete
                    ? `Загрузка: ${finished} / ${active.length}`
                    : errors
                      ? `Завершено: ${finished} / ${active.length} · Ошибок: ${errors}`
                      : `Загружено: ${finished} / ${active.length}`}
                </span>
              </div>
            )}
            {confirmedNoOrders && (
              <section className="panel desktop-feed-empty" role="status">
                <h2>Активных назначений нет</h2>
                <p>{active.length
                  ? "Проверены все активные карты выбранного отделения. В выбранной смене назначений нет. Если список изменился, нажмите «Обновить»."
                  : "В выбранном отделении нет активных карт. Если список изменился, нажмите «Обновить»."}</p>
              </section>
            )}
            {!confirmedNoOrders && !patientsLoading &&
              !patientsError &&
              departmentId &&
              !active.length && (
                <p className="empty">
                  Нет пациентов с подтверждёнными активными картами.
                </p>
              )}
            {active.length > 0 && !confirmedNoOrders && (
              <WorkBoard
                compact
                view={departmentTime}
                setView={setDepartmentTime}
                renderFilters={generalFilters}
                summary={period && (
                  <HourlyOverview
                    open={overviewOpen}
                    onToggle={setOverviewOpen}
                    patients={active}
                    schedules={patientSchedules}
                    snapshot={snapshot}
                    period={period}
                    zone={zone}
                    now={now}
                    onPatient={(p) => {
                      openPatient(p);
                      if (desktopViewport) setDesktopGridOpen(true);
                      else setMode("grid");
                    }}
                  />
                )}
                patients={active}
                snapshot={snapshot}
                period={period}
                zone={zone}
                now={now}
                category={category}
                demo={source.demo}
                history={history}
                expanded={expanded}
                setExpanded={setExpanded}
                onSelect={select}
                onOpenPatient={openPatient}
                onRetry={(card) => void store.request(card, true)}
              />
            )}

          </>
        )}
        {tab !== "settings" && tab !== "archive" && patientsLoading && (
          <Loader text="Загрузка пациентов отделения…" />
        )}
        {tab !== "settings" && tab !== "archive" && patientsError && (
          <>
            <ErrorBox message={patientsError} />
            <button
              className="secondary full"
              onClick={() => setPatientsRefresh((n) => n + 1)}
            >
              Повторить загрузку пациентов
            </button>
          </>
        )}
        {tab !== "settings" &&
          tab !== "archive" &&
          (!branch || !departmentId) && (
            <p className="notice">
              Выберите филиал с отделениями в разделе «Настройки».
            </p>
          )}
      </main>}
      {!desktopViewport && <WardNavigation tab={tab} onTab={changeTab} warnings={warningCount}
        cardView={cardOpen ? mode === "grid" ? "grid" : history ? "history" : "feed" : null}
        onView={view => {
          setMode(view === "grid" ? "grid" : "feed");
          setHistory(view === "history");
        }}
        canAdd={!!source.prescriptions && writeEnabled && !!selectedData?.hasData && !editing}
        onAdd={() => {
          if (!selected || !source.prescriptions) return;
          dischargingRef.current = true;
          setPrescriptionEdit({ patient: selected, action: "create" });
          setWriteNotice("");
        }}
      />}
      {desktopGrid}
      {photoPatient && writeEnabled && (
        <PatientPhotoDialog
          patient={photoPatient}
          onClose={() => setPhotoPatient(null)}
          upload={source.uploadPhoto && branch && departmentId ? (id, jpeg) => source.uploadPhoto!(id, jpeg, branch.id, departmentId) : undefined}
          onReconciled={(observed) => {
            const photo = observed ?? "";
            setPatients(old => old.map(patient => patient.id === photoPatient.id ? { ...patient, photo } : patient));
            setSelected(old => old?.id === photoPatient.id ? { ...old, photo } : old);
            setPhotoPatient(old => old?.id === photoPatient.id ? { ...old, photo } : old);
          }}
          onSaved={(photo) => {
            setPatients(old => old.map(patient => patient.id === photoPatient.id ? { ...patient, photo } : patient));
            setSelected(old => old?.id === photoPatient.id ? { ...old, photo } : old);
            setPhotoPatient(null);
            setWriteNotice("Фотография сохранена");
          }}
        />
      )}
      {prescriptionEdit && source.prescriptions && writeEnabled && (
        <PrescriptionDialog
          patient={prescriptionEdit.patient}
          chain={prescriptionEdit.chain}
          action={prescriptionEdit.action}
          initialType={prescriptionEdit.type}
          zone={zone}
          service={source.prescriptions}
          onClose={() => {
            setPrescriptionEdit(null);
            dischargingRef.current = false;
          }}
          onExpire={() => expire.current()}
          onSnapshot={(chains) => {
            store.acceptVerified(prescriptionEdit.patient.cardId, chains);
            setNow(Date.now());
          }}
          onSaved={(receipt) => {
            store.acceptVerified(receipt.patient.cardId, receipt.chains);
            setNow(Date.now());
            setPrescriptionEdit(null);
            dischargingRef.current = false;
            setWriteNotice("Назначение сохранено");
          }}
        />
      )}
      {editing && source.results && writeEnabled && (
        <ResultEditor
          demo={source.demo}
          initial={editing.target}
          defaultPaintColor={editing.defaultPaintColor}
          chain={editing.chain}
          writer={source.results}
          onClose={() => setEditing(null)}
          onExpire={(message) => expire.current(message)}
          onRefresh={() => store.request(editing.target.patient.cardId, true)}
          onSaved={(receipt) => {
            setNow(Date.now());
            store.acceptVerified(receipt.patient.cardId, receipt.chains);
            setPatients((old) =>
              old.map((p) =>
                p.cardId === receipt.patient.cardId ? receipt.patient : p,
              ),
            );
            setSelected((old) =>
              old?.cardId === receipt.patient.cardId ? receipt.patient : old,
            );
            setEditing(null);
            setWriteNotice("Статус сохранён");
          }}
        />
      )}
      {discharging && source.discharge && writeEnabled && (
        <DischargeDialog
          patient={discharging}
          department={[
            branch?.name,
            branch?.departments.find((d) => d.id === departmentId)?.name,
          ]
            .filter(Boolean)
            .join(" · ")}
          discharger={source.discharge}
          demo={source.demo}
          onClose={() => {
            setDischarging(null);
            dischargingRef.current = false;
          }}
          onExpire={(message) => expire.current(message)}
          onSaved={(receipt) => {
            setPatients(receipt.patients);
            setPatientsTime(Date.now());
            store.prune(new Set(receipt.patients.map((p) => p.cardId)));
            setSelected(null);
            setSelection(null);
            setDischarging(null);
            dischargingRef.current = false;
            setWriteNotice("Лечение завершено");
          }}
        />
      )}
      {writeEnabled && moving && movingOrigin && movingBranch &&
        sameLocation(movingOrigin, { branchId: branch?.id ?? "", departmentId }) && (
        <TransferDialog
          patient={moving}
          current={movingOrigin}
          currentLabel={[
            movingBranch.name,
            movingBranch.departments.find((d) => d.id === movingOrigin.departmentId)?.name,
          ]
            .filter(Boolean)
            .join(" · ")}
          source={source}
          onClose={() => {
            setMoving(null);
            dischargingRef.current = false;
          }}
          onExpire={(message) => expire.current(message)}
          onSaved={(receipt) => {
            onTransferred(receipt);
          }}
        />
      )}
      {patientEntity && source.entities && branch && writeEnabled && (
        <PatientEntityDialog
          service={source.entities}
          patient={patientEntity.patient}
          branch={branch}
          location={{ branchId: branch.id, departmentId }}
          zone={zone}
          onClose={() => {
            setPatientEntity(null);
            dischargingRef.current = false;
          }}
          onExpire={() => expire.current()}
          onCreated={(receipt) => {
            setPatients(receipt.patients);
            setPatientsTime(Date.now());
            setPatientEntity(null);
            dischargingRef.current = false;
            setWriteNotice("Пациент создан");
            openPatient(receipt.patient);
          }}
          onRemoved={(data) => {
            setPatients(data);
            setPatientsTime(Date.now());
            store.prune(new Set(data.map((p) => p.cardId)));
            setSelected(null);
            setSelection(null);
            setPatientEntity(null);
            dischargingRef.current = false;
            setWriteNotice("Пациент удалён");
          }}
        />
      )}
      {selection && (
        <Details
          demo={source.demo}
          selection={selection}
          diagnostic={detailDiagnostics}
          zone={zone}
          onClose={() => setSelection(null)}
          onManage={
            writeEnabled &&
            source.prescriptions &&
            selection.patient &&
            CATEGORIES.includes(selection.index.chain.type as import("./model").Category)
              ? (action) => {
                  dischargingRef.current = true;
                  setPrescriptionEdit({
                    patient: selection.patient!,
                    chain: selection.index.chain,
                    action,
                  });
                  setSelection(null);
                  setWriteNotice("");
                }
              : undefined
          }
          onEdit={
            writeEnabled && selection.patient && source.results
              ? (revision, at, existing) => {
                  setEditing({
                    target: {
                      patient: selection.patient!,
                      chainId: selection.index.chain.id,
                      revision,
                      at,
                      zone,
                      existing,
                      chain: selection.index.chain,
                    },
                    chain: selection.index.chain,
                    defaultPaintColor: (selection.gridCell || selection.scheduled === true) &&
                      !existing && hasScheduledTaskOn(revision, at, zone)
                      ? revision.color
                      : undefined,
                  });
                  setSelection(null);
                  setWriteNotice("");
                }
              : undefined
          }
        />
      )}
    </>
  );
}
function DataState({
  data,
  onRetry,
}: {
  data?: CardData;
  onRetry: () => void;
}) {
  if (!data || (data.phase === "queued" && !data.hasData))
    return (
      <p className="group-pending" role="status">
        В очереди загрузки…
      </p>
    );
  if (data.phase === "loading")
    return data.hasData ? (
      <p className="refresh-status">Обновление…</p>
    ) : (
      <Loader text="Загрузка назначений…" />
    );
  if (data.phase === "error")
    return (
      <>
        <ErrorBox message={data.error} />
        <button className="secondary small" onClick={onRetry}>
          Повторить
        </button>
      </>
    );
  return null;
}
