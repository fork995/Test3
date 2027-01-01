import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { type Branch } from "./model";
import { type Source } from "./source";
import { createDemoSession, createSessionApi } from "./session";
import { ApiError, safeError } from "./api";
import { Workspace } from "./Workspace";
import { useDesktopAppearance } from "./desktopAppearance";
import { ErrorBox } from "./ui";
import {
  authImportRequested,
  clearAuthImportParameter,
  clipboardReadMessage,
  currentPhotoIdToken,
  jwtExpiresAt,
  readAuthInput,
  sameCleverVetIdentity,
  tokenExpiryWarning,
} from "./authImport";
import {
  parseStayAuthTransfer,
  stayLaunchId,
  clearStayLaunch,
  requestStayAuth,
  STAY_BRIDGE_READY_EVENT,
  STAY_TOKEN_EVENT,
} from "./stayAuth";
import {
  clearSession,
  markStayLogout,
  clearStayLogout,
  stayAutoBlocked,
  isSessionStorageEvent,
  restoreSession,
  saveSession,
  type SavedAuthSession,
} from "./authSession";

type AuthOrigin = "manual" | "clipboard" | "stay" | "restored" | "demo";

function expiredSessionMessage(origin: AuthOrigin) {
  if (import.meta.env.LOCAL_BUILD)
    return "Срок действия сеанса CleverVet истёк.";
  if (origin === "stay")
    return "Срок действия сеанса истёк. Откройте оригинальный CleverVet, затем снова откройте Test2.";
  if (origin === "clipboard")
    return "Срок действия токена истёк. Откройте оригинальный CleverVet и снова запустите команду.";
  if (origin === "restored")
    return "Срок действия сохранённой сессии истёк. Откройте оригинальный CleverVet, чтобы Stay передал новый токен.";
  return "Срок действия токена истёк. Подключитесь заново.";
}

export function App() {
  const desktopAppearance = useDesktopAppearance();
  const [session, setSession] = useState<{
    source: Source;
    branches: Branch[];
    expiresAt: number | null;
    expiryWarning: string;
    startOnPatients: boolean;
    authOrigin: AuthOrigin;
  } | null>(null);
  const restoreInitialized = useRef(false);
  const initialRestore = useRef<ReturnType<typeof restoreSession> | null>(null);
  if (!restoreInitialized.current) {
    // An explicit sign-in must not display a previously saved account while waiting.
    const restored = restoreSession();
    initialRestore.current = stayLaunchId() ? { ...restored, session: null } : restored;
    restoreInitialized.current = true;
  }
  const [restoreState, setRestoreState] = useState<{
    status: "idle" | "restoring" | "failed";
    candidate: SavedAuthSession | null;
  }>(() => ({
    status: initialRestore.current?.session ? "restoring" : "idle",
    candidate: initialRestore.current?.session ?? null,
  }));
  const [restoreSequence, setRestoreSequence] = useState(0);
  const [message, setMessage] = useState(() =>
    initialRestore.current && !initialRestore.current.storageAvailable
      ? "Safari не разрешил доступ к сохранённой сессии. Вход будет действовать только в этой вкладке."
      : initialRestore.current?.discarded
        ? "Сохранённая сессия истекла или повреждена. Подключитесь заново."
        : "",
  );
  const [quickAuth, setQuickAuth] = useState(authImportRequested);
  initialRestore.current = null;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const logout = useCallback(
    (
      message = "Сеанс завершён. Токен и оперативные данные очищены.",
      removeSaved = true,
    ) => {
      sessionRef.current?.source.close();
      sessionRef.current = null;
      setSession(null);
      const cleared = !removeSaved || clearSession();
      setMessage(
        cleared
          ? message
          : import.meta.env.LOCAL_BUILD
            ? `${message} Не удалось удалить сохранённый сеанс. Очистите данные этого сайта в настройках браузера.`
            : `${message} Safari не разрешил очистить сохранённую запись; удалите данные сайта Test2 в настройках Safari.`,
      );
      setRestoreState({ status: "idle", candidate: null });
    },
    [],
  );
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (isSessionStorageEvent(event) && sessionRef.current)
        logout("Сеанс завершён в другой вкладке.", false);
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      sessionRef.current?.source.close();
    };
  }, [logout]);
  useEffect(() => {
    if (restoreState.status !== "restoring" || !restoreState.candidate) return;
    const saved = restoreState.candidate;
    const source = createSessionApi(saved.accessToken);
    let cancelled = false;
    let handedOff = false;
    setRestoreState((state) => ({ ...state, candidate: null }));
    void source.branches().then(
      (branches) => {
        if (cancelled) {
          source.close();
          return;
        }
        setMessage("");
        handedOff = true;
        setSession({
          source,
          branches,
          expiresAt: saved.expiresAt,
          expiryWarning: tokenExpiryWarning(saved.expiresAt),
          startOnPatients: true,
          authOrigin: "restored",
        });
        setRestoreState({ status: "idle", candidate: null });
      },
      (error) => {
        source.close();
        if (cancelled) return;
        if (error instanceof ApiError && error.kind === "Unauthorized") {
          clearSession();
          setMessage(expiredSessionMessage("restored"));
          setRestoreState({ status: "idle", candidate: null });
          return;
        }
        setMessage(
          `${safeError(error)} Сохранённая сессия не удалена. Можно повторить проверку.`,
        );
        setRestoreState({ status: "failed", candidate: null });
      },
    );
    return () => {
      cancelled = true;
      if (!handedOff) source.close();
    };
  }, [restoreSequence, restoreState.status]);
  useEffect(() => {
    if (!session?.expiresAt) return;
    let timer = 0;
    const arm = () => {
      const remaining = session.expiresAt! - Date.now();
      if (remaining <= 0) {
        logout(expiredSessionMessage(session.authOrigin));
        return;
      }
      timer = window.setTimeout(arm, Math.min(remaining, 2_147_000_000));
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [logout, session?.expiresAt]);
  useEffect(() => {
    const source = session?.source;
    if (!source || source.demo) return;
    void source.preparePhotoSession?.();
    let renewal: Source | undefined;
    const receive = (event: Event) => {
      const transfer = parseStayAuthTransfer((event as CustomEvent).detail);
      const saved = restoreSession().session;
      if (!transfer || !saved || renewal || !sameCleverVetIdentity(saved.accessToken, transfer.token)) return;
      const identity = currentPhotoIdToken(transfer.token, transfer.idToken);
      if (!identity) return;
      if (transfer.token === saved.accessToken) {
        void source.preparePhotoSession?.(identity);
        return;
      }
      const expiry = jwtExpiresAt(transfer.token);
      if (!expiry || expiry <= Math.max(Date.now(), saved.expiresAt ?? 0)) return;
      const updated = createSessionApi(transfer.token, fetch, identity);
      renewal = updated;
      void updated.branches().then(branches => {
        const current = sessionRef.current;
        if (current?.source !== source || renewal !== updated) return;
        saveSession(transfer.token, expiry);
        renewal = undefined;
        source.close();
        setSession({ ...current, source: updated, branches, expiresAt: expiry, expiryWarning: tokenExpiryWarning(expiry) });
      }).catch(() => {}).finally(() => {
        if (renewal === updated) {
          renewal = undefined;
          updated.close();
        }
      });
    };
    window.addEventListener(STAY_TOKEN_EVENT, receive);
    return () => {
      window.removeEventListener(STAY_TOKEN_EVENT, receive);
      renewal?.close();
      renewal = undefined;
    };
  }, [session?.source]);
  return (
    <div className="app" data-desktop-theme={desktopAppearance?.theme}>
      {restoreState.status === "restoring" ? (
        <main className="connect-page">
          <section className="panel connect-card" role="status">
            <h1>Восстановление сессии</h1>
            <p className="muted">Проверяем сохранённый доступ к CleverVet…</p>
          </section>
        </main>
      ) : restoreState.status === "failed" ? (
        <main className="connect-page">
          <section className="panel connect-card">
            <h1>Не удалось проверить сессию</h1>
            {message && <ErrorBox message={message} />}
            <button
              type="button"
              className="primary full"
              onClick={() => {
                const restored = restoreSession();
                if (!restored.session) {
                  setMessage(
                    "Сохранённая сессия больше недоступна. Подключитесь заново.",
                  );
                  setRestoreState({ status: "idle", candidate: null });
                  return;
                }
                setRestoreState({
                  status: "restoring",
                  candidate: restored.session,
                });
                setRestoreSequence((value) => value + 1);
              }}
            >
              Повторить проверку
            </button>
            <button
              type="button"
              className="quiet full"
              onClick={() => {
                clearSession();
                setRestoreState({ status: "idle", candidate: null });
                setMessage("");
              }}
            >
              {import.meta.env.LOCAL_BUILD ? "Сбросить сохранённый доступ" : "Войти другим способом"}
            </button>
          </section>
        </main>
      ) : session ? (
        <>
          {session.expiryWarning && (
            <p className="auth-expiry-warning" role="status">
              {session.expiryWarning}
            </p>
          )}
          {message && (
            <p className="auth-expiry-warning" role="status">
              {message}
            </p>
          )}
          <Workspace
            desktopAppearance={desktopAppearance}
            source={session.source}
            branches={session.branches}
            initialTab={import.meta.env.LOCAL_BUILD || session.startOnPatients ? "patients" : undefined}
            onLogout={() => {
              const deletion = session.source.revokePhotoSession?.();
              markStayLogout();
              logout();
              void deletion?.catch(() => {
                if (!sessionRef.current)
                  setMessage("Локальный сеанс завершён. Сервер не подтвердил удаление сессии загрузки фото.");
              });
            }}
            onExpire={(message) =>
              logout(message ?? expiredSessionMessage(session.authOrigin))
            }
          />
        </>
      ) : (
        <Connect
          message={message}
          quickAuth={quickAuth}
          onManual={() => {
            clearAuthImportParameter();
            setQuickAuth(false);
          }}
          onConnect={(
            source,
            branches,
            expiresAt,
            authOrigin,
            persistenceWarning,
          ) => {
            if (import.meta.env.LOCAL_BUILD && authOrigin === "stay")
              history.replaceState(history.state, "", "/");
            clearStayLogout();
            clearStayLaunch();
            window.dispatchEvent(new CustomEvent("clevervet-mobile:test3-stay-connected:v1"));
            clearAuthImportParameter();
            setQuickAuth(false);
            setMessage(persistenceWarning);
            setSession({
              source,
              branches,
              expiresAt,
              expiryWarning: tokenExpiryWarning(expiresAt),
              startOnPatients:
                authOrigin === "clipboard" || authOrigin === "stay",
              authOrigin,
            });
          }}
        />
      )}
    </div>
  );
}
function Connect({
  message,
  quickAuth,
  onManual,
  onConnect,
}: {
  message: string;
  quickAuth: boolean;
  onManual: () => void;
  onConnect: (
    s: Source,
    b: Branch[],
    expiresAt: number | null,
    authOrigin: AuthOrigin,
    persistenceWarning: string,
  ) => void;
}) {
  const input = useRef<HTMLInputElement>(null),
    pending = useRef<Source | null>(null),
    sequence = useRef(0),
    busyRef = useRef(false),
    stayAttempted = useRef(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [big, setBig] = useState(false);
  const cancel = () => {
    sequence.current++;
    pending.current?.close();
    pending.current = null;
    busyRef.current = false;
    if (input.current) input.current.value = "";
    setBusy(false);
    setError("");
    clearSession();
  };
  useEffect(() => {
    const clear = () => {
      sequence.current++;
      pending.current?.close();
      pending.current = null;
      if (input.current) input.current.value = "";
    };
    return () => {
      clear();
    };
  }, []);
  async function connectToken(
    token: string,
    origin: AuthOrigin,
    transferredExpiresAt: number | null = null,
    idToken?: string,
  ) {
    const demo = origin === "demo";
    const quick = origin === "clipboard";
    const stay = origin === "stay";
    token = token.trim().replace(/^Bearer\s+/i, "");
    if (!demo && (!token || /\s/.test(token))) {
      setError(
        quick
          ? "В буфере нет корректного токена CleverVet."
          : stay || import.meta.env.LOCAL_BUILD
            ? "Stay передал некорректные данные авторизации. Откройте оригинальный CleverVet и обновите страницу."
            : "Введите Bearer JWT без пробелов.",
      );
      return;
    }
    const jwtExpiry = demo ? null : jwtExpiresAt(token);
    const expiresAt = demo
      ? null
      : transferredExpiresAt === null
        ? jwtExpiry
        : jwtExpiry === null
          ? transferredExpiresAt
          : Math.min(jwtExpiry, transferredExpiresAt);
    if (!demo && expiresAt !== null && expiresAt <= Date.now()) {
      token = "";
      setError(tokenExpiryWarning(expiresAt));
      return;
    }
    const current = ++sequence.current;
    busyRef.current = true;
    setBusy(true);
    setError("");
    const source = demo ? createDemoSession(big) : createSessionApi(token, fetch, idToken);
    idToken = undefined;
    pending.current = source;
    try {
      const branches = await source.branches();
      if (current !== sequence.current) {
        source.close();
        return;
      }
      pending.current = null;
      let savedExpiresAt = expiresAt;
      let persistenceWarning = "";
      if (!demo) {
        // Clear the previous browser-profile session only after API validation.
        if (stayLaunchId()) clearSession();
        const persisted = saveSession(token, expiresAt);
        savedExpiresAt = persisted.session.expiresAt;
        if (!persisted.saved)
          persistenceWarning =
            "Safari не разрешил сохранить сессию. Вход действует, но после закрытия вкладки потребуется подключиться снова.";
      }
      onConnect(
        source,
        branches,
        savedExpiresAt,
        origin,
        persistenceWarning,
      );
      token = "";
    } catch (error) {
      source.close();
      if (current === sequence.current)
        setError(
          !import.meta.env.LOCAL_BUILD && (quick || stay) &&
            error instanceof ApiError &&
            (error.kind === "Unauthorized" || error.kind === "Forbidden")
            ? stay
              ? "Сеанс CleverVet недействителен или истёк. Откройте оригинальный CleverVet, затем снова откройте Test2."
              : "Токен недействителен или истёк. Откройте оригинальный CleverVet и снова запустите команду."
            : safeError(error),
        );
    } finally {
      token = "";
      if (current === sequence.current) {
        if (import.meta.env.LOCAL_BUILD) stayAttempted.current = false;
        pending.current = null;
        busyRef.current = false;
        setBusy(false);
      }
    }
  }
  async function connect(event?: FormEvent, demo = false) {
    event?.preventDefault();
    if (busy) return;
    let token = input.current?.value || "";
    if (input.current) input.current.value = "";
    const imported = readAuthInput(token);
    await connectToken(imported.token, demo ? "demo" : "manual", null, imported.idToken);
    token = "";
  }
  async function importClipboard() {
    if (busy) return;
    if (!navigator.clipboard?.readText) {
      setError(
        "Safari не поддерживает чтение буфера на этой странице. Выберите «Ввести токен вручную».",
      );
      return;
    }
    try {
      const imported = readAuthInput((await navigator.clipboard.readText()).trim());
      await connectToken(imported.token, "clipboard", null, imported.idToken);
    } catch (error) {
      setError(clipboardReadMessage(error));
    }
  }
  useEffect(() => {
    const receive = (event: Event) => {
      if (stayAttempted.current || busyRef.current) return;
      const detail = (event as CustomEvent).detail;
      const launch = stayLaunchId();
      if (launch && (detail?.launchId !== launch || detail?.manual !== true)) return;
      if (stayAutoBlocked() && detail?.manual !== true) return;
      const transfer = parseStayAuthTransfer(detail);
      if (!transfer) return;
      stayAttempted.current = true;
      void connectToken(transfer.token, "stay", null, transfer.idToken);
    };
    const bridgeReady = () => {
      if (!import.meta.env.LOCAL_BUILD || !stayAutoBlocked()) requestStayAuth();
    };
    window.addEventListener(STAY_TOKEN_EVENT, receive);
    window.addEventListener(STAY_BRIDGE_READY_EVENT, bridgeReady);
    bridgeReady();
    return () => {
      window.removeEventListener(STAY_TOKEN_EVENT, receive);
      window.removeEventListener(STAY_BRIDGE_READY_EVENT, bridgeReady);
    };
  }, []);
  const demoControls = (
    <>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={big}
          onChange={(e) => setBig(e.target.checked)}
        />
        Большой набор: 360 назначений
      </label>
      <button
        className="secondary full"
        disabled={busy}
        onClick={() => void connect(undefined, true)}
      >
        Открыть демо
      </button>
    </>
  );
  if (import.meta.env.LOCAL_BUILD) {
    const recovery = new URLSearchParams(location.search).get("restore") === "1";
    return (
      <main className="connect-page local-status">
        <p className="eyebrow">CleverVet Mobile</p>
        <h1>{recovery ? "Восстановление доступа" : "Пациенты"}</h1>
        <section className="panel" aria-label="Состояние подключения">
          <p role="status">{busy ? "Проверяем доступ в CleverVet…" :
            message || "Нет действующего доступа к CleverVet в этом браузере. Откройте оригинальный CleverVet и нажмите «Обновить токен для Test3»."}</p>
          {error && <ErrorBox message={error} />}
          {recovery ? (
            <>
              <p className="muted">Здесь можно повторить проверку доступа в этом браузере. Обновление в Safari на другом устройстве само по себе не подключит этот компьютер.</p>
              <button type="button" className="secondary full" disabled={busy} onClick={() => {
                clearStayLogout();
                location.reload();
              }}>Повторить проверку</button>
              <a href="/">К пациентам</a>
            </>
          ) : !busy && <a href="/?restore=1">Восстановить доступ</a>}
        </section>
        {!busy && (
          <section className="demo-card">
            {import.meta.env.PUBLIC_BUILD !== true && import.meta.env.PUBLIC_BUILD !== "true" && (
              <div className="practice-links">
                <a className="secondary full" href="/demo/">Открыть учебное отделение</a>
                <a href="/demo/?motion=2">Предпросмотр анимации · вариант 2</a>
              </div>
            )}
            <details className="test3-examples">
              <summary>Примеры Test3</summary>
              <p className="micro">Встроенные примеры без подключения к сети.</p>
              {demoControls}
            </details>
          </section>
        )}
      </main>
    );
  }
  return (
    <main className="connect-page">
      <p className="eyebrow">Мобильное рабочее место</p>
      <h1>
        Назначения.
        <br />
        <span>Всё перед глазами.</span>
      </h1>
      <p className="intro">
        Пациенты, история назначений и результаты по часам — в одном удобном
        окне.
      </p>
      <section className="panel connect-card">
        <div className="section-title">
          <h2>{quickAuth ? "Быстрый вход" : "Подключение к CleverVet"}</h2>
          <span className="tiny-dot" />
        </div>
        <p className="muted">
          {quickAuth
            ? "Токен CleverVet скопирован. Нажмите, чтобы войти."
            : "Прямое подключение к API. Редактирование отметок включено по умолчанию; его можно отключить в настройках."}
        </p>
        {message && (
          <p className="notice" role="status">
            {message}
          </p>
        )}
        {quickAuth ? (
          <div className="quick-auth-actions">
            <button
              type="button"
              className="primary full"
              disabled={busy}
              onClick={() => void importClipboard()}
            >
              {busy ? "Проверка токена…" : "Войти с токеном из буфера"}
            </button>
            <button
              type="button"
              className="quiet full"
              disabled={busy}
              onClick={() => {
                setError("");
                onManual();
              }}
            >
              Ввести токен вручную
            </button>
          </div>
        ) : (
          <form onSubmit={(e) => void connect(e)}>
            <label htmlFor="jwt">Bearer JWT</label>
            <input
              id="jwt"
              ref={input}
              type="password"
              placeholder="Вставьте токен доступа"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              disabled={busy}
            />
            <p className="micro">
              Действующий токен сохраняется только в хранилище Test2 и
              удаляется при выходе или истечении срока.
            </p>
            <button type="submit" className="primary full" disabled={busy}>
              {busy ? "Подключение…" : "Подключиться →"}
            </button>
            <button type="button" className="quiet full" onClick={cancel}>
              Очистить токен{busy ? " и отменить" : ""}
            </button>
          </form>
        )}
        {error && <ErrorBox message={error} />}
        <p className="micro">
          Не передавайте токен в чат или GitHub. При подключении он отправляется
          только backend.clevervet.tech по HTTPS.
        </p>
      </section>
      <section className="demo-card">
        <div>
          <h2>Сначала познакомиться</h2>
          <p className="micro">Обезличенные примеры. Без токена и запросов к API.</p>
        </div>
        {demoControls}
      </section>
      <footer>
        iPhone / Safari · медицинские данные только в памяти
      </footer>
    </main>
  );
}
