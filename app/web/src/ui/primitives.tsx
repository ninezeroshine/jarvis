// Мелкие строительные блоки системы: вход, смена текста, катящиеся цифры, сегменты, выпадающее меню, часы.
import { AnimatePresence, motion, type Transition } from "motion/react";
import { Check, ChevronDown, RotateCw } from "lucide-react";
import { createPortal } from "react-dom";
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useStore } from "../lib/store.ts";

export const ease = [0.22, 1, 0.36, 1] as const;
export const springSnap: Transition = { type: "spring", stiffness: 520, damping: 42 };
export const springIsland: Transition = { type: "spring", visualDuration: 0.45, bounce: 0.16 };

/** Единственный способ входа: прозрачность, 8 px вверх, размытие 6 px. Каскад не длиннее восьми шагов. */
export function Reveal({ children, i = 0, className, as = "div" }: { children: ReactNode; i?: number; className?: string; as?: "div" | "section" | "li" }) {
  const C = motion[as];
  return (
    <C
      className={className}
      initial={{ opacity: 0, y: 8, filter: "blur(6px)" }}
      animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
      transition={{ duration: 0.42, ease, delay: Math.min(i, 8) * 0.04 }}
    >
      {children}
    </C>
  );
}

/** Смена фразы через размытие: старая уходит вверх, новая приходит снизу, место не прыгает. */
export function SwapText({ text, className }: { text: string; className?: string }) {
  return (
    <span className={`swap ${className ?? ""}`}>
      <AnimatePresence initial={false}>
        <motion.span
          key={text}
          initial={{ opacity: 0, y: 6, filter: "blur(4px)" }}
          animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
          exit={{ opacity: 0, y: -6, filter: "blur(4px)" }}
          transition={{ duration: 0.22, ease }}
        >
          {text}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

/** Катящиеся цифры: каждая цифра — барабан 0–9, позиции считаются с правого края. */
export function Rolling({ value, className }: { value: string; className?: string }) {
  const chars = [...value];
  return (
    <span className={`roll num ${className ?? ""}`} aria-label={value}>
      {chars.map((c, idx) => {
        const key = chars.length - idx;
        if (!/\d/.test(c)) return <span key={`s${key}`} className="roll-static" aria-hidden>{c}</span>;
        return (
          <span key={`d${key}`} className="roll-col" aria-hidden>
            <span className="roll-strip" style={{ transform: `translateY(${-Number(c) * 10}%)` }}>
              {"0123456789".split("").map((d) => <span key={d}>{d}</span>)}
            </span>
          </span>
        );
      })}
    </span>
  );
}

/** Переключатель-капсула с переезжающей подложкой. ariaLabel — что переключает: подпись над полем с кнопками не связана. */
export function Segmented<T extends string>({ value, onChange, items, ariaLabel }: { value: T; onChange: (v: T) => void; items: { value: T; label: ReactNode; count?: number }[]; ariaLabel?: string }) {
  const id = useId();
  return (
    <div className="seg" role="tablist" aria-label={ariaLabel}>
      {items.map((it) => (
        <button key={it.value} role="tab" aria-selected={value === it.value} className={`seg-item ${value === it.value ? "is-on" : ""}`} onClick={() => onChange(it.value)}>
          {value === it.value && <motion.span layoutId={`seg-${id}`} className="seg-pill" transition={springSnap} />}
          <span>
            {it.label}
            {it.count !== undefined && <span className="seg-count">{it.count}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}

/** Подходит ли окно под медиазапрос: для раскладок, где меняется сама разметка, а не только стиль. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    useCallback(
      (f) => {
        const m = matchMedia(query);
        m.addEventListener("change", f);
        return () => m.removeEventListener("change", f);
      },
      [query],
    ),
    () => matchMedia(query).matches,
  );
}

// Общие часы: один таймер на интервал, сколько бы компонентов ни подписалось.
const clocks = new Map<number, { now: number; subs: Set<() => void>; timer: number | null }>();
export function useNow(ms = 1000): number {
  let c = clocks.get(ms);
  if (!c) {
    c = { now: Date.now(), subs: new Set(), timer: null };
    clocks.set(ms, c);
  }
  const clock = c;
  return useSyncExternalStore(
    (f) => {
      clock.subs.add(f);
      if (clock.timer === null) {
        clock.timer = window.setInterval(() => {
          clock.now = Date.now();
          clock.subs.forEach((s) => s());
        }, ms);
      }
      return () => {
        clock.subs.delete(f);
        if (!clock.subs.size && clock.timer !== null) {
          clearInterval(clock.timer);
          clock.timer = null;
        }
      };
    },
    () => clock.now,
  );
}

/**
 * Загрузка JSON с состояниями: данные, загрузка, ошибка. Сбой перезапроса прежние данные не стирает: экран показывает
 * ошибку рядом с ними. reload — «Повторить»; после обрыва связи с ядром неудачный запрос повторяется сам.
 * Адрес без запроса (?v=…) за время жизни экрана не меняется: страницы пересоздаются по id.
 */
export function useJson<T>(url: string | null, protectedRead = false): { data: T | null; error: string | null; loading: boolean; reload: () => void } {
  const [s, setS] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: !!url });
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const conn = useStore((x) => x.conn);
  useEffect(() => {
    if (conn === "open" && s.error) reload();
  }, [conn]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!url) return;
    let alive = true;
    setS((p) => ({ ...p, loading: true, error: null }));
    fetch(url, protectedRead ? { headers: { "x-jarvis": "1" } } : undefined)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? `ошибка ${r.status}`);
        return j as T;
      })
      .then((data) => alive && setS({ data, error: null, loading: false }))
      .catch((e: Error) => alive && setS((p) => ({ ...p, error: e.message, loading: false })));
    return () => {
      alive = false;
    };
  }, [url, attempt, protectedRead]);
  return { ...s, reload };
}

/** Запрос не удался: причина и «Повторить». stale — прежние данные остались на экране, и ошибка стоит строкой над ними. */
export function LoadError({ title, error, onRetry, stale, className = "" }: { title: string; error: string; onRetry: () => void; stale?: boolean; className?: string }) {
  const retry = (
    <button type="button" className="btn btn-sm" onClick={onRetry}>
      <RotateCw /> Повторить
    </button>
  );
  if (stale)
    return (
      <div className="kplan is-bad load-stale" role="alert">
        <p>
          {title}: {error}. Показано последнее полученное.
        </p>
        {retry}
      </div>
    );
  return (
    <div className={`empty ${className}`} role="alert">
      <b>{title}</b>
      {error}
      {retry}
    </div>
  );
}

// ---------- Фирменное выпадающее меню (портал, автофлип, анимация, клавиатура) ----------

export interface MenuOption<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
  badge?: string;
  icon?: ReactNode;
  tone?: "lime" | "amber" | "coral" | "plain";
  /** Заголовок группы: пункты одной группы идут подряд, название стоит над первым. */
  group?: string;
  /** Почему пункт сейчас не выбрать: он остаётся в списке с этой причиной, а клик и Enter ничего не меняют. */
  off?: string;
  /** Включён сам по себе, рядом с выбранным значением: своя галочка. */
  on?: boolean;
  /** Клик и Enter меню не закрывают: пункт раскрывает остальные. */
  stay?: boolean;
}

/** Один выбор: клик и Enter выбирают пункт и закрывают меню. label — своя подпись кнопки вместо подписи выбранного пункта. */
type SingleSelect<T extends string> = { value: T; onChange: (v: T) => void; values?: undefined; onValues?: undefined; label?: string; onClose?: () => void };
/**
 * Несколько значений: клик, Enter и пробел переключают пункт и не закрывают меню; галочка у каждого выбранного. Подпись
 * кнопки задаёт label (меню не знает, как назвать набор). onClose — меню закрылось: сохранять набор удобно здесь, одним
 * запросом, а не на каждое переключение.
 */
type MultiSelect<T extends string> = { values: readonly T[]; onValues: (v: T[]) => void; label: string; value?: undefined; onChange?: undefined; onClose?: () => void };

export function SelectMenu<T extends string>(
  props: (SingleSelect<T> | MultiSelect<T>) & {
    options: readonly MenuOption<T>[];
    icon?: ReactNode;
    ariaLabel: string;
    align?: "left" | "right";
    side?: "auto" | "up" | "down";
    size?: "sm" | "md";
    width?: number;
    footer?: ReactNode;
    className?: string;
    /** Подсказка на кнопке (data-tip). */
    tip?: string;
    /** Пункт в одну строку, а пояснение — одно на меню, внизу: у пункта под курсором, при открытии — у выбранного. Длинный список виден без прокрутки. */
    brief?: boolean;
    /** Список во всю доступную высоту: в нём ищут глазами, и прокрутка мешает (Джарвис и помощники). */
    tall?: boolean;
  },
) {
  const { options, icon, ariaLabel, align = "left", side = "auto", size = "sm", width = 276, footer, className, tip, brief, tall } = props;
  const multi = props.values !== undefined;
  const value = props.value;
  const isOn = (v: T) => (multi ? props.values.includes(v) : v === value);
  const [open, setOpen] = useState(false);
  // onClose — на переходе «открыто → закрыто», чем бы меню ни закрылось: клик мимо, Esc, повторный клик по кнопке, выбор
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) onCloseRef.current?.();
    wasOpen.current = open;
  }, [open]);
  const [focusIdx, setFocusIdx] = useState(0);
  const listId = useId();
  // Пункт сменился с клавиатуры или при открытии — список докручивается до него; под мышью он и так на виду
  const follow = useRef(false);
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number; width: number; up: boolean; maxHeight?: number }>({
    top: 0,
    left: 0,
    width,
    up: false,
  });
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  // Значения нет среди пунктов — показывается само значение, а не первый пункт: иначе меню выдавало бы за выбор то, что
  // не выбрано (карточка запуска показывала «Рабочая», а запускала старшую)
  const cur = multi ? undefined : options.find((o) => o.value === value);

  const computePos = () => {
    const btn = btnRef.current;
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const w = Math.min(Math.max(width, r.width), window.innerWidth - 24);
    const spaceBelow = window.innerHeight - r.bottom;
    const spaceAbove = r.top;
    const up = side === "up" || (side === "auto" && spaceBelow < 260 && spaceAbove > spaceBelow);
    const rawLeft = align === "right" ? r.right - w : r.left;
    const left = Math.min(window.innerWidth - w - 12, Math.max(12, rawLeft));
    // Меню не выше места до края экрана (отступ 8 от кнопки и 12 от края): длинный список прокручивается сам, подвал
    // остаётся виден — иначе подвал с полем уходил за край (меню проектов помощника в окне 1440×900)
    const maxHeight = Math.max(120, (up ? spaceAbove : spaceBelow) - 20);
    setPos(up ? { bottom: window.innerHeight - r.top + 8, left, width: w, up: true, maxHeight } : { top: r.bottom + 8, left, width: w, up: false, maxHeight });
  };

  // Стоит раньше эффекта открытия: тот назначает пункт, и докрутка идёт следующим рендером, когда пункт и место меню уже новые
  useLayoutEffect(() => {
    if (!open || !follow.current) return;
    follow.current = false;
    document.getElementById(`${listId}-${focusIdx}`)?.scrollIntoView({ block: "nearest" });
  });
  useLayoutEffect(() => {
    if (!open) return;
    computePos();
    const curIdx = Math.max(0, options.findIndex((o) => isOn(o.value)));
    setFocusIdx(curIdx);
    follow.current = true;
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      // В поле ввода внутри меню (подвал) клавиши — тексту: стрелки, Enter и пробел пункты не трогают, Esc закрывает
      const typing = e.target instanceof HTMLElement && !!e.target.closest("input, textarea, [contenteditable]");
      if (typing && e.key !== "Escape") return;
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        btnRef.current?.focus();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        follow.current = true;
        setFocusIdx((i) => (i + 1) % options.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        follow.current = true;
        setFocusIdx((i) => (i - 1 + options.length) % options.length);
      } else if (e.key === "Enter" || (multi && e.key === " ")) {
        e.preventDefault();
        const opt = options[focusIdx];
        if (opt) pick(opt.value);
      }
    };
    const onResize = () => computePos();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [open, focusIdx, options, props.values]); // eslint-disable-line react-hooks/exhaustive-deps

  // Один выбор — выбрать и закрыть; несколько — переключить пункт, порядок выбора сохраняется, меню остаётся открытым
  const pick = (v: T) => {
    const opt = options.find((o) => o.value === v);
    if (opt?.off) return;
    if (props.values !== undefined) {
      props.onValues(props.values.includes(v) ? props.values.filter((x) => x !== v) : [...props.values, v]);
      return;
    }
    props.onChange(v);
    if (!opt?.stay) setOpen(false);
  };
  const said = brief ? options[focusIdx] : undefined;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`smenu-btn is-${size} ${open ? "is-open" : ""} ${cur?.tone ? `tone-${cur.tone}` : ""} ${className ?? ""}`}
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${focusIdx}` : undefined}
        // открытое меню закрывает подсказку: иначе она легла бы поверх пунктов
        data-tip={open ? undefined : tip}
        data-tip-below={tip && !open ? true : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        {(cur?.icon ?? icon) && <span className="smenu-lead">{cur?.icon ?? icon}</span>}
        <span className="smenu-label clip">{props.label ?? cur?.label ?? value}</span>
        <ChevronDown size={13} className={`smenu-chev ${open ? "is-open" : ""}`} />
      </button>
      {createPortal(
        <AnimatePresence>
          {open && (
            <motion.div
              ref={popRef}
              id={listId}
              role="listbox"
              aria-label={ariaLabel}
              aria-multiselectable={multi || undefined}
              className="smenu-pop"
              style={{ top: pos.top, bottom: pos.bottom, left: pos.left, width: pos.width, maxHeight: pos.maxHeight, transformOrigin: pos.up ? "bottom center" : "top center" }}
              initial={{ opacity: 0, y: pos.up ? 6 : -6, scale: 0.98, filter: "blur(4px)" }}
              animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, y: pos.up ? 4 : -4, scale: 0.985, filter: "blur(3px)" }}
              transition={{ duration: 0.18, ease }}
            >
              <div className={`smenu-list ${brief ? "is-brief" : ""} ${tall ? "is-tall" : ""}`}>
                {options.map((o, i) => {
                  const selected = o.on ?? isOn(o.value);
                  return (
                    <Fragment key={o.value}>
                    {o.group && o.group !== options[i - 1]?.group && <div className="smenu-group" role="presentation">{o.group}</div>}
                    <button
                      id={`${listId}-${i}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      aria-disabled={o.off ? true : undefined}
                      aria-describedby={brief && i === focusIdx ? `${listId}-said` : undefined}
                      className={`smenu-item ${selected ? "is-selected" : ""} ${i === focusIdx ? "is-focused" : ""} ${o.off ? "is-off" : ""}`}
                      // прокрутка с клавиатуры подвозит под неподвижный курсор чужой пункт: выбор меняет только движение мыши
                      onMouseMove={(e) => (e.movementX || e.movementY) && setFocusIdx(i)}
                      onClick={() => pick(o.value)}
                    >
                      {o.icon && <span className={`smenu-item-icon ${o.tone ?? ""}`}>{o.icon}</span>}
                      <span className="smenu-item-body">
                        <span className="smenu-item-top">
                          <span className="clip">
                            {o.group && <span className="sr-only">{o.group}: </span>}
                            {o.label}
                          </span>
                          {o.badge && <span className="smenu-badge">{o.badge}</span>}
                        </span>
                        {!brief && o.hint && <span className="smenu-item-hint">{o.hint}</span>}
                        {o.off && <span className="smenu-item-hint smenu-item-why">{brief ? o.off : `Сейчас нельзя: ${o.off}`}</span>}
                      </span>
                      <span className="smenu-check">{selected && <Check size={14} />}</span>
                    </button>
                    </Fragment>
                  );
                })}
              </div>
              {brief && (
                <div id={`${listId}-said`} className="smenu-said">
                  {said?.hint}
                </div>
              )}
              {/* Кнопка подвала с data-close уводит из меню: оно не остаётся поверх того, что она открыла */}
              {footer && (
                <div className="smenu-foot" onClick={(e) => (e.target as Element).closest("[data-close]") && setOpen(false)}>
                  {footer}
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
