import { MotionConfig } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRoute } from "./lib/router.ts";
import { setUi, useUi } from "./lib/control.ts";
import { questionsOf, decisionsOf } from "./lib/derive.ts";
import { nextFeedLevel } from "./lib/feed.ts";
import { enterPage, keepTop } from "./lib/place.ts";
import { markTab } from "./lib/tab.ts";
import { useStore } from "./lib/store.ts";
import { AWAY } from "./lib/away.ts";
import { Island, Palette, PhoneTabs } from "./shell.tsx";
import { Bridge } from "./views/Bridge.tsx";
import { JarvisHome } from "./views/JarvisHome.tsx";
import { FocusPicker } from "./views/FocusPicker.tsx";
import { Projects } from "./views/Projects.tsx";
import { ProjectPage } from "./views/Project.tsx";
import { Sessions } from "./views/Sessions.tsx";
import { SessionPage } from "./views/Session.tsx";
import { ArsenalPage } from "./views/Arsenal.tsx";
import { KeysAtHome, KeysPage } from "./views/Keys.tsx";
import { SettingsPage } from "./views/Settings.tsx";
import { SetupPage } from "./views/Setup.tsx";
import { RunPage } from "./views/Run.tsx";
import { ChangesPage } from "./views/Changes.tsx";
import { WaitingPage } from "./views/Waiting.tsx";
import { JarvisDock, JarvisDrawer } from "./views/Jarvis.tsx";
import { NewSession } from "./views/NewSession.tsx";
import { ResumeDialog } from "./views/ResumeSession.tsx";
import { NewLeadDialog } from "./ui/LeadTools.tsx";
import { ContextMenu } from "./ui/ContextMenu.tsx";
import { SelectionBar } from "./ui/SelectionBar.tsx";
import { TipLayer } from "./ui/Tip.tsx";
import { FileViewer } from "./ui/FileViewer.tsx";
import { LockScreen } from "./ui/LockScreen.tsx";
import { closeFile, FileScope, scopeOf } from "./lib/files.ts";
import { PHONE } from "./lib/phone.ts";
import { useMedia } from "./ui/primitives.tsx";
import { RunningCommands } from "./ui/ProjectCommands.tsx";

let focusCounter = 0;

export function App() {
  const route = useRoute();
  const [palette, setPalette] = useState(false);
  const returnFocus = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!palette) {
      returnFocus.current?.();
      returnFocus.current = null;
    }
  }, [palette]);

  const openPalette = useCallback(() => {
    // До inert: когда палитра откроется, фокус уже будет у её строки поиска.
    const el = document.activeElement;
    const field = el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el : null;
    const start = field?.selectionStart, end = field?.selectionEnd, direction = field?.selectionDirection;
    returnFocus.current = () => {
      if (!(el instanceof HTMLElement) || !el.isConnected) return;
      el.focus({ preventScroll: true });
      if (field && start != null && end != null) field.setSelectionRange(start, end, direction ?? undefined);
    };
    closeFile(); // showModal держит палитру за диалогом независимо от z-index
    setPalette(true);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      // По коду тоже: на русской раскладке это «л». Палитра доступна и из поля ввода.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === "k" || e.code === "KeyK")) {
        e.preventDefault();
        if (e.repeat) return;
        if (palette) setPalette(false);
        else openPalette();
      } else if ((e.ctrlKey || e.metaKey) && k === "j") {
        // Ctrl J — к Джарвису: в открытую панель разговора, в строку внизу, а где её нет или она занята — открыть панель
        e.preventDefault();
        setUi({ focusDock: ++focusCounter });
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === "KeyO") {
        // Ctrl O — подробность ленты по кругу; без отмены браузер открыл бы окно выбора файла. По коду клавиши: на русской
        // раскладке это «щ»
        e.preventDefault();
        if (!e.repeat) nextFeedLevel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [palette, openPalette]);

  // Первый запуск стоит на месте главного экрана, пока ядро прямо говорит «не пройден»: ядро до этой сборки поля не шлёт
  const fresh = useStore((s) => s.snap?.settings?.setupDone === false);
  const setup = route.name === "setup" || (fresh && route.name === "jarvis");
  const isHome = route.name === "jarvis" && !setup;
  const key = setup ? "setup" : `${route.name}:${"id" in route ? route.id : ""}`;
  // Новый экран открывается с начала — и когда адрес прежний: после первого запуска на его месте встаёт главный. Список и
  // страница, на которую вернулись, — там, где их оставили (lib/place.ts)
  useLayoutEffect(enterPage, [key]);
  useEffect(() => {
    window.addEventListener("scroll", keepTop, { passive: true });
    return () => window.removeEventListener("scroll", keepTop);
  }, []);
  // Вкладка браузера говорит, сколько агентов ждут решения: число то же, что у острова
  const waits = useStore((s) => decisionsOf(s.snap?.runs).length + questionsOf(s.snap?.live).length);
  useEffect(() => markTab(waits), [waits]);
  // На странице запуска своё поле ввода, у разбора «От тебя» и у изменений — липкая строка итога: строка Джарвиса легла бы на них
  // На телефоне ни строки, ни боковой панели: разговор открывается своим экраном (showLead в lib/leads.ts), внизу — вкладки
  const phone = useMedia(PHONE);
  const dock = !phone && !isHome && !setup && route.name !== "run" && route.name !== "changes" && route.name !== "waiting";
  // Открыто окно поверх панели — под ним ничего не нажать и не выбрать с клавиатуры: Tab иначе уходит под затемнение
  const covered = useUi((s) => s.newSession.open || s.newLead || s.focusPicker || !!s.resume) || palette;
  return (
    <MotionConfig reducedMotion="user">
      <Island onSearch={openPalette} covered={covered} phone={phone} panes={!setup} />
      <main key={key} className={isHome ? "is-home" : undefined} inert={covered}>
        {setup && <SetupPage />}
        {isHome && <JarvisHome at={route.at} lead={route.lead} side={route.side} />}
        {route.name === "bridge" && <Bridge />}
        {route.name === "projects" && <Projects />}
        {route.name === "project" && (
          <FileScope value={scopeOf({ projectId: route.id })}>
            <ProjectPage id={route.id} to={route.to} />
          </FileScope>
        )}
        {route.name === "sessions" && <Sessions />}
        {route.name === "session" && (
          <FileScope value={scopeOf({ sessionId: route.id })}>
            <SessionPage id={route.id} at={route.at} />
          </FileScope>
        )}
        {route.name === "run" && <RunPage id={route.id} at={route.at} side={route.side} />}
        {route.name === "changes" && (
          <FileScope value={scopeOf({ runId: route.id })}>
            <ChangesPage id={route.id} />
          </FileScope>
        )}
        {route.name === "arsenal" && <ArsenalPage />}
        {route.name === "keys" && (AWAY ? <KeysAtHome /> : <KeysPage />)}
        {route.name === "settings" && <SettingsPage section={route.section} />}
        {route.name === "waiting" && <WaitingPage />}
      </main>
      <div style={{ display: "contents" }} inert={covered}>
        <RunningCommands />
        {phone && <PhoneTabs />}
        {dock && <JarvisDock />}
        {!phone && !isHome && !setup && <JarvisDrawer dock={dock} />}
      </div>
      <NewSession />
      <ResumeDialog />
      <NewLeadDialog />
      <FocusPicker />
      <Palette open={palette} onClose={(picked) => {
        if (picked) returnFocus.current = null;
        setPalette(false);
      }} />
      <ContextMenu />
      <SelectionBar />
      <FileViewer />
      <TipLayer />
      {AWAY && <LockScreen />}
    </MotionConfig>
  );
}
