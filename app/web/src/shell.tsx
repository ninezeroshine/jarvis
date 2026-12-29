// Оболочка: остров сверху (навигация, единый счётчик, объявления) и общий поиск.
import { AnimatePresence, motion } from "motion/react";
import { ArrowRight, Boxes, FileText, Terminal, CornerDownLeft, Ellipsis, FolderKanban, Gauge, KeyRound, MessagesSquare, Power, RotateCw, Search, Settings2, Sparkles, TriangleAlert, X } from "lucide-react";
import { useModels, openNewSession, restartCore, shutdownCore } from "./lib/control.ts";
import { askShown, showLead, useActiveLead, useLead, useLeadName } from "./lib/leads.ts";
import { createPortal } from "react-dom";
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { go, href, section, sideOf, useRoute } from "./lib/router.ts";
import { announce, useStore } from "./lib/store.ts";
import { getOwn, projectUrl, useActionRuns } from "./lib/actions.ts";
import type { CommandList } from "./lib/types.ts";
import { LeaveCore } from "./ui/LeaveCore.tsx";
import { ago } from "./lib/format.ts";
import { SENIOR, leadHref, liveGroups, shownAnn, pinnedFirst } from "./lib/derive.ts";
import { WaitCounter } from "./ui/Decisions.tsx";
import { PHONE } from "./lib/phone.ts";
import { SwapText, ease, springIsland, springSnap, useMedia, useNow } from "./ui/primitives.tsx";
import { PauseHeavyButton } from "./ui/PauseHeavy.tsx";
import { SECTIONS, type Section } from "./ui/settings/registry.tsx";
import { DeviceNotice } from "./ui/settings/RemoteDevices.tsx";
import { AWAY } from "./lib/away.ts";
import { UpdateNotice, useFreshUpdate } from "./ui/settings/Updates.tsx";
import { matches } from "./lib/settings.ts";
import { useFileSearch, useHints, useQuickText } from "./lib/find.ts";
import { openFile } from "./lib/files.ts";
import { useRoleStart } from "./lib/rolestart.ts";
import { sessionPick } from "./lib/tierpick.ts";
import { usePins } from "./lib/session-list.ts";
import { useSessionSearch } from "./lib/session-search.ts";

const ALL = [
  { key: "jarvis", label: "Джарвис", href: href.jarvis(), icon: Sparkles },
  { key: "bridge", label: "Монитор", href: href.monitor(), icon: Gauge },
  { key: "projects", label: "Проекты", href: href.projects(), icon: FolderKanban },
  { key: "sessions", label: "Сессии", href: href.sessions(), icon: MessagesSquare },
  { key: "arsenal", label: "Арсенал", href: href.arsenal(), icon: Boxes },
  { key: "keys", label: "Ключи", href: href.keys(), icon: KeyRound },
] as const;
/** Издалека раздела «Ключи» нет: ядро его туда не отдаёт. */
const NAV = ALL.filter((n) => !AWAY || n.key !== "keys");

/**
 * covered — поверх панели открыто окно: остров не нажимается, а строки диктору остаются — ими говорит и отказ окна.
 * phone — разделы внизу (PhoneTabs), а в острове стоит выбор половины экрана; panes — эта половина есть (не первый запуск).
 */
export function Island({ onSearch, covered, phone, panes }: { onSearch: () => void; covered: boolean; phone: boolean; panes: boolean }) {
  const route = useRoute();
  const sec = section(route);
  const live = useStore((s) => s.snap?.live);
  const conn = useStore((s) => s.conn);
  const error = useStore((s) => s.error);
  const hasSnap = useStore((s) => !!s.snap);
  const indexing = useStore((s) => s.snap?.indexing);
  const ann = useStore((s) => shownAnn(s.announcements));
  const runs = useStore((s) => s.snap?.runs);
  const sys = useStore((s) => s.snap?.system);
  const fresh = useFreshUpdate();
  // Кто-то новый открывает панель издалека: строка стоит, пока владелец не ответит
  const device = useStore((s) => s.remote?.devices.find((d) => d.fresh));
  const behind = useStore((s) => s.snap?.updates?.items.some((i) => i.behind)) ?? false;
  const now = useNow(30e3);
  const paned = phone && panes && (route.name === "jarvis" || route.name === "run");
  const groups = liveGroups(live, now, runs);
  // Точка у имени жива, когда идёт хоть один ход — и разговор ведущего, которого в числе агентов нет
  const alive = !!live?.some((l) => l.state === "working") || !!runs?.some((r) => r.status === "working");

  const down = conn === "down" || (!hasSnap && !!error);
  // Обычный старт проходит историю за секунду и строки не заслуживает
  const firstIndex = !!indexing?.building && indexing.running;
  const outdated = !down && !!sys?.coreOutdated;
  const problem = down ? undefined : sys?.problems?.[0];
  // Объявление выше индекса: это ответ на действие владельца, а первая индексация идёт минутами
  const row = down ? "down" : ann ? "ann" : device ? "device" : firstIndex ? "index" : problem ? "problem" : outdated ? "outdated" : fresh ? "update" : null;
  // Стоячая строка держится минутами и днями, поэтому занимает место: содержимое сдвигается под неё (shell.css, --island-row).
  // Объявление живёт секунды и ложится поверх: дёргать ради него всю страницу хуже
  const standing = !!(down || device || firstIndex || problem || outdated || fresh);
  const said = ann ? [ann.title, ann.detail].filter(Boolean).join(". ") : "";
  const annBody = ann && (
    <>
      <span className={`dot ${ann.tone === "lime" ? "dot-lime is-live" : ann.tone === "amber" ? "dot-amber" : ann.tone === "coral" ? "dot-coral" : ""}`} />
      <SwapText text={ann.title} className="island-ann-title" />
      {ann.detail && <SwapText text={ann.detail} className="muted clip" />}
    </>
  );

  const core = useCorePower(phone);

  return (
    <header className={`island-wrap ${standing ? "has-row" : ""}`}>
      <div className={`island ${down ? "is-down" : ""}`}>
        <div className="island-bar" inert={covered}>
          <a className="island-mark" href={href.jarvis()} aria-label="Jarvis — главный экран">
            <span className={`dot ${down ? "dot-coral" : "dot-lime"} ${alive && !down ? "is-live" : ""}`} />
            <span>Jarvis</span>
          </a>
          {!phone && (
            <nav className="island-nav">
              {NAV.map((n) => (
                <a key={n.key} href={n.href} className={`island-link ${sec === n.key ? "is-on" : ""}`} aria-current={sec === n.key ? "page" : undefined}>
                  {sec === n.key && <motion.span layoutId="island-pill" className="island-pill" transition={springSnap} />}
                  <span>
                    <n.icon size={15} strokeWidth={1.8} />
                    {n.label}
                  </span>
                </a>
              ))}
            </nav>
          )}
          {paned && <PaneSwitch waiting={groups.waiting} />}
          {/* На главной телефона число ждущих стоит на «Сводке», и список их там же */}
          {!(paned && route.name === "jarvis") && <WaitCounter groups={groups} now={now} />}
          <button className="island-search" onMouseDown={(e) => e.preventDefault()} onClick={onSearch} aria-label="Поиск по панели" aria-keyshortcuts="Control+K Meta+K">
            <Search size={15} strokeWidth={1.8} />
            <kbd>Ctrl K</kbd>
          </button>
          {!phone && (
            <a className={`island-power ${sec === "settings" ? "is-open" : ""}`} href={href.settings(behind ? "updates" : undefined)} aria-label={behind ? "Настройки: вышли обновления" : "Настройки"} aria-current={sec === "settings" ? "page" : undefined} data-tip-below data-tip-end data-tip={behind ? "Настройки: вышли обновления программ" : "Настройки"}>
              <Settings2 size={15} strokeWidth={1.8} />
              {behind && <span className="power-dot" />}
            </a>
          )}
          {/* На телефоне — в «Ещё»: задетая в шапке, она погасила бы Jarvis издалека */}
          {!phone && <SystemMenu down={down} now={now} onRestart={core.restart} onOff={core.off} onAskOff={core.askOff} />}
        </div>
        {core.dialog}
        <AnimatePresence initial={false}>
          {row && (
            <motion.div key="row" className="island-row-wrap" inert={covered} initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={springIsland}>
              {row === "down" && (
                <div className="island-row tone-coral">
                  <TriangleAlert size={15} />
                  <span>{AWAY ? "Нет связи с домом." : "Ядро не отвечает."}</span>
                  <span className="muted">{AWAY ? "Пробую снова сам." : "Открой ярлык «Jarvis» — панель подхватит сама."}</span>
                </div>
              )}
              {row === "device" && device && <DeviceNotice d={device} />}
              {row === "problem" && (
                <div className="island-row tone-amber" role="status" data-tip-below data-tip={problem}>
                  <TriangleAlert size={15} />
                  <span className="clip">{problem}</span>
                </div>
              )}
              {row === "outdated" && (
                <div className="island-row tone-amber">
                  <span className="dot dot-amber" />
                  <span className="island-ann-title">Код ядра обновился</span>
                  <span className="muted clip">Новые инструменты заработают после перезапуска</span>
                  {sys?.managed ? (
                    <button type="button" className="btn btn-sm island-act" onClick={core.restart}>
                      <RotateCw size={12} /> Перезапустить
                    </button>
                  ) : (
                    <span className="faint">перезапусти Jarvis</span>
                  )}
                </div>
              )}
              {row === "update" && fresh && <UpdateNotice i={fresh} />}
              {row === "index" && indexing && (
                <div className="island-row">
                  <span className="dot dot-lime is-live" />
                  <span>{indexing.building === "renew" ? "Уточняю числа истории, работать можно" : "Собираю историю сессий"}</span>
                  <span className="muted num">
                    {indexing.done} из {indexing.total}
                  </span>
                  <span className="island-progress">
                    <span style={{ width: `${indexing.total ? (indexing.done / indexing.total) * 100 : 0}%` }} />
                  </span>
                </div>
              )}
              {row === "ann" &&
                ann &&
                (ann.action === "drawer" ? (
                  // Действие ядра «открыть разговор» — всегда про Джарвиса, а не про последнюю вкладку помощника
                  <button type="button" className={`island-row tone-${ann.tone}`} onClick={() => showLead(SENIOR, route.name === "jarvis")}>
                    {annBody}
                    <ArrowRight size={14} className="faint" />
                  </button>
                ) : ann.href ? (
                  <a className={`island-row tone-${ann.tone}`} href={ann.href}>
                    {annBody}
                    <ArrowRight size={14} className="faint" />
                  </a>
                ) : (
                  <div className={`island-row tone-${ann.tone}`}>
                    {annBody}
                    {ann.action === "pause-heavy" && <PauseHeavyButton className="btn btn-sm island-act" />}
                  </div>
                ))}
            </motion.div>
          )}
        </AnimatePresence>
        {/* Экранному диктору — отдельными строками, которые стоят всегда: появившуюся вместе с текстом он пропустил бы, а в самой
            строке острова на смене текста одновременно лежат старая фраза и новая. Ошибка перебивает чтение, остальное ждёт. */}
        <span className="sr-only" role="status">
          {ann?.tone === "coral" ? "" : said}
        </span>
        <span className="sr-only" role="alert">
          {ann?.tone === "coral" ? said : ""}
        </span>
      </div>
    </header>
  );
}

/**
 * Перезапуск и выключение ядра с вопросом, когда есть что потерять. askOff — открыть этот вопрос; null — спрашивать не о чем.
 * far — владелец может быть далеко (телефон или вход издалека): выключение спрашивает всегда, перезапуск — и о
 * работающих исполнителях.
 */
function useCorePower(phone: boolean) {
  const far = phone || AWAY;
  const managed = useStore((s) => s.snap?.system?.managed);
  const workers = useStore((s) => s.snap?.runs.filter((r) => r.kind === "worker" && (r.status === "working" || r.status === "waiting")).length ?? 0);
  // Команды проектов уходят вместе с ядром: сначала названы, потом остановлены
  const going = useActionRuns().filter((r) => r.state !== "done");
  const [leaving, setLeaving] = useState<"restart" | "off" | null>(null);
  const doShutdown = async () => {
    const res = await shutdownCore();
    if (res) announce({ tone: "plain", title: "Jarvis выключен", detail: "Сессии и кэш сохранены" });
  };
  const doRestart = async () => {
    const res = await restartCore();
    if (res) {
      announce({
        tone: "lime",
        title: res.managed ? "Перезапускаю ядро…" : "Ядро остановлено",
        detail: res.managed ? "Панель переподключится через пару секунд" : "Запусти Jarvis заново",
      });
    }
  };
  const stays = leaving === "off" || !managed; // само ядро обратно не поднимется
  return {
    restart: () => (going.length || (far && (workers || !managed)) ? setLeaving("restart") : void doRestart()),
    off: () => void doShutdown(),
    askOff: far || going.length ? () => setLeaving("off") : null,
    dialog: leaving && (
      <LeaveCore
        what={leaving === "off" ? "Выключить Jarvis?" : managed ? "Перезапустить ядро?" : "Остановить ядро?"}
        go={leaving === "off" ? "Выключить" : managed ? "Перезапустить" : "Остановить"}
        note={!far ? undefined : stays ? "Включить снова можно только с домашнего компьютера: до этого панель издалека не откроется." : "Панель вернётся сама через несколько секунд."}
        runs={going}
        workers={workers}
        onGo={() => (setLeaving(null), void (leaving === "off" ? doShutdown() : doRestart()))}
        onStay={() => setLeaving(null)}
      />
    ),
  };
}

/** Телефон: то, что на компьютере стоит рядом, — двумя половинами одного экрана. waiting — сколько ждут решения. */
function PaneSwitch({ waiting }: { waiting: number }) {
  const route = useRoute();
  if (route.name !== "jarvis" && route.name !== "run") return null;
  const talk = route.name === "jarvis" ? leadHref(route.lead ?? SENIOR) : href.run(route.id);
  const [main, side] = route.name === "jarvis" ? ["Разговор", "Сводка"] : ["Лента", "Детали"];
  return (
    <nav className="pane-switch" aria-label="Что на экране">
      <a href={talk} className={route.side ? undefined : "is-on"} aria-current={route.side ? undefined : "page"}>
        {main}
      </a>
      <a href={sideOf(talk)} className={route.side ? "is-on" : undefined} aria-current={route.side ? "page" : undefined}>
        {side}
        {route.name === "jarvis" && waiting > 0 && (
          <span className="pane-wait num" aria-label={`ждут решения: ${waiting}`}>
            {waiting}
          </span>
        )}
      </a>
    </nav>
  );
}

const TABS = NAV.slice(0, 4);
const MORE = NAV.slice(4);

/** Разделы панели на телефоне: четыре частых под большим пальцем, остальные — в «Ещё». */
export function PhoneTabs() {
  const sec = section(useRoute());
  const behind = useStore((s) => s.snap?.updates?.items.some((i) => i.behind)) ?? false;
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onDown = (e: MouseEvent) => !btn.current?.contains(e.target as Node) && !pop.current?.contains(e.target as Node) && close();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("hashchange", close);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("hashchange", close);
    };
  }, [open]);
  const down = useStore((s) => s.conn === "down" || (!s.snap && !!s.error));
  const managed = useStore((s) => s.snap?.system?.managed);
  const core = useCorePower(true);
  const rest = sec === "settings" || MORE.some((n) => n.key === sec);
  return (
    <nav className="phone-tabs" aria-label="Разделы">
      {TABS.map((n) => (
        <a key={n.key} href={n.href} className={sec === n.key ? "is-on" : undefined} aria-current={sec === n.key ? "page" : undefined}>
          <n.icon size={20} strokeWidth={1.8} />
          {n.label}
        </a>
      ))}
      <button ref={btn} type="button" className={rest || open ? "is-on" : undefined} onClick={() => setOpen(!open)} aria-expanded={open} aria-label={behind ? "Ещё разделы: вышли обновления" : "Ещё разделы"}>
        <Ellipsis size={20} strokeWidth={1.8} />
        Ещё
        {behind && <span className="power-dot" />}
      </button>
      {createPortal(
        <AnimatePresence>
          {open && (
            <motion.div ref={pop} className="smenu-pop phone-more" role="dialog" aria-label="Ещё разделы" initial={{ opacity: 0, y: 24 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 16 }} transition={{ duration: 0.18, ease }}>
              {MORE.map((n) => (
                <a key={n.key} className="smenu-action" href={n.href} aria-current={sec === n.key ? "page" : undefined} onClick={() => setOpen(false)}>
                  <n.icon size={18} strokeWidth={1.8} />
                  <span>{n.label}</span>
                </a>
              ))}
              <a className="smenu-action" href={href.settings()} aria-current={sec === "settings" ? "page" : undefined} onClick={() => setOpen(false)}>
                <Settings2 size={18} strokeWidth={1.8} />
                <span>Настройки</span>
                {behind && <span className="chip chip-amber">обновления</span>}
              </a>
              {!down && (
                <div className="phone-power">
                  <button type="button" className="smenu-action" onClick={() => (setOpen(false), core.restart())}>
                    <RotateCw size={18} strokeWidth={1.8} />
                    <span>{managed ? "Перезапустить ядро" : "Остановить для перезапуска"}</span>
                  </button>
                  <button type="button" className="smenu-action" onClick={() => (setOpen(false), core.askOff?.())}>
                    <Power size={18} strokeWidth={1.8} />
                    <span>Выключить Jarvis</span>
                  </button>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
      {core.dialog}
    </nav>
  );
}

/** Компактный пульт ядра в острове: аптайм, перезапуск и безопасное выключение в 2 клика. */
function SystemMenu({ down, now, onRestart, onOff, onAskOff }: { down: boolean; now: number; onRestart: () => void; onOff: () => void; onAskOff: (() => void) | null }) {
  const sys = useStore((s) => s.snap?.system);
  const [open, setOpen] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const [pos, setPos] = useState({ top: 72, left: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const w = 248;
    setPos({ top: r.bottom + 10, left: Math.min(window.innerWidth - w - 12, Math.max(12, r.right - w)) });
    setConfirmOff(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (btnRef.current?.contains(e.target as Node) || popRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Работают команды проектов — подтверждает окно с их именами, а не второе нажатие
  const clickOff = () => {
    if (!onAskOff && !confirmOff) return setConfirmOff(true);
    setOpen(false);
    (onAskOff ?? onOff)();
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`island-power ${open ? "is-open" : ""} ${sys?.coreOutdated || sys?.problems?.length ? "is-outdated" : ""}`}
        onClick={() => setOpen((v) => !v)}
        aria-label="Управление ядром Jarvis"
        aria-expanded={open}
        data-tip-below
        data-tip-end
        data-tip={sys?.coreOutdated ? "Код ядра обновился — нажми для перезапуска" : "Ядро Jarvis: перезапуск и выключение"}
      >
        <Power size={15} strokeWidth={1.8} />
        {sys?.coreOutdated && <span className="power-dot" />}
      </button>
      {createPortal(
        <AnimatePresence>
          {open && (
            <motion.div
              ref={popRef}
              className="smenu-pop sys-pop"
              style={{ top: pos.top, left: pos.left, width: 248, transformOrigin: "top right" }}
              initial={{ opacity: 0, y: -6, scale: 0.98, filter: "blur(4px)" }}
              animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, y: -4, scale: 0.985, filter: "blur(3px)" }}
              transition={{ duration: 0.18, ease }}
            >
              <div className="sys-head">
                <span className={`dot ${down ? "dot-coral" : sys?.coreOutdated ? "dot-amber" : "dot-lime"}`} />
                <div>
                  <div className="sys-title">{down ? (AWAY ? "Нет связи с домом" : "Ядро выключено") : sys?.coreOutdated ? "Ядро устарело" : "Ядро работает"}</div>
                  {sys && !down && (
                    <div className="faint" style={{ fontSize: 11 }}>
                      PID {sys.pid} · запущено {ago(sys.startedAt, now)}
                    </div>
                  )}
                </div>
              </div>
              {!down && sys?.problems?.map((x) => (
                <div key={x} className="amber" style={{ fontSize: 12, padding: "0 8px", overflowWrap: "anywhere" }}>{x}</div>
              ))}
              {!down && (
                <div className="sys-actions">
                  <button
                    type="button"
                    className="smenu-action"
                    onClick={() => {
                      setOpen(false);
                      onRestart();
                    }}
                  >
                    <RotateCw size={13} className={sys?.coreOutdated ? "amber" : ""} />
                    <span>{sys?.managed ? "Перезапустить ядро" : "Остановить для перезапуска"}</span>
                  </button>
                  <button type="button" className={`smenu-action ${confirmOff ? "is-danger" : ""}`} onClick={clickOff}>
                    <Power size={13} />
                    <span>{confirmOff ? "Точно выключить? Нажми ещё раз" : "Выключить Jarvis"}</span>
                  </button>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}

const categories = {
  project: "Проекты", session: "Сессии", text: "В разговорах", file: "Файлы", command: "Команды и скиллы",
  nav: "Страницы", action: "Действия", ask: "",
};
interface Hit {
  key: string;
  kind: keyof typeof categories;
  project?: string;
  title: string;
  sub: string;
  href: string;
}

export function Palette({ open, onClose }: { open: boolean; onClose: (picked?: boolean) => void }) {
  const snap = useStore((s) => s.snap);
  const activeLead = useActiveLead();
  const known = useLead(activeLead);
  const leadName = useLeadName(activeLead);
  const [q, setQ] = useState("");
  const [selected, select] = useState("");
  const phone = useMedia(PHONE); // окно поиска там во весь экран: ни клавиши Esc, ни места мимо него
  const route = useRoute();
  const pins = usePins();
  const query = open ? q.trim() : "";
  const commandsOnly = query.startsWith("/"), filesOnly = query.startsWith("@");
  const scope = route.name === "project" ? route.id :
    route.name === "session" ? snap?.sessions.find((s) => s.id === route.id)?.project :
    route.name === "run" ? snap?.runs.find((r) => r.id === route.id)?.projectId : null;
  const project = snap?.projects.find((p) => p.id === scope && p.path) ??
    snap?.projects.find((p) => p.kind === "documents" && p.path && p.status !== "archived");
  const models = useModels();
  const plan = useRoleStart("plan", models), work = useRoleStart("work", models);
  const { model } = sessionPick(models, { plan, work }, {}, null);
  const where = model && project ? new URLSearchParams({ project: project.id, model }).toString() : undefined;
  const commands = useHints(where, !filesOnly && query ? { kind: "/", q: query.replace(/^\//, ""), at: 0 } : null);
  // Один список на открытие палитры. Результат ведёт к тексту команды, запускать её можно только на странице.
  const actionId = open && !filesOnly && query && project?.kind === "documents" ? project.id : "";
  const [actionList, setActionList] = useState<{ id: string; data: CommandList | null } | null>(null);
  useEffect(() => {
    setActionList(null);
    if (!actionId) return;
    let active = true;
    getOwn<CommandList>(projectUrl(actionId, "actions")).then(
      (data) => active && setActionList({ id: actionId, data }),
      () => active && setActionList({ id: actionId, data: null }),
    );
    return () => { active = false; };
  }, [actionId]);
  const fileLimit = filesOnly ? 50 : 8;
  const files = useFileSearch(commandsOnly ? "" : query, project?.id ?? "", fileLimit);
  const deep = useQuickText(commandsOnly || filesOnly ? "" : query);
  const search = useSessionSearch(commandsOnly || filesOnly ? "" : query, snap?.projects);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  /** Выбор с клавиатуры: список докручивается до пункта. */
  const move = (i: number) => {
    select(hits[i] ? identity(hits[i]) : "");
  };

  useLayoutEffect(() => {
    // Очищаем при закрытии: быстрый ввод после следующего Ctrl+K не должен дописаться к прошлому вопросу.
    if (open) input.current?.focus();
    else {
      setQ("");
      select("");
    }
  }, [open]);

  const hits = useMemo<Hit[]>(() => {
    if (!open) return [];
    const needle = query.toLowerCase();
    const nav: Hit[] = [
      ...NAV.map((n): Hit => ({ key: n.key, kind: "nav", title: n.label, sub: "Раздел", href: n.href })),
      { key: "waiting", kind: "nav", title: "От тебя", sub: "Что ждёт твоего решения", href: href.waiting() },
      { key: "settings", kind: "nav", title: "Настройки", sub: "Подписки, роли, папки и всё остальное", href: href.settings() },
    ];
    // Разделы настроек — только по запросу, и ищутся ещё и по пояснению: «лимит» ведёт в «Подписки»
    const settings = (SECTIONS as readonly Section[]).filter((x) => matches(q, [x.title, x.about, x.words])).map<Hit>((x) => ({ key: `settings-${x.id}`, kind: "nav", title: x.title, sub: `Настройки · ${x.about}`, href: href.settings(x.id) }));
    const actions: Hit[] = [
      { key: "new-session", kind: "action", title: "Новая сессия…", sub: "Запустить агента в проекте", href: "action:new-session" },
      { key: "jarvis-pass", kind: "action", title: "Обход Джарвиса", sub: "Сводка: кто ждёт, лимит, что зависло", href: "action:pass" },
    ];
    const named = (h: Hit) => h.title.toLowerCase().includes(needle);
    // Снимка нет — искать не в чем. Вопрос модели здесь не предлагаем: он встал бы первым только потому, что список ещё пуст
    if (!snap) return needle ? [...nav.filter(named), ...settings] : [...nav, ...actions];
    const words = needle.split(/\s+/).filter(Boolean);
    const match = (s: string) => words.every((w) => s.includes(w));
    const projects = snap.projects
      .filter((p) => !needle || match(`${p.name} ${p.about ?? ""}`.toLowerCase()))
      .slice(0, needle ? 6 : 4)
      .map<Hit>((p) => ({ key: p.id, kind: "project", title: p.name, sub: p.where ?? p.about ?? `${p.sessions} сессий`, href: href.project(p.id) }));
    const pname = new Map(snap.projects.map((p) => [p.id, p.name]));
    const matched = pinnedFirst(snap.sessions.filter(search.match), pins);
    const visible = matched.slice(0, needle ? 8 : 5);
    // В ответе ядра могут прийти сразу восемь более свежих совпадений по репликам.
    if (selected.startsWith("session:") && visible.length) {
      const current = matched.find((s) => "session:" + s.id === selected);
      if (current && !visible.includes(current)) visible[visible.length - 1] = current;
    }
    const sessions = visible.map<Hit>((s) => ({ key: s.id, kind: "session", title: s.title, sub: `${pins.has(s.id) ? "Закреплена · " : ""}${pname.get(s.project) ?? "—"} · ${ago(s.lastAt)}`, href: href.session(s.id) }));
    if (!needle) return [...nav, ...projects, ...sessions, ...actions];
    // Вопрос последним, как в прежней палитре. Получатель — открытый ведущий, обход ведёт Джарвис.
    const ask: Hit[] = needle.length > 2 ? [{ key: "ask", kind: "ask", title: `${activeLead === SENIOR ? "Спросить Джарвиса" : known ? `Спросить помощника ${leadName}` : "Спросить помощника"}: «${q.trim()}»`, sub: "Отправить в разговор · стрелка вверх из начала списка", href: "action:ask" }] : [];
    const commandHits = commands.hints.map<Hit>((h) => ({
      kind: "command", key: h.key, title: h.title, project: project?.id, href: h.put,
      sub: [project?.name, "В новую сессию", h.about].filter(Boolean).join(" · "),
    }));
    const terms = needle.replace(/^\//, "").split(/\s+/).filter(Boolean);
    const buttons = (actionList?.id === actionId ? actionList.data?.commands ?? [] : [])
      .filter((c) => terms.every((w) => (c.title + " " + c.command).toLowerCase().includes(w)))
      .slice(0, 8).map<Hit>((c) => ({
        kind: "action", key: "project-" + c.id, title: c.title, sub: project?.name + " · К командам проекта",
        href: href.project(actionId) + "?to=commands",
      }));
    if (commandsOnly) {
      const term = needle.slice(1);
      return [...actions.filter((h) => h.title.toLowerCase().includes(term)), ...buttons, ...commandHits, ...ask];
    }
    const fileHits = (files?.matches ?? []).slice(0, fileLimit).map<Hit>((f) => ({
      kind: "file", key: f.project + "/" + f.file, title: f.file.split("/").at(-1)!, sub: pname.get(f.project) + " · " + f.file,
      project: f.project, href: f.file,
    }));
    if (filesOnly) return [...fileHits, ...ask];
    const byId = new Map(snap.sessions.map((s) => [s.id, s.title]));
    const text = (deep?.found ?? []).slice(0, 8).flatMap<Hit>((f) => {
      const p = f.places[0];
      return p ? [{ kind: "text", key: f.id, title: p.cut, sub: byId.get(f.id) ?? "Разговор", href: href.session(f.id, p.t) }] : [];
    });
    return [...nav.filter(named), ...settings, ...projects, ...sessions, ...actions.filter(named), ...buttons, ...text, ...fileHits, ...commandHits, ...ask];
  }, [open, query, q, selected, snap, activeLead, known, leadName, search.match, pins, files, fileLimit, deep, project, commands.hints, commandsOnly, filesOnly, actionId, actionList]);

  const identity = (h: Hit) => h.kind + ":" + h.key;
  const at = selected ? hits.findIndex((h) => identity(h) === selected) : -1;
  const pending = (!!actionId && actionList?.id !== actionId) || search.busy || files?.state === "busy" || deep?.state === "busy" ||
    (query.length >= 2 && ((!commandsOnly && !files) || (!commandsOnly && !filesOnly && !deep))) ||
    (!!where && !!query && !filesOnly && commands.state === "busy");
  const sel = at >= 0 ? at : 0;
  useLayoutEffect(() => {
    // При дозагрузке удерживаем найденное. Вопрос уступает место первому совпадению, пока его не выбрали явно.
    if (!selected && hits[0] && hits[0].kind !== "ask") select(identity(hits[0]));
  }, [selected, hits]);
  useLayoutEffect(() => {
    if (selected) document.getElementById(`${listId}-${sel}`)?.scrollIntoView({ block: "nearest" });
  }, [listId, selected, sel]);
  const failed = (actionList?.id === actionId && !actionList.data) || search.failed || files?.state === "error" || deep?.state === "error" || commands.state === "error";
  const pick = (h: Hit | undefined) => {
    if (!h) return;
    if (h.kind === "file") openFile(h.href, { projectId: h.project });
    else if (h.kind === "command") openNewSession(h.project, h.href);
    else if (h.href === "action:new-session") openNewSession();
    else if (h.href === "action:pass") void askShown(SENIOR, "Обход", route.name === "jarvis");
    else if (h.href === "action:ask") void askShown(activeLead, q.trim(), route.name === "jarvis");
    else go(h.href);
    onClose(true);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      move(sel + 1 < hits.length ? sel + 1 : 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      // По кругу: вопрос модели стоит последним, и до него одно нажатие
      move(sel > 0 ? sel - 1 : Math.max(0, hits.length - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(hits[sel]);
    } else if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
    } else if (e.key === "Tab") {
      e.preventDefault();
      input.current?.focus();
    }
  };

  const icons = { project: FolderKanban, session: MessagesSquare, text: MessagesSquare, file: FileText, command: Terminal, nav: ArrowRight, action: Sparkles, ask: Sparkles };

  return (
    <AnimatePresence>
      {open && (
        <motion.div className="palette-back" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }} onMouseDown={() => onClose()}>
          <motion.div
            className="palette"
            role="dialog"
            aria-modal="true"
            aria-label="Поиск"
            initial={{ opacity: 0, y: -10, scale: 0.985, filter: "blur(6px)" }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
            exit={{ opacity: 0, y: -6, scale: 0.99, filter: "blur(4px)" }}
            transition={{ duration: 0.24, ease }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <label className="palette-input">
              <Search size={17} strokeWidth={1.8} />
              <input
                ref={input}
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                  select("");
                  // Выбор вернулся к первому пункту — и прокрутка туда же, иначе Enter запустит невидимый
                  if (list.current) list.current.scrollTop = 0;
                }}
                onKeyDown={onKey}
                placeholder={phone ? "Разговор, проект, @файл…" : "Разговор, проект, @файл, /команда или страница"}
                role="combobox"
                aria-label="Разговор, проект, @файл, /команда или страница"
                aria-expanded
                aria-controls={listId}
                aria-activedescendant={hits[sel] ? `${listId}-${sel}` : undefined}
              />
              {phone ? (
                <button type="button" className="btn btn-ghost btn-icon" onClick={() => onClose()} aria-label="Закрыть поиск">
                  <X />
                </button>
              ) : (
                <kbd>Esc</kbd>
              )}
            </label>
            {!pending && !hits.some((h) => h.kind !== "ask") && (
              <div className="empty" role="status">
                {failed ? "Часть результатов недоступна. Повтори поиск." : "Ничего не нашлось. Попробуй часть названия."}
              </div>
            )}
            <div className="palette-list" id={listId} ref={list} role="listbox" aria-label="Найденное">
              {hits.map((h, i) => {
                const Icon = icons[h.kind];
                return (
                  <Fragment key={identity(h)}>
                    {categories[h.kind] && hits[i - 1]?.kind !== h.kind && <div role="presentation" className="palette-group">{categories[h.kind]}</div>}
                    <button
                      tabIndex={-1}
                      id={`${listId}-${i}`}
                      type="button"
                      role="option"
                      aria-selected={i === sel}
                      className={`palette-hit ${i === sel ? "is-sel" : ""} ${h.kind === "ask" ? "is-ask" : ""}`}
                      onMouseMove={(e) => (e.movementX || e.movementY) && select(identity(h))}
                      onClick={() => pick(h)}
                    >
                      <Icon size={16} strokeWidth={1.7} className="faint" />
                      <span className="palette-text">
                        <span className="clip">{h.title}</span>
                        <span className="faint clip">{h.sub}</span>
                      </span>
                      {i === sel && <CornerDownLeft size={14} className="faint" />}
                    </button>
                  </Fragment>
                );
              })}
            </div>
            <div className="palette-status" role="status">
              {pending ? "Ищу…" : failed ? "Часть результатов недоступна" : files?.cut ? "Показана часть файлов · уточни запрос" : "↑ ↓ выбрать · Enter открыть · Esc закрыть"}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
