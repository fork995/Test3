import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Branch, Patient } from "./model";
import { cardState } from "./model";
import type { CardData } from "./store";
import { PatientPhoto } from "./PatientPhoto";

export type WorkspaceTab = "patients" | "general" | "archive" | "settings";

type PatientTab = "overview" | "prescriptions" | "history" | "photos";

const patientTabs: { value: PatientTab; label: string }[] = [
  { value: "overview", label: "Обзор" },
  { value: "prescriptions", label: "Назначения" },
  { value: "history", label: "История" },
  { value: "photos", label: "Фотографии" },
];

function statusLabel(patient: Patient) {
  if (cardState(patient) === "active") return "Активна";
  if (cardState(patient) === "inactive") return "Неактивна";
  return patient.cardStatus || "Не подтверждён";
}

function genderLabel(value: string) {
  return value === "MALE" ? "Самец" : value === "FEMALE" ? "Самка" : value;
}

function DesktopSidebar({
  tab,
  branches,
  branch,
  departmentId,
  selectors,
  onTab,
  onLogout,
}: {
  tab: WorkspaceTab;
  branches: Branch[];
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
        <span className="desktop-brand-copy">
          <strong>CleverVet</strong>
          <small>Test3 · стационар</small>
        </span>
      </div>
      <nav className="desktop-nav" aria-label="Основная навигация">
        {navigation.map((item) => (
          <button
            type="button"
            key={item.value}
            className={tab === item.value ? "active" : ""}
            aria-current={tab === item.value ? "page" : undefined}
            onClick={() => onTab(item.value)}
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
                <strong>Сеанс подключён</strong>
                <small>{branches.length ? "CleverVet API" : "Данные недоступны"}</small>
              </div>
            </div>
            <div className="desktop-context">
              <span>Филиал</span>
              <strong>{branch?.name || "Не выбран"}</strong>
              <span>Отделение</span>
              <strong>{department?.name || "Не выбрано"}</strong>
            </div>
            <div className="desktop-sidebar-selectors">{selectors}</div>
          </>
        )}
        <button
          type="button"
          className="desktop-collapse"
          onClick={() => setCollapsed((value) => !value)}
          aria-label={collapsed ? "Развернуть меню" : "Свернуть меню"}
          title={collapsed ? "Развернуть меню" : "Свернуть меню"}
        >
          {collapsed ? "→" : "←"}
          {!collapsed && <span>Свернуть меню</span>}
        </button>
        {!collapsed && (
          <button type="button" className="desktop-logout" onClick={onLogout}>
            Выйти и очистить данные
          </button>
        )}
      </div>
    </aside>
  );
}

function DesktopPatientList({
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
}: {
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
          <p className="desktop-eyebrow">Стационар</p>
          <h1>Пациенты</h1>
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
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Поиск по кличке, владельцу или ID" />
        </label>
        <label>
          <span>Статус</span>
          <select value={status} onChange={(event) => {
            const value = event.target.value as typeof status;
            setStatus(value);
            if (value === "unknown" && !showUnknown) onShowUnknown(true);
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
          <input type="checkbox" checked={showUnknown} onChange={(event) => onShowUnknown(event.target.checked)} />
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
                <th scope="col">Отделение</th>
                <th scope="col">Статус</th>
                <th scope="col">Карта</th>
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
                        <small>{[patient.species, genderLabel(patient.gender), patient.id].filter(Boolean).join(" · ") || "Данные не указаны"}</small>
                      </span>
                    </span>
                  </td>
                  <td>{patient.hospital || "Текущее отделение"}</td>
                  <td><span className={`desktop-status desktop-status-${cardState(patient)}`}>{statusLabel(patient)}</span></td>
                  <td>{patient.cardId || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="desktop-table-note">Показаны данные текущего отделения. Постраничная загрузка API не предоставлена.</p>
    </section>
  );
}

export function DesktopWorkspace({
  tab,
  branches,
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
}: {
  tab: WorkspaceTab;
  branches: Branch[];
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
  patientContent: Record<PatientTab, ReactNode>;
}) {
  const [patientTab, setPatientTab] = useState<PatientTab>("overview");
  useEffect(() => setPatientTab("overview"), [selected?.cardId]);
  return (
    <div className={`desktop-shell${tab === "patients" ? " desktop-shell-patients" : " desktop-shell-nav-only"}`}>
      <DesktopSidebar
        tab={tab}
        branches={branches}
        branch={branch}
        departmentId={departmentId}
        selectors={selectors}
        onTab={onTab}
        onLogout={onLogout}
      />
      {tab === "patients" && (
        <main className={`desktop-patient-layout${selected ? " desktop-has-selection" : ""}`}>
          <DesktopPatientList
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
                      <p>{[selected.species, genderLabel(selected.gender), selected.weight ? `${selected.weight} кг` : "", selected.cage ? `Клетка ${selected.cage}` : ""].filter(Boolean).join(" · ") || "Данные не указаны"}</p>
                    </div>
                  </div>
                  <div className="desktop-card-badges">
                    <span className={`desktop-status desktop-status-${cardState(selected)}`}>{statusLabel(selected)}</span>
                    <small>Карта: {selected.cardId || "—"}</small>
                  </div>
                </header>
                <div className="desktop-card-context">
                  <span>{selected.hospital || "Текущее отделение"}</span>
                  <span>{branch?.name || "Филиал не выбран"}</span>
                  {selectedData?.phase === "error" && <span className="desktop-inline-warning">Ошибка загрузки назначений</span>}
                </div>
                <nav className="desktop-card-tabs" aria-label="Разделы карточки пациента">
                  {patientTabs.map((item) => (
                    <button type="button" key={item.value} className={patientTab === item.value ? "active" : ""} aria-current={patientTab === item.value ? "page" : undefined} onClick={() => setPatientTab(item.value)}>
                      {item.label}
                    </button>
                  ))}
                </nav>
                <div className="desktop-card-content">{patientContent[patientTab]}</div>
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
