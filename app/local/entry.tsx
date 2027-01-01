import { createRoot } from "react-dom/client";
import { useDesktopAppearance } from "../src/desktopAppearance";
import type { Branch } from "../src/model";
import { StandPhotos } from "../src/PatientPhoto";
import { Workspace } from "../src/Workspace";
import { createLocalFixtureSource, standRequest, type StandSession } from "../stand/standSource";
import "../src/style.css";
import "../src/desktop.css";
import "../src/test3.css";
import "../src/patientHero.css";
import "../src/ward.css";
import "../src/appointment.css";
import "../src/desktopSections.css";
import "../src/desktopTheme.css";
import "./local.css";
import "./preview.css";

const preview = new URLSearchParams(location.search).get("motion") === "2";
if (preview) document.documentElement.dataset.motion = "shift";
const root = createRoot(document.getElementById("root")!);
type Client = ReturnType<typeof createLocalFixtureSource>;

function Practice({ client, branches }: { client: Client; branches: Branch[] }) {
  const desktop = useDesktopAppearance();
  function leave() {
    client.source.close();
    location.assign("/");
  }
  return (
    <StandPhotos.Provider value={client.photo}>
      <div className="app" data-desktop-theme={desktop?.theme}>
        {preview && (
          <aside className="motion-preview">
            <strong>Вариант 2 · Короткое смещение</strong>
            <span>Откройте и закройте меню «Все категории» или выберите смену.</span>
            <a href="/demo/">Без анимации</a>
          </aside>
        )}
        <Workspace source={client.source} branches={branches} initialTab={preview ? "general" : "patients"}
          desktopAppearance={desktop} onExpire={leave} onLogout={leave} />
      </div>
    </StandPhotos.Provider>
  );
}

async function start() {
  const info = await standRequest<Pick<StandSession, "writeScope">>("/fixtures/info", null, undefined, res => res.json());
  const client = createLocalFixtureSource(info.writeScope);
  const branches = await client.source.branches();
  root.render(<Practice client={client} branches={branches} />);
}

void start().catch(() => root.render(
  <main className="connect-page">
    <p role="alert">Не удалось загрузить учебное отделение.</p>
    <button className="primary" onClick={() => location.reload()}>Повторить</button>
    <a href="/">Вернуться ко входу</a>
  </main>,
));
