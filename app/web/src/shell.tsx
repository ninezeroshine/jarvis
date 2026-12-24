// Оболочка: остров сверху (навигация, единый счётчик, объявления) и палитра Ctrl K.
import { AnimatePresence, motion } from "motion/react";
import { ArrowRight, Boxes, CornerDownLeft, FolderKanban, Gauge, KeyRound, MessagesSquare, Power, RotateCw, Search, Settings2, Sparkles, TriangleAlert } from "lucide-react";
import { openNewSession, restartCore, shutdownCore } from "./lib/control.ts";
import { askShown, showLead, useActiveLead, useLead, useLeadName } from "./lib/leads.ts";
import { createPortal } from "react-dom";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { go, href, section, useRoute } from "./lib/router.ts";
import { announce, useStore } from "./lib/store.ts";
import { ago } from "./lib/format.ts";
import { SENIOR, liveGroups, shownAnn } from "./lib/derive.ts";
import { Rolling, SwapText, ease, springIsland, springSnap, useNow } from "./ui/primitives.tsx";
import { PauseHeavyButton } from "./ui/PauseHeavy.tsx";
import { SECTIONS, type Section } from "./ui/settings/registry.tsx";
import { UpdateNotice, useFreshUpdate } from "./ui/settings/Updates.tsx";
import { matches } from "./lib/settings.ts";

const NAV = [
  { key: "jarvis", label: "Джарвис", href: href.jarvis(), icon: Sparkles },
  { key: "bridge", label: "Монитор", href: href.monitor(), icon: Gauge },
  { key: "projects", label: "Проекты", href: href.projects(), icon: FolderKanban },
  { key: "sessions", label: "Сессии", href: href.sessions(), icon: MessagesSquare },
  { key: "arsenal", label: "Арсенал", href: href.arsenal(), icon: Boxes },
  { key: "keys", label: "Ключи", href: href.keys(), icon: KeyRound },
] as const;

/** covered — поверх панели открыто окно: остров не нажимается, а строки диктору остаются — ими говорит и отказ окна. */
export function Island({ onSearch, covered }: { onSearch: () => void; covered: boolean }) {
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
  const behind = useStore((s) => s.snap?.updates?.items.some((i) => i.behind)) ?? false;
  const now = useNow(30e3);
  // На телефоне разделы прокручиваются: открытый не должен остаться за краем
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    nav.current?.querySelector(".is-on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [sec]);
  const groups = liveGroups(live, now, runs);
  const working = groups.working.length;
  const turn = groups.waiting.length + groups.decisions.length;

  const down = conn === "down" || (!hasSnap && !!error);
  const firstIndex = indexing?.firstRun && indexing.running;
  const outdated = !down && !!sys?.coreOutdated;
  const problem = down ? undefined : sys?.problems?.[0];
  // Объявление выше индекса: это ответ на действие владельца, а первая индексация идёт минутами
  const row = down ? "down" : ann ? "ann" : firstIndex ? "index" : problem ? "problem" : outdated ? "outdated" : fresh ? "update" : null;
  // Стоячая строка держится минутами и днями, поэтому занимает место: содержимое сдвигается под неё (shell.css, --island-row).
  // Объявление живёт секунды и ложится поверх: дёргать ради него всю страницу хуже
  const standing = !!(down || firstIndex || problem || outdated || fresh);
  const said = ann ? [ann.title, ann.detail].filter(Boolean).join(". ") : "";
  const annBody = ann && (
    <>
      <span className={`dot ${ann.tone === "lime" ? "dot-lime is-live" : ann.tone === "amber" ? "dot-amber" : ann.tone === "coral" ? "dot-coral" : ""}`} />
      <SwapText text={ann.title} className="island-ann-title" />
      {ann.detail && <SwapText text={ann.detail} className="muted clip" />}
    </>
  );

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

  return (
    <header className={`island-wrap ${standing ? "has-row" : ""}`}>
      <div className={`island ${down ? "is-down" : ""}`}>
        <div className="island-bar" inert={covered}>
          <a className="island-mark" href={href.jarvis()} aria-label="Jarvis — главный экран">
            <span className={`dot ${down ? "dot-coral" : "dot-lime"} ${working && !down ? "is-live" : ""}`} />
            <span>Jarvis</span>
          </a>
          <nav className="island-nav" ref={nav}>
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
          <a className="island-count" href={href.monitor()} data-tip-below data-tip="Работают · ждут тебя (открыть Монитор)">
            <span className={`dot dot-lime ${working ? "is-live" : ""}`} />
            <Rolling value={String(working)} />
            <span className="island-sep" />
            <span className="dot dot-amber" />
            <Rolling value={String(turn)} />
          </a>
          <button className="island-search" onClick={onSearch} aria-label="Поиск по проектам и сессиям">
            <Search size={15} strokeWidth={1.8} />
            <kbd>Ctrl K</kbd>
          </button>
          <a className={`island-power ${sec === "settings" ? "is-open" : ""}`} href={href.settings(behind ? "updates" : undefined)} aria-label={behind ? "Настройки: вышли обновления" : "Настройки"} aria-current={sec === "settings" ? "page" : undefined} data-tip-below data-tip-end data-tip={behind ? "Настройки: вышли обновления программ" : "Настройки"}>
            <Settings2 size={15} strokeWidth={1.8} />
            {behind && <span className="power-dot" />}
          </a>
          <SystemMenu down={down} now={now} onRestart={() => void doRestart()} />
        </div>
        <AnimatePresence initial={false}>
          {row && (
            <motion.div key="row" className="island-row-wrap" inert={covered} initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={springIsland}>
              {row === "down" && (
                <div className="island-row tone-coral">
                  <TriangleAlert size={15} />
                  <span>Ядро не отвечает.</span>
                  <span className="muted">
                    Открой ярлык «Jarvis» — панель подхватит сама.
                  </span>
                </div>
              )}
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
                    <button type="button" className="btn btn-sm island-act" onClick={() => void doRestart()}>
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
                  <span>Собираю индекс истории</span>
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

/** Компактный пульт ядра в острове: аптайм, перезапуск и безопасное выключение в 2 клика. */
function SystemMenu({ down, now, onRestart }: { down: boolean; now: number; onRestart: () => void }) {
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

  const doShutdown = async () => {
    if (!confirmOff) {
      setConfirmOff(true);
      return;
    }
    setOpen(false);
    const res = await shutdownCore();
    if (res) announce({ tone: "plain", title: "Jarvis выключен", detail: "Сессии и кэш сохранены" });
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
                  <div className="sys-title">{down ? "Ядро выключено" : sys?.coreOutdated ? "Ядро устарело" : "Ядро работает"}</div>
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
                  <button type="button" className={`smenu-action ${confirmOff ? "is-danger" : ""}`} onClick={() => void doShutdown()}>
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

interface Hit {
  key: string;
  kind: "nav" | "project" | "session" | "action";
  title: string;
  sub: string;
  href: string;
}

export function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const snap = useStore((s) => s.snap);
  const activeLead = useActiveLead();
  const known = useLead(activeLead);
  const leadName = useLeadName(activeLead);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  /** Выбор с клавиатуры: список докручивается до пункта. */
  const move = (i: number) => {
    setSel(i);
    document.getElementById(`${listId}-${i}`)?.scrollIntoView({ block: "nearest" });
  };

  useEffect(() => {
    if (open) {
      setQ("");
      setSel(0);
      requestAnimationFrame(() => input.current?.focus());
    }
  }, [open]);

  const hits = useMemo<Hit[]>(() => {
    const needle = q.trim().toLowerCase();
    const nav: Hit[] = [
      ...NAV.map((n): Hit => ({ key: n.key, kind: "nav", title: n.label, sub: "Раздел", href: n.href })),
      { key: "settings", kind: "nav", title: "Настройки", sub: "Подписки, роли, папки и всё остальное", href: href.settings() },
    ];
    // Разделы настроек — только по запросу, и ищутся ещё и по пояснению: «лимит» ведёт в «Подписки»
    const settings = (SECTIONS as readonly Section[]).filter((x) => matches(q, [x.title, x.about, x.words])).map<Hit>((x) => ({ key: `settings-${x.id}`, kind: "nav", title: x.title, sub: `Настройки · ${x.about}`, href: href.settings(x.id) }));
    const actions: Hit[] = [
      { key: "new-session", kind: "action", title: "Новая сессия…", sub: "Запустить агента в проекте", href: "action:new-session" },
      { key: "jarvis-pass", kind: "action", title: "Обход Джарвиса", sub: "Сводка: кто ждёт, лимит, что зависло", href: "action:pass" },
    ];
    // Вопрос из палитры уходит последней открытой вкладке, обход — только Джарвису: его ведёт старший
    if (needle.length > 2) actions.unshift({ key: "ask", kind: "action", title: `${activeLead === SENIOR ? "Спросить Джарвиса" : known ? `Спросить помощника ${leadName}` : "Спросить помощника"}: «${q.trim()}»`, sub: "Enter — отправить в разговор", href: "action:ask" });
    if (!snap) return [...actions, ...nav];
    const words = needle.split(/\s+/).filter(Boolean);
    const match = (s: string) => words.every((w) => s.includes(w));
    const projects = snap.projects
      .filter((p) => !needle || match(`${p.name} ${p.about ?? ""}`.toLowerCase()))
      .slice(0, needle ? 6 : 4)
      .map<Hit>((p) => ({ key: p.id, kind: "project", title: p.name, sub: p.where ?? p.about ?? `${p.sessions} сессий`, href: href.project(p.id) }));
    const pname = new Map(snap.projects.map((p) => [p.id, p.name]));
    const sessions = snap.sessions
      .filter((s) => !needle || match(`${s.title} ${s.firstPrompt ?? ""} ${pname.get(s.project) ?? ""}`.toLowerCase()))
      .slice(0, needle ? 8 : 5)
      .map<Hit>((s) => ({ key: s.id, kind: "session", title: s.title, sub: `${pname.get(s.project) ?? "—"} · ${ago(s.lastAt)}`, href: href.session(s.id) }));
    const acts = needle ? actions.filter((a) => a.key === "ask" || a.title.toLowerCase().includes(needle)) : actions;
    return [...acts, ...(needle ? nav.filter((n) => n.title.toLowerCase().includes(needle)) : []), ...settings, ...projects, ...sessions];
  }, [q, snap, activeLead, known, leadName]);

  const route = useRoute();
  const pick = (h: Hit | undefined) => {
    if (!h) return;
    if (h.href === "action:new-session") openNewSession();
    else if (h.href === "action:pass") void askShown(SENIOR, "Обход", route.name === "jarvis");
    else if (h.href === "action:ask") void askShown(activeLead, q.trim(), route.name === "jarvis");
    else go(h.href);
    onClose();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      move(Math.max(0, Math.min(hits.length - 1, sel + 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      move(Math.max(0, sel - 1));
    } else if (e.key === "Enter") pick(hits[sel]);
    else if (e.key === "Escape") onClose();
  };

  const icon = (k: Hit["kind"]) => (k === "project" ? FolderKanban : k === "session" ? MessagesSquare : k === "action" ? Sparkles : ArrowRight);

  return (
    <AnimatePresence>
      {open && (
        <motion.div className="palette-back" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }} onMouseDown={onClose}>
          <motion.div
            className="palette"
            role="dialog"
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
                  setSel(0);
                  // Выбор вернулся к первому пункту — и прокрутка туда же, иначе Enter запустит невидимый
                  if (list.current) list.current.scrollTop = 0;
                }}
                onKeyDown={onKey}
                placeholder="Проект, сессия или раздел"
                role="combobox"
                aria-label="Проект, сессия или раздел"
                aria-expanded
                aria-controls={listId}
                aria-activedescendant={hits.length ? `${listId}-${sel}` : undefined}
              />
              <kbd>Esc</kbd>
            </label>
            {hits.length === 0 && (
              <div className="empty" role="status">
                Ничего не нашлось. Попробуй часть названия.
              </div>
            )}
            <div className="palette-list" id={listId} ref={list} role="listbox" aria-label="Найденное">
              {hits.map((h, i) => {
                const Icon = icon(h.kind);
                return (
                  <button
                    key={`${h.kind}-${h.key}`}
                    id={`${listId}-${i}`}
                    type="button"
                    role="option"
                    aria-selected={i === sel}
                    className={`palette-hit ${i === sel ? "is-sel" : ""}`}
                    onMouseMove={(e) => (e.movementX || e.movementY) && setSel(i)}
                    onClick={() => pick(h)}
                  >
                    <Icon size={16} strokeWidth={1.7} className="faint" />
                    <span className="palette-text">
                      <span className="clip">{h.title}</span>
                      <span className="faint clip">{h.sub}</span>
                    </span>
                    {i === sel && <CornerDownLeft size={14} className="faint" />}
                  </button>
                );
              })}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
