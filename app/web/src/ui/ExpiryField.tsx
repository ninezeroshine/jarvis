// Срок действия ключа: свой календарь по токенам DESIGN.md и поле «дней» — два способа задать одну дату.
// Наружу уходит только дата ГГГГ-ММ-ДД или "" (без срока). Нативного пикера браузера нет.
import { AnimatePresence, motion } from "motion/react";
import { CalendarDays, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { addDays, daysToExpiry, daysUntil, isoDay, parseIso } from "../lib/days.ts";
import { ease } from "./primitives.tsx";

const MONTHS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
const WEEK = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

const startOfToday = () => {
  const t = new Date();
  return new Date(t.getFullYear(), t.getMonth(), t.getDate());
};
const label = (iso: string) => parseIso(iso)?.toLocaleDateString("ru-RU", { day: "numeric", month: "short", year: "numeric" }) ?? iso;

/**
 * value — "" или ГГГГ-ММ-ДД. onError сообщает форме, что в поле «дней» ошибка: сохранять нельзя.
 */
export function ExpiryField({ value, onChange, onError, autoFocus }: { value: string; onChange: (v: string) => void; onError?: (e: string | null) => void; autoFocus?: boolean }) {
  const [open, setOpen] = useState(false);
  const [daysText, setDaysText] = useState("");
  const [daysErr, setDaysErr] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popId = useId();

  // Дата пришла из календаря или снаружи — поле дней показывает, сколько осталось
  useEffect(() => {
    if (daysErr) return;
    const n = value ? daysUntil(value, startOfToday()) : null;
    setDaysText(n === null ? "" : String(n));
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps

  // Панель рисуется порталом в body с fixed-позицией от поля, как SelectMenu: карточки ключей обёрнуты в Reveal
  // (transform и filter), каждая — свой контекст наложения, и соседняя карточка перекрыла бы календарь внутри неё.
  const pop = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number; up: boolean }>({ top: 0, left: 0, up: false });
  const place = () => {
    const r = trigger.current?.getBoundingClientRect();
    if (!r) return;
    const W = 288, H = pop.current?.offsetHeight || 340;
    const below = window.innerHeight - r.bottom, above = r.top;
    const up = below < H + 16 && above > below;
    const left = Math.min(window.innerWidth - W - 12, Math.max(12, r.left));
    setPos(up ? { bottom: window.innerHeight - r.top + 6, left, up } : { top: r.bottom + 6, left, up });
  };
  useLayoutEffect(() => {
    if (open) place();
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!wrap.current?.contains(t) && !pop.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("mousedown", away);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const setErr = (e: string | null) => {
    setDaysErr(e);
    onError?.(e);
  };
  const typeDays = (t: string) => {
    setDaysText(t);
    const r = daysToExpiry(t, startOfToday());
    if ("error" in r) return setErr(r.error);
    setErr(null);
    onChange(r.value);
  };
  const pick = (iso: string) => {
    setErr(null);
    onChange(iso);
    setOpen(false);
    trigger.current?.focus();
  };
  const clear = () => {
    setErr(null);
    setDaysText("");
    onChange("");
  };

  return (
    <div
      className="kexpiry"
      ref={wrap}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }}
    >
      <div className="kexpiry-row">
        <button
          ref={trigger}
          type="button"
          className={`kinput kexpiry-trigger ${value ? "" : "is-empty"}`}
          onClick={() => setOpen((v) => !v)}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={popId}
          autoFocus={autoFocus}
        >
          <CalendarDays />
          <span>{value ? label(value) : "Без срока"}</span>
        </button>
        <label className="kexpiry-days">
          <input className="kinput mono" inputMode="numeric" value={daysText} onChange={(e) => typeDays(e.target.value)} placeholder="—" aria-label="Срок в днях от сегодня" aria-invalid={!!daysErr} autoComplete="off" />
          <span className="faint">дней</span>
        </label>
        {value && (
          <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={clear} aria-label="Убрать срок" data-tip="Убрать срок">
            <X />
          </button>
        )}
      </div>
      {daysErr && <span className="keys-err kexpiry-err">{daysErr}</span>}
      {createPortal(
      <AnimatePresence>
        {open && (
          <motion.div
            ref={pop}
            id={popId}
            role="dialog"
            aria-label="Выбор даты окончания"
            className="kcal"
            style={{ top: pos.top, bottom: pos.bottom, left: pos.left, transformOrigin: pos.up ? "bottom left" : "top left" }}
            initial={{ opacity: 0, y: pos.up ? 8 : -8, filter: "blur(6px)" }}
            animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
            exit={{ opacity: 0, y: pos.up ? 4 : -4, filter: "blur(4px)" }}
            transition={{ duration: 0.22, ease }}
            onAnimationStart={place}
          >
            <Calendar
              value={value}
              onPick={pick}
              onClose={() => {
                setOpen(false);
                trigger.current?.focus();
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>,
      document.body,
      )}
    </div>
  );
}

function Calendar({ value, onPick, onClose }: { value: string; onPick: (iso: string) => void; onClose: () => void }) {
  const today = startOfToday();
  const todayIso = isoDay(today);
  const start = (value && parseIso(value)) || today;
  const [focus, setFocus] = useState<Date>(start < today ? today : start);
  const grid = useRef<HTMLDivElement>(null);
  const y = focus.getFullYear();
  const m = focus.getMonth();

  // Фокус клавиатуры следует за выбранным днём сетки
  useEffect(() => {
    grid.current?.querySelector<HTMLButtonElement>(`[data-day="${isoDay(focus)}"]`)?.focus();
  }, [focus]);

  const shift = (months: number) => {
    const d = new Date(y, m + months, 1);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    const next = new Date(d.getFullYear(), d.getMonth(), Math.min(focus.getDate(), last));
    setFocus(next < today ? today : next);
  };
  const move = (days: number) => {
    const next = new Date(focus.getFullYear(), focus.getMonth(), focus.getDate() + days);
    if (next >= today) setFocus(next);
  };
  const onKey = (e: KeyboardEvent) => {
    const k = e.key;
    const map: Record<string, () => void> = {
      ArrowLeft: () => move(-1),
      ArrowRight: () => move(1),
      ArrowUp: () => move(-7),
      ArrowDown: () => move(7),
      PageUp: () => shift(e.shiftKey ? -12 : -1),
      PageDown: () => shift(e.shiftKey ? 12 : 1),
      Home: () => move(-((focus.getDay() + 6) % 7)),
      End: () => move(6 - ((focus.getDay() + 6) % 7)),
      Escape: onClose,
    };
    if (map[k]) {
      e.preventDefault();
      e.stopPropagation();
      map[k]();
    }
  };

  // Сетка с понедельника: хвост прошлого месяца пустыми ячейками
  const first = new Date(y, m, 1);
  const lead = (first.getDay() + 6) % 7;
  const count = new Date(y, m + 1, 0).getDate();
  const cells: (Date | null)[] = [...Array.from({ length: lead }, () => null), ...Array.from({ length: count }, (_, i) => new Date(y, m, i + 1))];
  const canBack = new Date(y, m, 0) >= today;

  return (
    <div className="kcal-body" onKeyDown={onKey}>
      <div className="kcal-head">
        <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => shift(-12)} disabled={new Date(y - 1, m + 1, 0) < today} aria-label="Год назад">
          <ChevronsLeft />
        </button>
        <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => shift(-1)} disabled={!canBack} aria-label="Месяц назад">
          <ChevronLeft />
        </button>
        <span className="kcal-title" aria-live="polite">
          {MONTHS[m]} {y}
        </span>
        <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => shift(1)} aria-label="Месяц вперёд">
          <ChevronRight />
        </button>
        <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => shift(12)} aria-label="Год вперёд">
          <ChevronsRight />
        </button>
      </div>
      <div className="kcal-grid" role="grid" ref={grid}>
        {WEEK.map((w) => (
          <span key={w} className="kcal-wd" role="columnheader">
            {w}
          </span>
        ))}
        {cells.map((d, i) => {
          if (!d) return <span key={`e${i}`} />;
          const iso = isoDay(d);
          const past = d < today;
          const isFocus = iso === isoDay(focus);
          return (
            <button
              key={iso}
              type="button"
              role="gridcell"
              data-day={iso}
              className={`kcal-day ${iso === todayIso ? "is-today" : ""} ${iso === value ? "is-picked" : ""}`}
              disabled={past}
              tabIndex={isFocus ? 0 : -1}
              aria-selected={iso === value}
              aria-label={`${d.getDate()} ${MONTHS[m]!.toLowerCase()} ${y}${iso === todayIso ? ", сегодня" : ""}`}
              onClick={() => onPick(iso)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onPick(iso);
                }
              }}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>
      <div className="kcal-foot">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onPick(addDays(today, 30))}>+30 дней</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onPick(addDays(today, 90))}>+90</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onPick(addDays(today, 365))}>+1 год</button>
      </div>
    </div>
  );
}
