import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Branch, Patient } from "./model";
import { cardState } from "./model";
import type { CardData } from "./store";
import { PatientPhoto } from "./PatientPhoto";
import { severityLabel } from "./patientPresentation";

export type WorkspaceTab = "patients" | "general" | "archive" | "settings";

type PatientTab = "overview" | "prescriptions" | "measurements" | "history" | "photos";

const patientTabs: { value: PatientTab; label: string }[] = [
  { value: "overview", label: "Общее" },
  { value: "prescriptions", label: "Назначения" },
  { value: "measurements", label: "Измерения" },
  { value: "photos", label: "Фотографии" },
  { value: "history", label: "История" },
];

function statusLabel(patient: Patient) {
  if (cardState(patient) === "active") return "Активна";
  if (cardState(patient) === "inactive") return "Неактивна";
  return "Не подтверждён";
}

// Do not leak backend enum names into the ward list. Free-text labels are preserved.
function publicLabel(value: string) {
  return /^[A-Z][A-Z_0-9]*$/.test(value) ? "" : value;
}
function genderLabel(value: string) {
  return value.toUpperCase() === "MALE" ? "Самец" : value.toUpperCase() === "FEMALE" ? "Самка" : publicLabel(value);
}
function speciesLabel(value: string) {
  return value.toUpperCase() === "CAT" ? "Кошка" : value.toUpperCase() === "DOG" ? "Собака" : publicLabel(value);
}
function patientFacts(patient: Patient) {
  return [speciesLabel(patient.species), genderLabel(patient.gender), patient.weight ? `${patient.weight} кг` : ""].filter(Boolean);
}
function ageLabel(age: Patient["age"]) {
  if (!age) return "Возраст не указан";
  const parts = [age.years && `${age.years} г.`, age.months && `${age.months} мес.`, age.days && `${age.days} дн.`].filter(Boolean);
  return `Возраст: ${parts.join(" ") || "0 дн."}`;
}
function departmentHeading(name?: string) {
  const clean = name?.trim();
  if (!clean) return "Отделение не выбрано";
  const titled = clean.charAt(0).toLocaleUpperCase("ru") + clean.slice(1);
  return /(?:ое|ее)$/iu.test(titled) && !/отделени/iu.test(titled) ? `${titled} отделение` : titled;
}
function CardNumber({ value }: { value: string }) {
  const [notice, setNotice] = useState("");
  if (!value) return null;
  return (
    <details className="desktop-card-number">
      <summary>Номер карты</summary>
      <code>{value}</code>
      <button type="button" className="secondary" onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setNotice("Номер скопирован");
        } catch {
          setNotice("Выделите номер и скопируйте вручную");
        }
      }}>Скопировать номер</button>
      {notice && <small role="status">{notice}</small>}
    </details>
  );
}

function DesktopSidebar({
  tab,
  connectionLabel,
  branch,
  departmentId,
  selectors,
  onTab,
  onLogout,
}: {
  tab: WorkspaceTab;
  connectionLabel: string;
  branch?: Branch;
  departmentId: string;
  selectors: ReactNode;
  onTab: (tab: WorkspaceTab) => void;
  onLogout: () => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const department = branch?.departments.find((item) => item.id === departmentId);
  const navigation: { value: WorkspaceTab; label: string; icon: string }[] = [
    { value: "patients", label: "Пациенты", icon: "◉" },
    { value: "general", label: "Общая лента", icon: "☷" },
    { value: "archive", label: "Архив", icon: "▣" },
    { value: "settings", label: "Настройки", icon: "⚙" },
  ];
  return (
    <aside className={`desktop-sidebar${collapsed ? " is-collapsed" : ""}`}>
      <div className="desktop-brand">
        <span className="desktop-brand-mark" aria-hidden="true">CV</span>
        {!collapsed && (
          <span className="desktop-brand-copy">
            <strong>CleverVet</strong>
            <small>{import.meta.env.LOCAL_BUILD
              ? import.meta.env.STAND_BUILD ? "Учебное отделение" : "Mobile · стационар"
              : "Test3 · стационар"}</small>
          </span>
        )}
      </div>
      <nav className="desktop-nav" aria-label="Основная навигация">
        {navigation.map((item) => (
          <button
            type="button"
            key={item.value}
            className={tab === item.value ? "active" : ""}
            aria-current={tab === item.value ? "page" : undefined}
            onClick={() => onTab(item.value)}
            aria-label={item.label}
            title={collapsed ? item.label : undefined}
          >
            <span aria-hidden="true">{item.icon}</span>
            <span>{item.label}</span>
          </button>
        ))}
      </nav>
      <div className="desktop-sidebar-bottom">
        {!collapsed && (
          <>
            <div className="desktop-session-card">
              <span className="desktop-session-dot" aria-hidden="true" />
              <div>
                <strong>Подключение</strong>
                <small>{connectionLabel}</small>
              </div>
            </div>
            <div className="desktop-context">
              <span>Филиал</span>
              <strong>{branch?.name || "Не выбран"}</strong>
              <span>Отделение</span>
              <strong>{department?.name || "Не выбрано"}</strong>
            </div>
            {tab !== "settings" && <div className="desktop-sidebar-selectors">{selectors}</div>}
          </>
        )}
        <button
          type="button"
          className="desktop-collapse"
          onClick={() => setCollapsed((value) => !value)}
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Развернуть меню" : "Свернуть меню"}
          title={collapsed ? "Развернуть меню" : "Свернуть меню"}
        >
          <span aria-hidden="true">{collapsed ? "→" : "←"}</span>
          {!collapsed && <span>Свернуть меню</span>}
        </button>
        {!collapsed && (
          <button type="button" className="desktop-logout" onClick={onLogout}>
            {import.meta.env.LOCAL_BUILD && import.meta.env.STAND_BUILD ? "Выйти из демо" : "Выйти и очистить данные"}
          </button>
        )}
      </div>
    </aside>
  );
}

function DesktopPatientList({
  departmentName,
  patients,
  visible,
  selected,
  loading,
  error,
  showUnknown,
  unknownCount,
  onShowUnknown,
  onSelect,
  onRefresh,
  refreshing,
  onAdd,
  canAdd,
  demo,
  patientCounters,
}: {
  departmentName?: string;
  patients: Patient[];
  visible: Patient[];
  selected: Patient | null;
  loading: boolean;
  error: string;
  showUnknown: boolean;
  unknownCount: number;
  onShowUnknown: (value: boolean) => void;
  onSelect: (patient: Patient) => void;
  onRefresh: () => void;
  refreshing: boolean;
  onAdd?: () => void;
  canAdd: boolean;
  demo: boolean;
  patientCounters?: (patient: Patient) => ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<"all" | "active" | "unknown">("active");
  const [sort, setSort] = useState<"name" | "species" | "status">("name");
  const rows = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return visible
      .filter((patient) => {
        const state = cardState(patient);
        if (status === "active" && state !== "active") return false;
        if (status === "unknown" && state !== "unknown") return false;
        if (
          needle &&
          ![patient.name, patient.ownerName, patient.id, patient.cardId]
            .filter(Boolean)
            .some((value) => value!.toLocaleLowerCase().includes(needle))
        )
          return false;
        return true;
      })
      .sort((a, b) => {
        const left = sort === "species" ? a.species : sort === "status" ? statusLabel(a) : a.name;
        const right = sort === "species" ? b.species : sort === "status" ? statusLabel(b) : b.name;
        return left.localeCompare(right, "ru");
      });
  }, [query, sort, status, visible]);

  return (
    <section className="desktop-patient-list" aria-label="Список пациентов">
      <header className="desktop-section-heading">
        <div>
          <p className="desktop-eyebrow">Пациенты</p>
          <h1>{departmentHeading(departmentName)}</h1>
          <p>{loading ? "Загрузка списка…" : `${rows.length} из ${patients.length} доступных карт`}</p>
        </div>
        <div className="desktop-heading-actions">
          {onAdd && (
            <button type="button" className="desktop-primary-button" disabled={!canAdd} onClick={onAdd}>
              + Пациент
            </button>
          )}
          <button type="button" className="desktop-icon-button" onClick={onRefresh} disabled={loading || refreshing} aria-label="Обновить список пациентов">
            {refreshing ? "…" : "↻"}
          </button>
        </div>
      </header>
      <div className="desktop-filters">
        <label className="desktop-search">
          <span aria-hidden="true">⌕</span>
          <input value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Поиск по кличке, владельцу или номеру" placeholder="Кличка, владелец или номер" />
        </label>
        <label>
          <span>Статус</span>
          <select value={status} onChange={(event) => {
            const value = event.target.value as typeof status;
            setStatus(value);
            if (value !== "active" && !showUnknown) onShowUnknown(true);
          }}>
            <option value="active">Активные</option>
            <option value="all">Все доступные</option>
            <option value="unknown">Неподтверждённые</option>
          </select>
        </label>
        <label>
          <span>Сортировка</span>
          <select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}>
            <option value="name">По кличке</option>
            <option value="species">По виду</option>
            <option value="status">По статусу</option>
          </select>
        </label>
      </div>
      {unknownCount > 0 && (
        <label className="desktop-unknown-toggle">
          <input type="checkbox" checked={showUnknown} onChange={(event) => {
            onShowUnknown(event.target.checked);
            setStatus(event.target.checked ? "all" : "active");
          }} />
          Показать карты с неподтверждённым статусом ({unknownCount})
        </label>
      )}
      {error ? (
        <p className="desktop-state desktop-state-error" role="alert">{error}</p>
      ) : loading ? (
        <p className="desktop-state" role="status">Получаем пациентов отделения…</p>
      ) : !rows.length ? (
        <p className="desktop-state">По заданным условиям пациенты не найдены.</p>
      ) : (
        <div className="desktop-table-wrap">
          <table className="desktop-patients-table">
            <thead>
              <tr>
                <th scope="col">Пациент</th>
                <th scope="col">Статус</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((patient) => (
                <tr
                  key={patient.cardId || patient.id}
                  className={selected?.cardId === patient.cardId ? "selected" : ""}
                  aria-selected={selected?.cardId === patient.cardId}
                  tabIndex={0}
                  onClick={() => onSelect(patient)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelect(patient);
                    }
                  }}
                >
                  <td>
                    <span className="desktop-patient-cell">
                      <PatientPhoto patient={patient} demo={demo} />
                      <span>
                        <strong>{patient.name}</strong>
                        <small>{patientFacts(patient).join(" · ") || "Данные не указаны"}</small>
                      </span>
                    </span>
                    {cardState(patient) === "active" && patientCounters?.(patient)}
                  </td>
                  <td>
                    <span className={`desktop-status desktop-status-${cardState(patient)}`}>{statusLabel(patient)}</span>
                    {publicLabel(severityLabel(patient.severity)) && <small className="desktop-patient-severity">{severityLabel(patient.severity)}</small>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function DesktopWorkspace({
  tab,
  connectionLabel = "Статус не подтверждён",
  branch,
  departmentId,
  selectors,
  onTab,
  onLogout,
  patients,
  visible,
  selected,
  selectedData,
  demo,
  loading,
  error,
  showUnknown,
  unknownCount,
  onShowUnknown,
  onSelect,
  onRefresh,
  refreshing,
  onAdd,
  canAdd,
  onClearSelection,
  patientContent,
  patientCounters,
}: {
  tab: WorkspaceTab;
  branches: Branch[];
  connectionLabel?: string;
  branch?: Branch;
  departmentId: string;
  selectors: ReactNode;
  onTab: (tab: WorkspaceTab) => void;
  onLogout: () => void;
  patients: Patient[];
  visible: Patient[];
  selected: Patient | null;
  selectedData?: CardData;
  demo: boolean;
  loading: boolean;
  error: string;
  showUnknown: boolean;
  unknownCount: number;
  onShowUnknown: (value: boolean) => void;
  onSelect: (patient: Patient) => void;
  onRefresh: () => void;
  refreshing: boolean;
  onAdd?: () => void;
  canAdd: boolean;
  onClearSelection: () => void;
  patientContent: Record<Exclude<PatientTab, "measurements">, ReactNode> & { measurements?: ReactNode };
  patientCounters?: (patient: Patient) => ReactNode;
}) {
  const [patientTab, setPatientTab] = useState<PatientTab>("overview");
  useEffect(() => setPatientTab("overview"), [selected?.cardId]);
  return (
    <div className={`desktop-shell${tab === "patients" ? " desktop-shell-patients" : " desktop-shell-nav-only"}`}>
      <DesktopSidebar
        tab={tab}
        connectionLabel={connectionLabel}
        branch={branch}
        departmentId={departmentId}
        selectors={selectors}
        onTab={onTab}
        onLogout={onLogout}
      />
      {tab === "patients" && (
        <main className={`desktop-patient-layout${selected ? " desktop-has-selection" : ""}`}>
          <DesktopPatientList
            departmentName={branch?.departments.find((item) => item.id === departmentId)?.name}
            patients={patients}
            visible={visible}
            selected={selected}
            loading={loading}
            error={error}
            showUnknown={showUnknown}
            unknownCount={unknownCount}
            onShowUnknown={onShowUnknown}
            onSelect={onSelect}
            onRefresh={onRefresh}
            refreshing={refreshing}
            onAdd={onAdd}
            canAdd={canAdd}
            demo={demo}
            patientCounters={patientCounters}
          />
          <section className="desktop-patient-card" aria-label="Карточка выбранного пациента">
            {selected ? (
              <>
                <header className="desktop-card-header">
                  <button type="button" className="desktop-card-back" onClick={onClearSelection}>← К списку</button>
                  <div className="desktop-card-patient">
                    <PatientPhoto patient={selected} demo={demo} large animalFallback />
                    <div>
                      <p className="desktop-eyebrow">Карточка пациента</p>
                      <h2>{selected.name}</h2>
                      <span className={`desktop-status desktop-status-${cardState(selected)}`}>{cardState(selected) === "unknown" ? "Статус карты не подтверждён" : `Карта: ${statusLabel(selected).toLocaleLowerCase("ru")}`}</span>
                      {publicLabel(severityLabel(selected.severity)) && <p className="desktop-clinical-status">{severityLabel(selected.severity)}</p>}
                      <p className="desktop-card-facts">{[speciesLabel(selected.species), genderLabel(selected.gender), ageLabel(selected.age), selected.weight ? `${selected.weight} кг` : "", selected.breed, selected.cage ? `Клетка ${selected.cage}` : ""].filter(Boolean).join(" · ") || "Сведения не указаны"}</p>
                    </div>
                  </div>
                </header>
                {selectedData?.phase === "error" && <p className="desktop-inline-warning" role="status">Ошибка загрузки назначений</p>}
                <nav className="desktop-card-tabs" aria-label="Разделы карточки пациента">
                  {patientTabs.filter((item) => item.value !== "measurements" || patientContent.measurements !== undefined).map((item) => (
                    <button type="button" key={item.value} className={patientTab === item.value ? "active" : ""} aria-current={patientTab === item.value ? "page" : undefined} onClick={() => setPatientTab(item.value)}>
                      {item.label}
                    </button>
                  ))}
                </nav>
                <div className="desktop-card-content">
                  {patientContent[patientTab]}
                  {patientTab === "overview" && <CardNumber key={selected.cardId} value={selected.cardId} />}
                </div>
              </>
            ) : (
              <div className="desktop-empty-selection">
                <span aria-hidden="true">✦</span>
                <h2>Выберите пациента</h2>
                <p>Откройте строку в таблице, чтобы посмотреть сведения, назначения и историю.</p>
              </div>
            )}
          </section>
        </main>
      )}
    </div>
  );
}
