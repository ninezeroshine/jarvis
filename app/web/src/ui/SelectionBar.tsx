// Плашка действий над выделенным текстом в ленте: «Ответить», «Объясни проще», «Копировать». Один экземпляр на панель
// (App.tsx), рисуется порталом в body. Действия и правила — lib/selection.ts; куда пишут «Ответить» и «Объясни проще» —
// реестр полей ответа в lib/menu.ts (поле того же разговора, что лента). Где выделение считается: внутри элементов
// data-sel="msg" одной области data-sel-scope; data-sel-run у области — запуск, в разговор которого идут действия.
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Check } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { replyTarget, useMenuRequest } from "../lib/menu.ts";
import { placeBar, selectionActions, type ActionSlot, type Box } from "../lib/selection.ts";
import { announce } from "../lib/store.ts";
import { ICON, copyText } from "./ContextMenu.tsx";
import { ease } from "./primitives.tsx";

interface Picked {
  text: string;
  runId: string | null;
  /** Ключ выделения: то же выделение после Esc или меню плашку не возвращает. */
  key: string;
  whole: Box;
  end: Box;
  view: Box;
}

const elOf = (n: Node | null) => (n instanceof Element ? n : (n?.parentElement ?? null));
const msgOf = (n: Node | null) => elOf(n)?.closest<HTMLElement>('[data-sel="msg"]') ?? null;
const boxOf = (r: DOMRect | { left: number; top: number; right: number; bottom: number }): Box => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });

/** Выделение в сообщениях одной ленты или null. */
function pick(): Picked | null {
  const s = window.getSelection();
  if (!s || s.isCollapsed || !s.rangeCount) return null;
  const range = s.getRangeAt(0);
  const start = msgOf(range.startContainer);
  const scope = start?.closest<HTMLElement>("[data-sel-scope]");
  if (!start || !scope) return null;
  // Тройной клик кончает выделение в начале следующего блока: тогда конец — последнее задетое сообщение этой ленты
  let end = msgOf(range.endContainer);
  if (!end && range.endOffset === 0 && scope.contains(range.endContainer))
    end = [...scope.querySelectorAll<HTMLElement>('[data-sel="msg"]')].filter((m) => range.intersectsNode(m)).at(-1) ?? null;
  if (!end || end.closest("[data-sel-scope]") !== scope) return null;
  const text = s.toString().trim();
  if (!text) return null;
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  const whole = range.getBoundingClientRect();
  if (!rects.length && !whole.width) return null;
  const last = rects.at(-1) ?? whole;
  const port = scope.closest<HTMLElement>("[data-scroll]")?.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const view: Box = port
    ? { left: Math.max(0, port.left), top: Math.max(0, port.top), right: Math.min(vw, port.right), bottom: Math.min(vh, port.bottom) }
    : { left: 0, top: 0, right: vw, bottom: vh };
  const runId = scope.dataset.selRun || null;
  return { text, runId, key: `${runId ?? ""}\u0000${text}`, whole: boxOf(whole), end: boxOf(last), view };
}

export function SelectionBar() {
  const [sel, setSel] = useState<Picked | null>(null);
  const menu = useMenuRequest();
  const down = useRef(false);
  const dismissed = useRef<string | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLElement | null>(null);
  const shown = useRef(false);
  const current = useRef<Picked | null>(null);
  shown.current = !!sel;
  current.current = sel;

  const hide = (dismiss: boolean) => {
    if (dismiss && sel) dismissed.current = sel.key;
    setSel(null);
  };

  // Слушатели окна: показ после отпущенной кнопки и после выделения с клавиатуры, перестановка при прокрутке
  useEffect(() => {
    let timer = 0;
    let frame = 0;
    const update = () => {
      const p = pick();
      if (!p) {
        dismissed.current = null;
        return setSel(null);
      }
      if (p.key === dismissed.current) return setSel(null);
      dismissed.current = null;
      setSel(p);
    };
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && bar.current?.contains(e.target)) return;
      if (e.button === 0) down.current = true;
      if (shown.current) setSel(null);
    };
    const onUp = () => {
      if (!down.current) return;
      down.current = false;
      clearTimeout(timer);
      timer = window.setTimeout(update, 0);
    };
    // Выделение тянут мышью — молчим до отпускания; с клавиатуры — показ, когда клавиши стихли
    const onChange = () => {
      if (down.current) return;
      clearTimeout(timer);
      timer = window.setTimeout(update, 160);
    };
    // Прокрутка и смена размера: только перестановка; выделение ушло из видимой части ленты — плашка прячется до возврата
    const onMove = () => {
      if (!shown.current) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const p = pick();
        if (p && p.key !== dismissed.current) setSel(p);
      });
    };
    const onMenu = () => {
      if (!shown.current) return;
      dismissed.current = current.current?.key ?? null;
      setSel(null);
    };
    document.addEventListener("selectionchange", onChange);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    window.addEventListener("scroll", onMove, { capture: true, passive: true });
    window.addEventListener("resize", onMove);
    window.addEventListener("contextmenu", onMenu, true);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", onChange);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
      window.removeEventListener("contextmenu", onMenu, true);
    };
  }, []);

  // Открытое меню элемента главнее: плашка уходит и после закрытия меню не возвращается, пока выделение то же
  useEffect(() => {
    if (!menu || !current.current) return;
    dismissed.current = current.current.key;
    setSel(null);
  }, [menu]);

  // Клавиатура: Esc прячет; Tab из ленты (фокус не в поле и не на кнопке вне ленты) ведёт на первую кнопку плашки
  useEffect(() => {
    if (!sel) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const inside = bar.current?.contains(document.activeElement);
        dismissed.current = sel.key;
        setSel(null);
        if (inside) back.current?.focus({ preventScroll: true });
        return;
      }
      if (e.key !== "Tab" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
      const a = document.activeElement;
      if (bar.current?.contains(a) || bar.current?.hasAttribute("data-hidden")) return;
      if (a && a !== document.body && !a.closest("[data-sel-scope]")) return;
      const first = bar.current?.querySelector<HTMLButtonElement>("button:not([disabled])");
      if (!first) return;
      e.preventDefault();
      back.current = a instanceof HTMLElement && a !== document.body ? a : null;
      first.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [sel]);

  const slots = sel ? selectionActions(sel.text, { reply: !!(sel.runId && replyTarget(sel.runId)) }) : [];
  return createPortal(<AnimatePresence>{sel && slots.length > 0 && <Bar key={sel.key} sel={sel} slots={slots} barRef={bar} onDone={hide} back={back} />}</AnimatePresence>, document.body);
}

function Bar({
  sel, slots, barRef, onDone, back,
}: {
  sel: Picked; slots: ActionSlot[]; barRef: RefObject<HTMLDivElement | null>; onDone: (dismiss: boolean) => void; back: RefObject<HTMLElement | null>;
}) {
  const reduce = useReducedMotion();
  const [pos, setPos] = useState<{ left: number; top: number; side: "above" | "below" } | null>(null);
  const [copied, setCopied] = useState(false);
  const [said, setSaid] = useState("");
  const off = slots.find((s) => s.off)?.off;

  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    setPos(placeBar({ whole: sel.whole, end: sel.end, view: sel.view, w: el.offsetWidth, h: el.offsetHeight, vw: window.innerWidth, vh: window.innerHeight }));
  }, [sel, barRef, off]);

  const run = async (slot: ActionSlot) => {
    if (slot.off) return;
    const a = slot.action;
    const text = a.text(sel.text);
    if (a.does === "copy") {
      const fail = await copyText(text);
      if (fail) return announce({ tone: "coral", title: "Не скопировалось", detail: fail });
      setCopied(true);
      setSaid("Скопировано");
      setTimeout(() => setCopied(false), 1200);
      return;
    }
    const target = sel.runId ? replyTarget(sel.runId) : undefined;
    onDone(true);
    if (!target) return announce({ tone: "amber", title: "Поле ответа закрыто", detail: "Открой разговор заново и выдели текст ещё раз" });
    if (a.does === "reply") target.put(text);
    else void target.send(text);
  };

  // Стрелки ходят по кнопкам; Tab с краёв уводит фокус обратно туда, откуда пришёл, и прячет плашку
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const btns = [...(barRef.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])") ?? [])];
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      btns[(i + (e.key === "ArrowRight" ? 1 : -1) + btns.length) % btns.length]?.focus();
    } else if (e.key === "Tab" && ((e.shiftKey && i === 0) || (!e.shiftKey && i === btns.length - 1))) {
      e.preventDefault();
      onDone(true);
      back.current?.focus({ preventScroll: true });
    }
  };

  return (
    <motion.div
      ref={barRef}
      className={`selbar ${pos ? `is-${pos.side}` : ""}`}
      data-hidden={pos ? undefined : ""}
      role="toolbar"
      aria-label="Действия с выделенным текстом"
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? "visible" : "hidden" }}
      initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.96, filter: "blur(3px)" }}
      animate={reduce ? { opacity: 1 } : { opacity: 1, scale: 1, filter: "blur(0px)" }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.98, filter: "blur(2px)" }}
      transition={{ duration: reduce ? 0.1 : 0.14, ease }}
      // Нажатие по плашке не снимает выделение и не забирает фокус у поля
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onKeyDown={onKey}
    >
      <div className="selbar-row">
        {slots.map((s) => {
          const done = copied && s.action.does === "copy";
          const Icon = done ? Check : ICON[s.action.icon];
          return (
            <button
              key={s.action.id}
              type="button"
              className={`selbar-btn ${done ? "is-done" : ""}`}
              disabled={!!s.off}
              aria-describedby={s.off ? "selbar-off" : undefined}
              onClick={() => void run(s)}
            >
              <Icon size={13} strokeWidth={1.9} aria-hidden />
              <span>{done ? "Скопировано" : s.action.label}</span>
            </button>
          );
        })}
      </div>
      {off && (
        <div id="selbar-off" className="selbar-note">
          {off}
        </div>
      )}
      <span className="sr-only" aria-live="polite">
        {said}
      </span>
    </motion.div>
  );
}
