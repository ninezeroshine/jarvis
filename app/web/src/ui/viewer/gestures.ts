// Пальцы и клавиши просмотрщика. useZoom — масштаб содержимого в прокручиваемом окне: щипок, двойное касание, Ctrl + колесо;
// listen — листание соседних файлов смахиванием и стрелками, снимок ещё и закрывается смахиванием вниз. Жесты читаются
// событиями touch: когда браузер начинает прокрутку сам, события pointer обрываются, а эти идут дальше.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { calm } from "./grow.ts";
import { focusOn } from "./parts.tsx";

/** Где пальцы: расстояние между ними и середина относительно окна. */
function between(t: TouchList, el: Element) {
  const r = el.getBoundingClientRect(), [a, b] = [t[0]!, t[1]!];
  return { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), x: (a.clientX + b.clientX) / 2 - r.left, y: (a.clientY + b.clientY) / 2 - r.top };
}
const TAP = { ms: 320, px: 28 };

/**
 * Масштабируется элемент с data-zoom внутри box: вызывающий задаёт ему размер по scale. Точка под пальцами или курсором
 * остаётся на месте. fit — масштаб «вписано» для окна такого размера, near — куда ведёт двойное касание. active: false —
 * сосед в галерее: клавиш он не берёт, а увеличенный снимок, с которого ушли, снова вписан.
 */
export function useZoom({ active = true, ...o }: { fit: (room: { w: number; h: number }) => number; near: (fit: number) => number; min: number; max: number; active?: boolean }) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  /** null — вписано в окно. */
  const [zoom, setZoom] = useState<number | null>(null);
  const hold = useRef<{ fx: number; fy: number; x: number; y: number } | null>(null);
  const fit = room.w ? o.fit(room) : 1;
  const scale = zoom ?? fit;

  /** Точка (x, y) окна при новом масштабе окажется в (toX, toY). */
  const zoomTo = (next: number | null, x = room.w / 2, y = room.h / 2, toX = x, toY = y) => {
    const inner = box?.querySelector("[data-zoom]")?.getBoundingClientRect(), view = box?.getBoundingClientRect();
    if (inner?.width && view) hold.current = { fx: (view.left + x - inner.left) / inner.width, fy: (view.top + y - inner.top) / inner.height, x: toX, y: toY };
    setZoom(next === null ? null : Math.min(o.max, Math.max(Math.min(o.min, fit), next)));
  };
  const toggle = (x: number, y: number) => zoomTo(zoom === null ? o.near(fit) : null, x, y);
  useLayoutEffect(() => {
    const h = hold.current, el = box?.querySelector<HTMLElement>("[data-zoom]");
    hold.current = null;
    if (!h || !box || !el) return;
    box.scrollLeft = el.offsetLeft + h.fx * el.offsetWidth - h.x;
    box.scrollTop = el.offsetTop + h.fy * el.offsetHeight - h.y;
  });

  const now = useRef({ zoomTo, toggle, scale, fit });
  now.current = { zoomTo, toggle, scale, fit };
  useLayoutEffect(() => {
    if (active) focusOn(box);
    else setZoom(null);
  }, [box, active]);
  useLayoutEffect(() => {
    if (!box) return;
    const sizes = new ResizeObserver(() => setRoom({ w: box.clientWidth, h: box.clientHeight }));
    sizes.observe(box);
    // Слушатели свои, а не React: у него они пассивные и не отменили бы масштаб всей страницы
    const stop = new AbortController(), on = { signal: stop.signal, passive: false };
    box.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = box.getBoundingClientRect();
      now.current.zoomTo(now.current.scale * Math.exp(-e.deltaY / 400), e.clientX - r.left, e.clientY - r.top);
    }, on);
    let pinch: { d: number; scale: number; x: number; y: number } | null = null;
    let tap = { at: 0, x: 0, y: 0 }, down = { x: 0, y: 0 };
    box.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) pinch = { ...between(e.touches, box), scale: now.current.scale };
      else if (e.touches.length === 1) down = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY };
    }, on);
    box.addEventListener("touchmove", (e) => {
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      const to = between(e.touches, box), next = (pinch.scale * to.d) / pinch.d;
      // Почти вписанное — вписано: иначе лишний процент не дал бы листать
      now.current.zoomTo(next <= now.current.fit * 1.15 ? null : next, pinch.x, pinch.y, to.x, to.y);
      pinch = { ...pinch, x: to.x, y: to.y };
    }, on);
    box.addEventListener("touchend", (e) => {
      if (e.touches.length) return;
      const was = pinch, t = e.changedTouches[0]!;
      pinch = null;
      const near = (p: { x: number; y: number }) => Math.hypot(t.clientX - p.x, t.clientY - p.y) < TAP.px;
      if (was || !near(down)) return void (tap = { at: 0, x: 0, y: 0 });
      if (e.timeStamp - tap.at > TAP.ms || !near(tap)) return void (tap = { at: e.timeStamp, x: t.clientX, y: t.clientY });
      // Отменённое касание не станет ещё и двойным щелчком
      e.preventDefault();
      tap = { at: 0, x: 0, y: 0 };
      const r = box.getBoundingClientRect();
      now.current.toggle(t.clientX - r.left, t.clientY - r.top);
    }, on);
    return () => (sizes.disconnect(), stop.abort());
  }, [box]);
  return { box, setBox, room, scale, fit, zoomed: zoom !== null, zoomTo, toggle };
}

/** Содержимое под этим местом само прокручивается вбок в ту же сторону: жест и стрелка — его. */
function pans(from: EventTarget | null, dir: 1 | -1): boolean {
  for (let el = from as Element | null; el instanceof (el?.ownerDocument.defaultView ?? window).Element; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth + 1 || !/auto|scroll/.test(getComputedStyle(el).overflowX)) continue;
    if (dir > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : el.scrollLeft > 0) return true;
  }
  return false;
}
/** Над этим местом есть что прокрутить вверх: палец, идущий вниз, — прокрутка, а не «закрыть». */
function scrolled(from: EventTarget | null): boolean {
  for (let el = from as Element | null; el; el = el.parentElement) if (el.scrollTop > 0) return true;
  return false;
}
/** Здесь палец и стрелки заняты: модель вращается, у звука и полосы видео своя перемотка, в поле — курсор, меню открыто. */
const own = (el: EventTarget | null) => (el as Element | null)?.closest?.("[data-own-touch], [popover], audio, input, textarea, select") ?? null;
/** Лента миниатюр и кнопки листания: палец двигает их сами, а стрелки с клавиатуры листают. */
const flips = (el: EventTarget | null) => (el as Element | null)?.closest?.("[data-flips]") ?? null;
/** Высота полосы управления внизу видео. */
const BAR = 90;
/** Листать: дальше go или быстрее fast (px/мс). Закрыть — вниз дальше drop. */
const SWIPE = { start: 10, go: 56, fast: 0.35, drop: 110 };
/** Снимок доезжает на место соседа, мс. */
const SLIDE = 260;

export interface Flip {
  step: (dir: 1 | -1) => void;
  can: (dir: 1 | -1) => boolean;
  close: () => void;
  /** Галерея: соседний снимок уже стоит рядом, на таком расстоянии (px). Нет — следующий файл входит сам. */
  span?: () => number;
  /** Снимок не увеличен: его можно смахнуть вниз и закрыть окно. */
  drop?: boolean;
}

/** Слушать листание в at (окно просмотра или документ рамки); moved едет за пальцем. Возвращает отписку. */
export function listen(at: HTMLElement | Document, moved: HTMLElement, flip: () => Flip): () => void {
  const stop = new AbortController(), on = { signal: stop.signal };
  let from: { x: number; y: number; target: EventTarget | null } | null = null;
  let dx = 0, dy = 0, going: "" | "side" | "down" = "";
  /** Скорость пальца вбок по последним событиям. */
  let last = { x: 0, t: 0 }, speed = 0;
  /** Снимок ещё едет на место соседа: докончить сейчас. */
  let land: (() => void) | null = null;
  const place = (move: string, ms = 0) => {
    moved.style.transition = ms ? `transform ${ms}ms var(--ease)` : "none";
    moved.style.transform = move;
  };
  /** Насколько окно растаяло, пока снимок тянут вниз: 0 — на месте (--gone в viewer.css). */
  const fade = (gone: number) => moved.closest<HTMLElement>(".fv")?.style.setProperty("--gone", String(gone));
  const settle = () => {
    place("", calm() ? 0 : 220);
    if (going === "down") fade(0);
    from = null;
    going = "";
  };
  const slide = (dir: 1 | -1, span: number) => {
    const ms = calm() ? 0 : SLIDE;
    place(`translateX(${-dir * span}px)`, ms);
    const timer = setTimeout(() => land?.(), ms);
    land = () => {
      land = null;
      clearTimeout(timer);
      place("");
      flip().step(dir);
    };
  };
  const events = at as HTMLElement;
  events.addEventListener("touchstart", (e) => {
    const t = e.touches[0]!, el = e.target as Element;
    if (going) settle();
    // Листают быстрее, чем снимок доезжает: он встаёт на место сразу
    land?.();
    const video = el.closest?.("video");
    // Увеличили саму страницу (текст, документ) — палец двигает её
    const magnified = (visualViewport?.scale ?? 1) > 1.01;
    from = magnified || e.touches.length > 1 || own(el) || flips(el) || (video && t.clientY > video.getBoundingClientRect().bottom - BAR) ? null : { x: t.clientX, y: t.clientY, target: el };
    last = { x: t.clientX, t: e.timeStamp };
    speed = 0;
  }, { ...on, passive: true });
  events.addEventListener("touchmove", (e) => {
    if (!from || e.touches.length > 1) return;
    const { clientX: x, clientY: y } = e.touches[0]!;
    dx = x - from.x;
    dy = y - from.y;
    if (e.timeStamp > last.t) speed = 0.4 * speed + 0.6 * ((x - last.x) / (e.timeStamp - last.t));
    last = { x, t: e.timeStamp };
    if (!going) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE.start) return;
      const dir = dx < 0 ? 1 : -1;
      if (Math.abs(dx) > Math.abs(dy) * 1.4 && (flip().can(1) || flip().can(-1)) && !pans(from.target, dir)) going = "side";
      else if (flip().drop && dy > Math.abs(dx) * 1.4 && !scrolled(from.target)) going = "down";
      else return void (from = null);
    }
    if (e.cancelable) e.preventDefault();
    if (going === "down") {
      const gone = Math.min(1, Math.max(0, dy) / 420);
      place(`translate(${dx}px, ${Math.max(0, dy)}px) scale(${1 - gone * 0.25})`);
      return fade(gone);
    }
    // У края списка содержимое идёт за пальцем нехотя: дальше ничего нет
    place(`translateX(${flip().can(dx < 0 ? 1 : -1) ? dx : dx / 4}px)`);
  }, { ...on, passive: false });
  for (const end of ["touchend", "touchcancel"] as const)
    events.addEventListener(end, () => {
      if (!going) return void (from = null);
      const yes = end === "touchend", dir = dx < 0 ? 1 : -1;
      if (going === "down" && yes && dy > SWIPE.drop) return flip().close();
      const fast = Math.abs(speed) > SWIPE.fast && Math.abs(dx) > SWIPE.start * 2;
      // Палец повёл обратно — листать передумали
      const wants = Math.abs(speed) < 0.1 || (speed < 0) === (dx < 0);
      const go = going === "side" && yes && flip().can(dir) && wants && (Math.abs(dx) > SWIPE.go || fast);
      if (!go) return settle();
      from = null;
      going = "";
      const span = flip().span?.();
      if (span) return slide(dir, span);
      place("");
      flip().step(dir);
    }, on);
  events.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    // Окно на Escape закрывает сам dialog; из рамки нажатие до него не доходит. instanceof не годится: у рамки свой Document
    if (e.key === "Escape" && at.nodeType === Node.DOCUMENT_NODE) flip().close();
    const dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    // Идущее видео стрелки перематывают, стоящее — листается: иначе галерея застревала бы на нём
    const film = (e.target as Element).closest?.("video");
    if (!dir || own(e.target) || (film && !film.paused) || (e.target as Element).closest?.("[role=tablist]") || (!flips(e.target) && pans(e.target, dir)) || !flip().can(dir)) return;
    e.preventDefault();
    flip().step(dir);
  }, on);
  return () => (stop.abort(), (land = null));
}

/** Листание для окна просмотра: слушает оно всё, едет moved; adopt добавляет документ рамки. */
export function useFlip(flip: Flip) {
  const now = useRef(flip);
  now.current = flip;
  const root = useRef<HTMLDivElement>(null), moved = useRef<HTMLDivElement>(null);
  const frames = useRef<(() => void)[]>([]);
  useEffect(() => {
    const off = listen(root.current!, moved.current!, () => now.current);
    return () => (off(), frames.current.forEach((f) => f()));
  }, []);
  const adopt = useCallback((doc: Document) => void frames.current.push(listen(doc, moved.current!, () => now.current)), []);
  return { root, moved, adopt };
}
