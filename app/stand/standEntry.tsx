import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ApiError } from "../src/api";
import { useDesktopAppearance } from "../src/desktopAppearance";
import type { Branch } from "../src/model";
import { StandPhotos } from "../src/PatientPhoto";
import { createStandSource, standRequest, type StandSession } from "./standSource";
import { Workspace } from "../src/Workspace";
import "../src/style.css";
import "../src/desktop.css";
import "../src/test3.css";
import "../src/patientHero.css";
import "../src/ward.css";
import "../src/appointment.css";
import "../src/desktopSections.css";
import "../src/desktopTheme.css";
import "./stand.css";

const slot = "stand.tab.session.v1";
const root = document.getElementById("root")!;
const cleanMessage = "Для входа откройте новое приглашение.";
const invalidMessage = "Сессия истекла или была отозвана. Откройте новое приглашение.";

function takeInvite() {
  const hash = location.hash;
  if (!hash) return null;
  history.replaceState(null, "", location.pathname + location.search);
  return new URLSearchParams(hash.slice(1)).get("invite");
}

function storedToken() {
  try { return sessionStorage.getItem(slot); }
  catch { return null; }
}

type Active = ReturnType<typeof createStandSource> & { branches: Branch[] };

function Stand({ initialInvite }: { initialInvite: string | null }) {
  const desktop = useDesktopAppearance();
  const [invite, setInvite] = useState(initialInvite);
  const [active, setActive] = useState<Active | null>(null);
  const current = useRef<Active | null>(null);
  const operation = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(storedToken() ? "Проверяем доступ…" : cleanMessage);

  function reset(notice: string) {
    operation.current?.abort();
    current.current?.source.close();
    current.current = null;
    try { sessionStorage.removeItem(slot); } catch { /* Storage is unavailable. */ }
    setActive(null);
    setMessage(notice);
    setBusy(false);
    root.style.visibility = "";
  }

  async function check() {
    const token = storedToken();
    if (!token || operation.current) {
      if (!token) root.style.visibility = "";
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    try {
      const session = await standRequest<StandSession>("/api/session", token, controller.signal, response => response.json());
      if (controller.signal.aborted) return;
      if (!current.current) {
        const client = createStandSource(token, session, () => reset(invalidMessage));
        try {
          const branches = await client.source.branches(controller.signal);
          if (controller.signal.aborted) {
            client.source.close();
            return;
          }
          const next = { ...client, branches };
          current.current = next;
          setActive(next);
        } catch (error) {
          client.source.close();
          throw error;
        }
      }
      setMessage("");
      root.style.visibility = "";
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.kind === "Unauthorized") reset(invalidMessage);
      else {
        current.current?.source.close();
        current.current = null;
        setActive(null);
        setMessage("Не удалось связаться со стендом. Повторите проверку.");
        root.style.visibility = "";
      }
    } finally {
      if (operation.current === controller) operation.current = null;
    }
  }

  useEffect(() => {
    void check();
    const onHash = () => {
      const code = takeInvite();
      if (code) setInvite(code);
    };
    const onResume = () => {
      if (document.visibilityState !== "hidden") void check();
    };
    const onPark = () => { if (current.current) root.style.visibility = "hidden"; };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("focus", onResume);
    window.addEventListener("pageshow", onResume);
    window.addEventListener("pagehide", onPark);
    document.addEventListener("visibilitychange", onResume);
    const timer = setInterval(onResume, 30_000);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("pageshow", onResume);
      window.removeEventListener("pagehide", onPark);
      document.removeEventListener("visibilitychange", onResume);
      clearInterval(timer);
      operation.current?.abort();
      current.current?.source.close();
    };
  }, []);

  async function enter() {
    if (!invite || operation.current) return;
    try {
      sessionStorage.setItem(slot + ".probe", "1");
      sessionStorage.removeItem(slot + ".probe");
    } catch {
      setMessage("Для входа разрешите хранение данных текущей вкладки.");
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    try {
      const { session } = await standRequest<{ session: string }>("/api/invitations/redeem",
        null, controller.signal, response => response.json(), { invite });
      sessionStorage.setItem(slot, session);
      setInvite(null);
      setMessage("Проверяем доступ…");
    } catch (error) {
      if (error instanceof ApiError && error.kind === "Unauthorized") {
        setInvite(null);
        setMessage("Приглашение уже использовано, отозвано или истекло.");
      } else setMessage("Стенд не подтвердил вход. Повторите попытку.");
      return;
    } finally {
      operation.current = null;
      setBusy(false);
    }
    await check();
  }

  async function logout() {
    const token = storedToken();
    if (!token) { reset(cleanMessage); return; }
    operation.current?.abort();
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    try {
      await standRequest("/api/logout", token, controller.signal, response => response.json(), {});
      reset(cleanMessage);
    } catch (error) {
      if (error instanceof ApiError && error.kind === "Unauthorized") reset(cleanMessage);
      else setMessage("Стенд не подтвердил выход. Повторите попытку.");
    } finally {
      if (operation.current === controller) operation.current = null;
      setBusy(false);
    }
  }

  if (active) return (
    <StandPhotos.Provider value={active.photo}>
      <div className="app" data-desktop-theme={desktop?.theme}>
        {message && <p className="notice" role="status">{message}</p>}
        <Workspace source={active.source} branches={active.branches} initialTab="patients"
          desktopAppearance={desktop} onExpire={() => reset(invalidMessage)}
          onLogout={() => { if (!busy) void logout(); }} />
      </div>
    </StandPhotos.Provider>
  );
  return (
    <main className="connect-page">
      <h1>Тестовый стенд CleverVet</h1>
      <section className="panel connect-card">
        <p role="status">{invite && message === cleanMessage ? "Вход по одноразовому приглашению." : message}</p>
        {invite && <button className="primary full" disabled={busy} onClick={() => void enter()}>Начать работу</button>}
        {!invite && storedToken() && <button className="secondary full" onClick={() => void check()}>Повторить проверку</button>}
      </section>
    </main>
  );
}

createRoot(root).render(<Stand initialInvite={takeInvite()} />);
