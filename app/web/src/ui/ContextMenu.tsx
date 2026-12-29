// Меню элемента по правой кнопке, клавише меню, Shift+F10 и кнопке «⋯». Один экземпляр на панель (App.tsx),
// рисуется порталом в body. Пункты объявлены в lib/menu.ts; здесь — разметка, клавиатура и то, чем пункты действуют:
// те же функции владельца из lib/control.ts, что у кнопок на страницах. Подключение к элементу — {...menuProps(вид, предмет)}.
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Archive, ArrowUpRight, Check, ChevronsUpDown, CircleDot, CircleStop, ClipboardList, Copy, Crosshair, Download, ExternalLink, Folder, FolderKanban, FolderOpen, Hash,
  History, Image, Link2, ListPlus, MessageSquare, MessagesSquare, MoreHorizontal, Pause, Play, Quote, ScrollText, Share2, ShieldQuestion, Sparkles, Star, Undo2,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import type { ProjectStatus, RunItem, RunView, StepDetail } from "../lib/types.ts";
import {
  MENUS, byLetter, closeMenu, inEditable, isMenuKey, menuTitle, openMenu, placeMenu, press, quoteTarget, selectionItems, setReplyTarget, useMenuRequest,
  wantsNative, type IconKey, type MenuEntry, type MenuEnv, type MenuItem, type MenuKind, type MenuRequest, type ReplyTarget, type Subjects,
} from "../lib/menu.ts";
import { askShown, showLead, useActiveLead, useLeads } from "../lib/leads.ts";
import { SENIOR, leadName, leadOf } from "../lib/derive.ts";
import { AWAY } from "../lib/away.ts";
import { addTask, ensureThread, fetchStep, interruptRun, openFolder, openNewSession, setProjectStatus, setUi, stopRun, useThread } from "../lib/control.ts";
import { diskDownload, diskRaw, openFile, reveal, save } from "../lib/files.ts";
import { share, shareable } from "../lib/share.ts";
import { announce, useStore } from "../lib/store.ts";
import { go, href, useRoute } from "../lib/router.ts";
import { ago } from "../lib/format.ts";
import { ease } from "./primitives.tsx";

export const ICON: Record<IconKey, typeof Copy> = {
  open: ArrowUpRight, newtab: ExternalLink, copy: Copy, link: Link2, folder: Folder, stop: CircleStop, pause: Pause, message: MessageSquare,
  survey: ClipboardList, decision: ShieldQuestion, history: History, project: FolderKanban, quote: Quote, reuse: Undo2, task: ListPlus,
  ask: Sparkles, preview: ChevronsUpDown, image: Image, session: MessagesSquare, play: Play, pinned: Star, active: CircleDot, paused: Pause, archived: Archive,
  output: ScrollText, goto: Crosshair, explorer: FolderOpen, section: Hash, download: Download, share: Share2,
};
const STATUS_WORD: Record<ProjectStatus, string> = { pinned: "ключевой", active: "в работе", paused: "на паузе", archived: "в архиве" };

// ---------- подключение к элементу ----------

/** Когда меню открыла клавиша: событие contextmenu, которое браузер пришлёт следом, не должно открыть второе. */
let keyAt = 0;

/** Выделенный текст целиком, если выделение задевает элемент. Длинное не режется: цитату выключает selectionItems со словами. */
function selectionIn(el: HTMLElement): string | undefined {
  const s = window.getSelection();
  if (!s || s.isCollapsed || !s.rangeCount) return undefined;
  const text = s.toString().trim();
  if (!text) return undefined;
  return el.contains(s.getRangeAt(0).commonAncestorContainer) || s.containsNode(el, true) ? text : undefined;
}

const focused = () => (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);

/**
 * Обработчики меню для элемента. Не хук: подходит и строкам в цикле. Внутреннее меню побеждает внешнее
 * (defaultPrevented), Shift + правая кнопка и поля ввода остаются браузеру.
 */
export function menuProps<K extends MenuKind>(kind: K, subject: Subjects[K]) {
  return {
    onContextMenu(e: ReactMouseEvent<HTMLElement>) {
      if (e.defaultPrevented) return;
      if (Date.now() - keyAt < 800 || held) return e.preventDefault();
      dropHold();
      if (wantsNative({ shiftKey: e.shiftKey, target: e.target })) return;
      // Долгое касание текста — это выделение: своё меню сняло бы его. Действия шага и реплики — в «⋯» и плашке выделения
      if ((kind === "message" || kind === "tool") && (e.nativeEvent as PointerEvent).pointerType === "touch") return;
      e.preventDefault();
      openMenu({ kind, subject, x: e.clientX, y: e.clientY, back: focused(), selection: selectionIn(e.currentTarget) });
    },
    onKeyDown(e: ReactKeyboardEvent<HTMLElement>) {
      if (e.defaultPrevented || !isMenuKey(e) || inEditable(e.target)) return;
      e.preventDefault();
      keyAt = Date.now();
      const at = (e.target as HTMLElement).getBoundingClientRect();
      openMenu({ kind, subject, x: at.left + 8, y: at.top + Math.min(at.height, 36), back: focused(), selection: selectionIn(e.currentTarget) });
    },
  };
}

// ---------- долгое нажатие ----------

const HOLD_MS = 450;
/** Палец сдвинулся дальше — это прокрутка. */
const HOLD_SLIP = 10;
/** Палец один, поэтому и ожидание одно на панель. */
let waiting: { timer: number; x: number; y: number } | null = null;
/** Меню открыл палец, который ещё не поднялся: нажатие, которое придёт вслед за ним, файл не открывает. */
let held = false;
function dropHold() {
  if (waiting) clearTimeout(waiting.timer);
  waiting = null;
}
function lift() {
  dropHold();
  if (held) setTimeout(() => (held = false), 400);
}

/**
 * Меню файла: то же, что menuProps, и ещё долгое нажатие — iPhone события contextmenu не шлёт. subject — функцией: в
 * тексте один обработчик на все его пути, и какой файл нажали, видно по событию.
 */
export function fileMenuProps(subject: (target: Element) => Subjects["file"] | undefined) {
  const at = (e: { target: EventTarget }) => subject(e.target as Element);
  return {
    onContextMenu(e: ReactMouseEvent<HTMLElement>) {
      const f = at(e);
      if (f) menuProps("file", f).onContextMenu(e);
    },
    onKeyDown(e: ReactKeyboardEvent<HTMLElement>) {
      const f = at(e);
      if (f) menuProps("file", f).onKeyDown(e);
    },
    onPointerDown(e: ReactPointerEvent<HTMLElement>) {
      dropHold();
      held = false;
      const f = e.pointerType === "touch" && e.isPrimary ? at(e) : undefined;
      if (!f) return;
      const { clientX: x, clientY: y } = e;
      const timer = window.setTimeout(() => {
        waiting = null;
        held = true;
        openMenu({ kind: "file", subject: f, x, y, back: focused(), held: true });
      }, HOLD_MS);
      waiting = { timer, x, y };
    },
    onPointerMove(e: ReactPointerEvent<HTMLElement>) {
      if (waiting && Math.hypot(e.clientX - waiting.x, e.clientY - waiting.y) > HOLD_SLIP) dropHold();
    },
    onPointerUp: lift,
    onPointerCancel: lift,
    onClickCapture(e: ReactMouseEvent<HTMLElement>) {
      if (!held) return;
      held = false;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}

/** Кнопка «⋯»: то же меню для сенсорного экрана и для тех, кто про правую кнопку не знает. */
export function MenuButton<K extends MenuKind>({ kind, subject, label, className = "" }: { kind: K; subject: Subjects[K]; label: string; className?: string }) {
  const req = useMenuRequest();
  const ref = useRef<HTMLButtonElement>(null);
  const open = !!req && !!ref.current && req.owner === ref.current;
  return (
    <button
      ref={ref}
      type="button"
      className={`more-btn ${open ? "is-open" : ""} ${className}`}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={`Действия: ${label}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (open) return closeMenu();
        const r = e.currentTarget.getBoundingClientRect();
        openMenu({ kind, subject, x: r.right, y: r.bottom + 6, align: "end", back: e.currentTarget, owner: e.currentTarget });
      }}
    >
      <MoreHorizontal size={14} />
    </button>
  );
}

/**
 * Поле ввода разговора этого запуска: в него встаёт «процитировать в ответ» из меню и «Ответить» с плашки выделения,
 * а send — «Объясни проще», тем же путём, что отправка из этого поля.
 */
export function useReplyTarget(runId: string | null | undefined, t: ReplyTarget) {
  const ref = useRef(t);
  ref.current = t;
  useEffect(() => (runId ? setReplyTarget(runId, { put: (x) => ref.current.put(x), send: (x) => ref.current.send(x) }) : undefined), [runId]);
}

// ---------- само меню ----------

export function ContextMenu() {
  const req = useMenuRequest();
  return createPortal(<AnimatePresence>{req && <MenuPop key={req.n} req={req} />}</AnimatePresence>, document.body);
}

const lastReply = (items: RunItem[] | undefined) => {
  const it = items?.findLast((x) => x.k === "text" && !x.streaming && !!x.text.trim());
  return it?.k === "text" ? it.text : null;
};

/** В буфер обмена: null — получилось, иначе причина словами. Общая для меню и плашки выделения. */
export async function copyText(text: string): Promise<string | null> {
  try {
    await navigator.clipboard.writeText(text);
    return null;
  } catch (e) {
    return (e as Error).message || "буфер обмена недоступен";
  }
}

function MenuPop({ req }: { req: MenuRequest }) {
  const reduce = useReducedMotion();
  const route = useRoute();
  const snap = useStore((s) => s.snap);
  const leads = useLeads();
  const activeLead = useActiveLead();
  // Состав меню — от живого запуска и проекта: пока меню открыто, запуск мог закончить ход
  const subject =
    req.kind === "run"
      ? (snap?.runs.find((r) => r.id === (req.subject as RunView).id) ?? req.subject)
      : req.kind === "project"
        ? (snap?.projects.find((p) => p.id === (req.subject as Subjects["project"]).id) ?? req.subject)
        : req.subject;
  const runId = req.kind === "run" ? (subject as RunView).id : null;
  const thread = useThread(runId);
  useEffect(() => {
    if (runId) ensureThread(runId);
  }, [runId]);
  // Меню на шаге: полный шаг из транскрипта для «скопировать команду / путь / вывод» целиком. Один запрос на открытие.
  const toolKey = req.kind === "tool" ? `${(req.subject as Subjects["tool"]).runId}/${(req.subject as Subjects["tool"]).t.id}` : null;
  const [step, setStep] = useState<{ key: string; d: StepDetail | null } | null>(null);
  useEffect(() => {
    if (!toolKey) return;
    let live = true;
    const [r, s] = toolKey.split("/") as [string, string];
    fetchStep(r, s).then(
      (d) => live && setStep({ key: toolKey, d }),
      () => live && setStep({ key: toolKey, d: null }),
    );
    return () => {
      live = false;
    };
  }, [toolKey]);

  const env: MenuEnv = {
    here: location.hash || "#/",
    go,
    newTab: (h) => void window.open(`${location.pathname}${h}`, "_blank", "noopener"),
    url: (h) => `${location.origin}${location.pathname}${h}`,
    projectName: (id) => (id ? (snap?.projects.find((p) => p.id === id)?.name ?? id) : "без проекта"),
    stop: (id) => stopRun(id),
    interrupt: (id) => interruptRun(id),
    writeTo: (id) => {
      go(href.run(id));
      setUi({ focusRun: { id, n: Date.now() } });
    },
    openJarvis: (lead = activeLead) => showLead(lead, route.name === "jarvis", true),
    // Реплика уходит названному ведущему (или последней вкладке), и его разговор открывается: ответ будет виден там же
    ask: (text, lead = activeLead) => askShown(lead, text, route.name === "jarvis"),
    activeLead,
    leadName: (id) => leadName(id, leads),
    leadOpen: (id) => id === SENIOR || leads.some((l) => l.id === id),
    runLead: (id) => {
      const r = snap?.runs.find((x) => x.id === id);
      return r ? leadOf(r) : null;
    },
    setStatus: async (id, s) => {
      const r = await setProjectStatus(id, s);
      if (r) announce({ tone: "plain", title: `«${snap?.projects.find((p) => p.id === id)?.name ?? id}» — ${STATUS_WORD[s]}`, detail: s === "archived" ? "Проект скрыт из списка; вернуть — в фильтре «Архив»" : undefined });
    },
    newSession: (id) => openNewSession(id),
    addWaiting: async (text) => {
      if ((await addTask(text, "Жду")) !== null) announce({ tone: "lime", title: "Задача в «От тебя»", detail: text, href: href.jarvis() });
    },
    sessions: (id) =>
      (snap?.sessions ?? [])
        .filter((s) => s.project === id)
        .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
        .map((s) => ({ id: s.id, title: s.title, when: ago(s.lastAt) })),
    reply: (id) => (id === runId ? (thread?.loaded ? lastReply(thread.items) : undefined) : null),
    quote: quoteTarget,
    step: (r, s) => (step?.key === `${r}/${s}` ? step.d : undefined),
    runKind: (id) => snap?.runs.find((r) => r.id === id)?.kind ?? null,
    // Проводник открылся бы на домашнем экране: издалека пункта нет
    openFolder: AWAY ? undefined : async (id) => {
      const r = await openFolder(id);
      if (r) announce({ tone: "plain", title: "Открываю в Проводнике", detail: r.name });
    },
    file: (f) => ({
      open: f.open ?? (() => openFile(f.path, { scope: f.scope, line: f.line, was: f.was })),
      save: () => save(diskDownload(f.path, f.scope), f.name),
      share: shareable(f) ? () => share({ name: f.name, kind: f.kind, size: f.size, url: diskRaw(f.path, f.scope) }) : undefined,
      reveal: AWAY ? undefined : () => reveal(f.path, f.scope).then(
        () => announce({ tone: "plain", title: "Открываю в Проводнике", detail: f.name }),
        (e: Error) => announce({ tone: "coral", title: "Проводник не открылся", detail: e.message }),
      ),
    }),
  };

  const own = MENUS[req.kind](subject as never, env);
  const sel = req.selection ? selectionItems(req.selection, req.kind === "message" || req.kind === "tool" ? (subject as Subjects["message"]).runId : null, env) : [];
  const entries: MenuEntry[] = sel.length ? [{ kind: "group", label: `Выделено: «${req.selection!.slice(0, 40)}${req.selection!.length > 40 ? "…" : ""}»` }, ...sel, { kind: "sep" }, ...own] : own;
  const items = entries.filter((x): x is MenuItem => x.kind === "item");
  const usable = (it: MenuItem | undefined) => !!it && (it.copy !== undefined || !!it.run);
  const title = menuTitle(req.kind, subject as never, (id) => leadName(id, leads));

  const pop = useRef<HTMLDivElement>(null);
  const btns = useRef<(HTMLButtonElement | null)[]>([]);
  const [focus, setFocus] = useState(() => Math.max(0, items.findIndex(usable)));
  const [armed, setArmed] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string } | null>(null);

  const close = (back = true) => {
    closeMenu();
    if (back) req.back?.focus();
  };

  // Место — после первой отрисовки, по настоящему размеру; число пунктов меняется, когда догрузилась лента
  useLayoutEffect(() => {
    const el = pop.current;
    if (!el) return;
    setPos(placeMenu({ x: req.x, y: req.y, w: el.offsetWidth, h: el.offsetHeight, vw: window.innerWidth, vh: window.innerHeight, align: req.align }));
  }, [req, entries.length]);

  useEffect(() => {
    if (pos) btns.current[focus]?.focus({ preventScroll: true });
  }, [focus, pos]);

  // Закрывается от клика мимо, прокрутки колесом или пальцем, смены размера, ухода из окна и смены страницы — без возврата
  // фокуса. Именно жест, а не событие scroll: лента работающего агента сама докручивается вниз на каждом новом шаге,
  // и меню над ней схлопывалось бы без действия человека.
  useEffect(() => {
    const away = (e: Event) => {
      const t = e.target as Node | null;
      if (t && (pop.current?.contains(t) || (req.owner as Node | undefined)?.contains?.(t))) return;
      closeMenu();
    };
    const gone = () => closeMenu();
    let down = !!req.held;
    const lifted = () => (down = false);
    const swiped = (e: Event) => !down && away(e);
    // Меняется одна высота — это клавиатура телефона ушла, потому что фокус перешёл в меню
    const width = window.innerWidth;
    const resized = () => window.innerWidth !== width && gone();
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("wheel", away, { capture: true, passive: true });
    window.addEventListener("touchmove", swiped, { capture: true, passive: true });
    window.addEventListener("touchend", lifted, true);
    window.addEventListener("touchcancel", lifted, true);
    window.addEventListener("resize", resized);
    window.addEventListener("blur", gone);
    window.addEventListener("hashchange", gone);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("wheel", away, true);
      window.removeEventListener("touchmove", swiped, true);
      window.removeEventListener("touchend", lifted, true);
      window.removeEventListener("touchcancel", lifted, true);
      window.removeEventListener("resize", resized);
      window.removeEventListener("blur", gone);
      window.removeEventListener("hashchange", gone);
    };
  }, [req]);

  const activate = async (it: MenuItem | undefined) => {
    if (!usable(it) || done) return;
    const p = press(armed, it!);
    setArmed(p.armed);
    if (!p.fire) return;
    if (it!.copy !== undefined) {
      const fail = await copyText(it!.copy);
      if (fail) {
        announce({ tone: "coral", title: "Не скопировалось", detail: fail });
        return close();
      }
      setDone(it!.id);
      setTimeout(() => close(), 650);
      return;
    }
    close();
    void it!.run!();
  };

  const move = (to: number) => {
    setFocus(to);
    setArmed(null);
  };
  const onKey = (e: ReactKeyboardEvent) => {
    // Esc и стрелки — только меню: боковая панель и палитра слушают клавиши на window
    e.stopPropagation();
    const n = items.length;
    if (!n) return;
    const k = e.key;
    if (k === "ArrowDown") move((focus + 1) % n);
    else if (k === "ArrowUp") move((focus - 1 + n) % n);
    else if (k === "Home") move(0);
    else if (k === "End") move(n - 1);
    else if (k === "Enter" || k === " ") void activate(items[focus]);
    else if (k === "Escape" || k === "Tab" || isMenuKey(e)) close();
    else if (k.length === 1 && /\S/.test(k) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const j = byLetter(items.map((x) => x.label), focus, k);
      if (j !== -1) move(j);
    } else return;
    e.preventDefault();
  };

  return (
    <motion.div
      ref={pop}
      className="cmenu"
      role="menu"
      aria-label={title}
      style={{ left: pos?.left ?? req.x, top: pos?.top ?? req.y, transformOrigin: pos?.origin ?? "left top", visibility: pos ? "visible" : "hidden" }}
      initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97, filter: "blur(4px)" }}
      animate={reduce ? { opacity: 1 } : { opacity: 1, scale: 1, filter: "blur(0px)" }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.98, filter: "blur(3px)" }}
      transition={{ duration: reduce ? 0.12 : 0.16, ease }}
      onKeyDown={onKey}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="cmenu-head clip" aria-hidden>
        {title}
      </div>
      {entries.map((e, i) => {
        if (e.kind === "sep") return <div key={`sep-${i}`} className="cmenu-sep" role="separator" />;
        if (e.kind === "group")
          return (
            <div key={`group-${i}`} className="cmenu-group clip" role="presentation">
              {e.label}
            </div>
          );
        const idx = items.indexOf(e);
        const Icon = done === e.id ? Check : ICON[e.icon];
        const isArmed = armed === e.id;
        const radio = e.checked !== undefined;
        return (
          <button
            key={e.id}
            ref={(el) => {
              btns.current[idx] = el;
            }}
            type="button"
            role={radio ? "menuitemradio" : "menuitem"}
            aria-checked={radio ? e.checked : undefined}
            aria-disabled={!usable(e) || undefined}
            tabIndex={-1}
            className={`cmenu-item ${idx === focus ? "is-focus" : ""} ${e.danger ? "is-danger" : ""} ${isArmed ? "is-armed" : ""} ${done === e.id ? "is-done" : ""}`}
            onPointerMove={() => idx !== focus && move(idx)}
            onClick={() => void activate(e)}
          >
            <span className="cmenu-icon">
              <Icon size={14} strokeWidth={1.8} />
            </span>
            <span className="cmenu-body">
              <span className="cmenu-label">{isArmed ? e.confirm : done === e.id ? "Скопировано" : e.label}</span>
              {(isArmed || e.note) && <span className="cmenu-note">{isArmed ? "Нажми ещё раз — любое другое движение отменит" : e.note}</span>}
            </span>
            {e.side && <span className="cmenu-side">{e.side}</span>}
            {e.checked && <Check size={13} className="cmenu-check" />}
            {e.key && !isArmed && <kbd className="cmenu-key">{e.key}</kbd>}
          </button>
        );
      })}
      <div className="cmenu-foot" aria-hidden>
        Shift + правая кнопка — меню браузера
      </div>
    </motion.div>
  );
}
