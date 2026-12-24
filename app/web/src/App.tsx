import { MotionConfig } from "motion/react";
import { useEffect, useState } from "react";
import { useRoute } from "./lib/router.ts";
import { setUi, useUi } from "./lib/control.ts";
import { useStore } from "./lib/store.ts";
import { Island, Palette } from "./shell.tsx";
import { Bridge } from "./views/Bridge.tsx";
import { JarvisHome } from "./views/JarvisHome.tsx";
import { FocusPicker } from "./views/FocusPicker.tsx";
import { Projects } from "./views/Projects.tsx";
import { ProjectPage } from "./views/Project.tsx";
import { Sessions } from "./views/Sessions.tsx";
import { SessionPage } from "./views/Session.tsx";
import { ArsenalPage } from "./views/Arsenal.tsx";
import { KeysPage } from "./views/Keys.tsx";
import { SettingsPage } from "./views/Settings.tsx";
import { SetupPage } from "./views/Setup.tsx";
import { RunPage } from "./views/Run.tsx";
import { WaitingPage } from "./views/Waiting.tsx";
import { JarvisDock, JarvisDrawer } from "./views/Jarvis.tsx";
import { NewSession } from "./views/NewSession.tsx";
import { NewLeadDialog } from "./ui/LeadTabs.tsx";
import { ContextMenu } from "./ui/ContextMenu.tsx";
import { SelectionBar } from "./ui/SelectionBar.tsx";

let focusCounter = 0;

export function App() {
  const route = useRoute();
  const [palette, setPalette] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === "k") {
        e.preventDefault();
        setPalette((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && k === "j") {
        // Ctrl J — к Джарвису: в открытую панель разговора, в строку внизу, а где её нет или она занята — открыть панель
        e.preventDefault();
        setUi({ focusDock: ++focusCounter });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Первый запуск стоит на месте главного экрана, пока ядро прямо говорит «не пройден»: ядро до этой сборки поля не шлёт
  const fresh = useStore((s) => s.snap?.settings?.setupDone === false);
  const setup = route.name === "setup" || (fresh && route.name === "jarvis");
  const isHome = route.name === "jarvis" && !setup;
  const key = setup ? "setup" : `${route.name}:${"id" in route ? route.id : ""}`;
  // Новый экран открывается с начала — и когда адрес прежний: после первого запуска на его месте встаёт главный
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [key]);
  // На странице запуска своё поле ввода, у разбора «От тебя» — липкая строка итога: строка Джарвиса легла бы на них
  const dock = !isHome && !setup && route.name !== "run" && route.name !== "waiting";
  // Открыто окно поверх панели — под ним ничего не нажать и не выбрать с клавиатуры: Tab иначе уходит под затемнение
  const covered = useUi((s) => s.newSession.open || s.newLead || s.focusPicker) || palette;
  return (
    <MotionConfig reducedMotion="user">
      <Island onSearch={() => setPalette(true)} covered={covered} />
      <main key={key} className={isHome ? "is-home" : undefined} inert={covered}>
        {setup && <SetupPage />}
        {isHome && <JarvisHome at={route.at} lead={route.lead} />}
        {route.name === "bridge" && <Bridge />}
        {route.name === "projects" && <Projects />}
        {route.name === "project" && <ProjectPage id={route.id} to={route.to} />}
        {route.name === "sessions" && <Sessions />}
        {route.name === "session" && <SessionPage id={route.id} at={route.at} />}
        {route.name === "run" && <RunPage id={route.id} at={route.at} />}
        {route.name === "arsenal" && <ArsenalPage />}
        {route.name === "keys" && <KeysPage />}
        {route.name === "settings" && <SettingsPage section={route.section} />}
        {route.name === "waiting" && <WaitingPage />}
      </main>
      <div style={{ display: "contents" }} inert={covered}>
        {dock && <JarvisDock />}
        {!isHome && !setup && <JarvisDrawer dock={dock} />}
      </div>
      <NewSession />
      <NewLeadDialog />
      <FocusPicker />
      <Palette open={palette} onClose={() => setPalette(false)} />
      <ContextMenu />
      <SelectionBar />
    </MotionConfig>
  );
}
