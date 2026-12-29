// Джарвис и помощники списком: столбец слева от разговора (LeadColumn) и меню у имени там, где столбцу нет места, —
// на телефоне и в боковой панели (LeadSwitch). Порядок — от ядра и от состояния не зависит: строка не уезжает из-под
// курсора. Слова и цвет состояния — lib/leads.ts.
import { motion } from "motion/react";
import { Mail, OctagonX, PanelLeftClose, PanelLeftOpen, Plus, ShieldHalf, ShieldOff, UserPlus } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { LeadView } from "../lib/types.ts";
import { setUi } from "../lib/control.ts";
import { MARK_DOT, SENIOR, leadLine, leadStuck, leadTip, lettersText, nextMarked, tabMark, useLeads, useSeen, type TabMark } from "../lib/leads.ts";
import { SelectMenu, springSnap, useMedia, useNow } from "./primitives.tsx";

interface Row {
  l: LeadView;
  on: boolean;
  mark: TabMark;
  line: string;
}

/** Строки списка: пометка каждого ведущего и его состояние словами. current — чей разговор на экране. */
function useRows(current: string): Row[] {
  const leads = useLeads();
  const seen = useSeen();
  const now = useNow(30e3);
  return leads.map((l) => {
    const on = l.id === current;
    const mark = tabMark(l, seen[l.id], on);
    return { l, on, mark, line: leadLine(l, mark, now) };
  });
}

/** Уровень выше Обычного, «не на чем работать» и письма: видны, даже когда открыт другой разговор. */
function LeadMarks({ l }: { l: LeadView }) {
  return (
    <>
      {l.access === "turbo" && <ShieldOff size={12} className="lead-mark is-amber" aria-hidden />}
      {l.access === "auto" && <ShieldHalf size={12} className="lead-mark" aria-hidden />}
      {leadStuck(l) && <OctagonX size={12} className="lead-mark is-coral" aria-hidden />}
      {l.unread > 0 && <Mail size={12} className="lead-mark is-amber" aria-hidden />}
    </>
  );
}

/**
 * Сколько ведущих ждут владельца и у скольких ошибка; клик открывает следующего такого, даже если он за краем списка.
 * others — открытый не в счёт: рядом с его именем число говорит об остальных.
 */
function LeadCalls({ rows, others, onPick }: { rows: Row[]; others?: boolean; onPick: (id: string) => void }) {
  return (["waiting", "error"] as const).map((mark) => {
    const n = rows.filter((r) => r.mark === mark && !(others && r.on)).length;
    const to = nextMarked(rows, mark);
    if (!n) return null;
    const what = mark === "waiting" ? `Ждут тебя: ${n}` : `С ошибкой: ${n}`;
    return (
      <button key={mark} type="button" className={`lead-call is-${mark}`} disabled={!to} onClick={() => to && onPick(to)} aria-label={to ? `${what}. Открыть следующего` : what} data-tip-right data-tip={to ? `${what} — открыть следующего` : what}>
        <span className={`dot ${MARK_DOT[mark]}`} aria-hidden />
        <span className="num">{n}</span>
      </button>
    );
  });
}

/** Две буквы для узкого столбца: «Клуб и трансляции» → «КТ», «Тексты» → «Те». */
function initials(name: string): string {
  const words = name.split(/[\s\-–—_]+/).filter((w) => w.length > 1 || /\d/.test(w));
  const [a = name, b] = words;
  return b ? (a[0]! + b[0]!).toUpperCase() : a.slice(0, 1).toUpperCase() + a.slice(1, 2);
}

function LeadRow({ r, narrow, pill, onPick }: { r: Row; narrow: boolean; pill: string; onPick: (id: string) => void }) {
  const { l, on, mark, line } = r;
  const said = [l.name, line, l.access === "turbo" ? "уровень Турбо" : l.access === "auto" ? "уровень Авто" : "", l.unread ? lettersText(l.unread) : ""].filter(Boolean).join(", ");
  return (
    <button
      type="button"
      className={`lead-row is-${mark} ${on ? "is-on" : ""} ${l.senior ? "is-senior" : ""}`}
      onClick={() => !on && onPick(l.id)}
      aria-current={on ? "page" : undefined}
      aria-label={said}
      data-tip-right
      data-tip={narrow ? `${l.name}. ${leadTip(l, mark)}` : leadTip(l, mark)}
    >
      {on && <motion.span layoutId={pill} className="lead-row-pill" transition={springSnap} />}
      {narrow && <span className="lead-row-initials">{initials(l.name)}</span>}
      <span className={`dot ${MARK_DOT[mark]}`} aria-hidden />
      {!narrow && (
        <span className="lead-row-body">
          <span className="lead-row-top">
            <span className="lead-row-name clip">{l.name}</span>
            <LeadMarks l={l} />
          </span>
          <span className="lead-row-line clip">{line}</span>
        </span>
      )}
      {narrow && l.unread > 0 && <Mail size={11} className="lead-mark is-amber lead-row-mail" aria-hidden />}
    </button>
  );
}

const NARROW_KEY = "jarvis.leads.narrow";
const readNarrow = (): boolean | null => {
  try {
    const v = localStorage.getItem(NARROW_KEY);
    return v === null ? null : v === "1";
  } catch {
    return null;
  }
};

/** Узкий ли столбец: выбор владельца помнит браузер, а пока его нет — по ширине окна. */
export function useLeadsNarrow(): [boolean, (v: boolean) => void] {
  const tight = useMedia("(max-width: 1240px)");
  const [picked, setPicked] = useState(readNarrow);
  return [
    picked ?? tight,
    (v) => {
      setPicked(v);
      try {
        localStorage.setItem(NARROW_KEY, v ? "1" : "0");
      } catch {
        // хранилище выключено — выбор живёт до перезагрузки
      }
    },
  ];
}

const ANY_KEY = "jarvis.leads.any";
/** Есть ли помощники. До снимка ядра — как было в прошлый раз: столбец сразу на месте, и разговор при загрузке не прыгает. */
export function useHasHelpers(): boolean {
  const n = useLeads().length;
  useEffect(() => {
    if (n) localStorage.setItem(ANY_KEY, n > 1 ? "1" : "");
  }, [n]);
  return n ? n > 1 : !!localStorage.getItem(ANY_KEY);
}

/** Стрелки ходят по строкам, Home и End — к краям; открывает строку Enter, как у любой кнопки. */
function walk(e: KeyboardEvent<HTMLElement>) {
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(".lead-row")];
  const at = rows.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  const to = e.key === "ArrowDown" ? at + 1 : e.key === "ArrowUp" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : null;
  if (to === null) return;
  e.preventDefault();
  rows[Math.min(rows.length - 1, Math.max(0, to))]?.focus();
}

/**
 * Столбец на главной: Джарвис отдельно сверху, под ним помощники со своей прокруткой, внизу «Новый помощник».
 * Рисует его страница, когда помощники есть (views/JarvisHome.tsx).
 */
export function LeadColumn({ current, onPick, narrow, onNarrow }: { current: string; onPick: (id: string) => void; narrow: boolean; onNarrow: (v: boolean) => void }) {
  const rows = useRows(current);
  const pill = `lead-row-${useId()}`;
  const list = useRef<HTMLUListElement>(null);
  // Открытый помощник виден в списке: пришли по ссылке, по счётчику или завели нового
  useEffect(() => {
    list.current?.querySelector(".is-on")?.scrollIntoView({ block: "nearest" });
  }, [current, narrow, rows.length]);
  const senior = rows.find((r) => r.l.id === SENIOR);
  const helpers = rows.filter((r) => r !== senior);
  return (
    <nav className={`card lead-col ${narrow ? "is-narrow" : ""}`} aria-label="Джарвис и помощники" onKeyDown={walk}>
      {senior && <LeadRow r={senior} narrow={narrow} pill={pill} onPick={onPick} />}
      <div className="lead-col-head">
        {!narrow && <span className="lead-col-title">Помощники</span>}
        <LeadCalls rows={rows} onPick={onPick} />
        <button type="button" className="btn btn-ghost btn-icon lead-fold" onClick={() => onNarrow(!narrow)} aria-expanded={!narrow} aria-label={narrow ? "Развернуть список помощников" : "Свернуть список помощников"} data-tip-right data-tip={narrow ? "Развернуть: имена и состояние словами" : "Свернуть до узкого столбца"}>
          {narrow ? <PanelLeftOpen /> : <PanelLeftClose />}
        </button>
      </div>
      <ul className="lead-col-list" ref={list}>
        {helpers.map((r) => (
          <li key={r.l.id}>
            <LeadRow r={r} narrow={narrow} pill={pill} onPick={onPick} />
          </li>
        ))}
      </ul>
      <button type="button" className="lead-new" onClick={() => setUi({ newLead: true })} aria-label="Новый помощник" data-tip-right data-tip="Завести помощника: свой разговор, своя модель и свои исполнители">
        <Plus size={16} />
        {!narrow && "Новый помощник"}
      </button>
    </nav>
  );
}

/** Имя ведущего в шапке разговора; помощники есть — это меню со всеми, их состоянием и «Новым помощником». */
export function LeadSwitch({ current, name, onPick }: { current: string; name: string; onPick: (id: string) => void }) {
  const rows = useRows(current);
  if (rows.length < 2) return <span>{name}</span>;
  return (
    <div className="lead-switch">
      <SelectMenu
        value={current}
        onChange={(id) => id !== current && onPick(id)}
        label={name}
        ariaLabel={`Чей разговор: ${name}. Выбрать другого`}
        width={340}
        tall
        options={rows.map(({ l, mark, line }) => ({
          value: l.id,
          label: l.name,
          icon: <span className={`dot ${MARK_DOT[mark]}`} />,
          hint: l.unread ? `${line} · ${lettersText(l.unread)}` : line,
          badge: l.access === "turbo" ? "Турбо" : l.access === "auto" ? "Авто" : undefined,
          group: l.senior ? undefined : "Помощники",
        }))}
        footer={
          <button type="button" className="btn btn-ghost btn-sm" data-close onClick={() => setUi({ newLead: true })}>
            <UserPlus size={14} /> Новый помощник
          </button>
        }
      />
      <LeadCalls rows={rows} others onPick={onPick} />
    </div>
  );
}
