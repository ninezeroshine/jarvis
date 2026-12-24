// Будильники вкладки (core/alarms.ts, docs/boundaries/alarms.md) — строка над полем ввода ведущего, рядом с HandoffChip.
// Свёрнуто — один чип: условие словами и состояние; клик раскрывает список: условие, нынешний замер, состояние, «Изменить»
// (порог, время, циклы, срок жизни) и «Снять». Нет ни взведённых, ни недавно законченных — строка не занимает места.
// Имена подписок и окон — из снимка лимитов ядра; окна нет в замерах — подписи из записи будильника как есть.
import { AlarmClock, ChevronDown, Loader2, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import type { AlarmView, Limits } from "../lib/types.ts";
import { alarmAction, useStore } from "../lib/store.ts";
import { duration, hhmm, whenShort } from "../lib/format.ts";
import { ease, useNow } from "./primitives.tsx";

/** Законченный будильник ещё час виден в списке: владелец успевает увидеть «истёк срок» или «отработал». */
const ENDED_SHOWN_MS = 3600e3;

const active = (a: AlarmView) => a.phase === "armed" || a.phase === "latched";

/** Подписка и подпись окна по модели и id окна — из лимитов программ в снимке. */
export function alarmWindow(a: AlarmView, limits: Limits | null | undefined): { sub: string; label: string } | null {
  if (a.when.kind === "time") return null;
  const { model, window } = a.when;
  for (const e of limits?.engines ?? [])
    for (const g of e.groups)
      if (g.models.includes(model)) return { sub: e.name ?? e.account, label: g.windows.find((w) => w.window === window)?.label ?? window };
  return { sub: model.split("/").pop() ?? model, label: window };
}

/**
 * Пороги взведённых будильников на окно программы по ключу строки «Лимитов подписок» (`программа\nгруппа\nокно`):
 * окно сходится по id окна и модели группы — как ищет ядро (findWindow в core/alarms.ts).
 */
export function alarmMarks(alarms: readonly AlarmView[] | undefined, key: string, models: readonly string[]): number[] {
  const out = new Set<number>();
  for (const a of alarms ?? [])
    if (active(a) && a.when.kind === "window" && key.endsWith(`\n${a.when.window}`) && models.includes(a.when.model)) out.add(a.when.pct);
  return [...out];
}

/** Условие человеческими словами: «на 85 % окна «5 часов» <подписка>», «после сброса окна «неделя» <подписка>», «в 07:15». */
export function alarmCondition(a: AlarmView, limits: Limits | null | undefined, now: number): string {
  if (a.when.kind === "time") return `в ${new Date(a.when.atMs).toDateString() === new Date(now).toDateString() ? hhmm(a.when.atMs) : whenShort(a.when.atMs, now)}`;
  const w = alarmWindow(a, limits)!;
  return a.when.kind === "reset" ? `после сброса окна «${w.label}» ${w.sub}` : `на ${a.when.pct} % окна «${w.label}» ${w.sub}`;
}

const actionWords = (a: AlarmView) =>
  a.do === "pause" ? "остановить исполнителей, разбудить после сброса" : a.when.kind === "window" && a.onReset ? "разбудить на пороге и после сброса" : "разбудить";

/** Короткое состояние для свёрнутого чипа. */
const shortState = (a: AlarmView) => (a.phase === "armed" ? "взведён" : a.phase === "latched" ? "сработал, ждёт сброса" : a.state);

/** Значение для <input type="datetime-local"> в местном времени. */
const localInput = (t: number) => {
  const d = new Date(t - new Date(t).getTimezoneOffset() * 60e3);
  return d.toISOString().slice(0, 16);
};

export function AlarmChip({ leadId }: { leadId: string }) {
  const all = useStore((s) => s.snap?.alarms);
  const limits = useStore((s) => s.snap?.limits);
  const now = useNow(30_000);
  const [open, setOpen] = useState(false);
  const mine = (all ?? []).filter((a) => a.lead === leadId && (active(a) || now - (a.endedAt ?? 0) < ENDED_SHOWN_MS));
  const live = mine.filter(active);
  const latched = live.filter((a) => a.phase === "latched").length;
  const summary =
    mine.length === 1
      ? `${alarmCondition(mine[0]!, limits, now)} · ${shortState(mine[0]!)}`
      : live.length
        ? [live.length - latched ? `взведено ${live.length - latched}` : "", latched ? `сработало ${latched}, ждут сброса` : ""].filter(Boolean).join(" · ")
        : `${mine.length} закончились`;
  return (
    <AnimatePresence initial={false}>
      {mine.length > 0 && (
        <motion.div key="alarms" className="alarm-block" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }} transition={{ duration: 0.16, ease }}>
          <div className="attached-row">
            <button type="button" className={`chip alarm-chip${latched ? " chip-amber" : live.length ? "" : " chip-ghost"}`} onClick={() => setOpen(!open)} aria-expanded={open} data-tip="Будильники этой вкладки: условие, замер, «Изменить» и «Снять»">
              <AlarmClock size={11} />
              <span className="clip">
                {mine.length === 1 ? "Будильник" : "Будильники"}: {summary}
              </span>
              <ChevronDown size={11} className={`alarm-chev${open ? " is-open" : ""}`} />
            </button>
          </div>
          <AnimatePresence initial={false}>
            {open && (
              <motion.ul key="list" className="alarm-list" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }} transition={{ duration: 0.16, ease }}>
                {mine.map((a) => (
                  <AlarmRow key={a.id} a={a} limits={limits} now={now} />
                ))}
              </motion.ul>
            )}
          </AnimatePresence>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function AlarmRow({ a, limits, now }: { a: AlarmView; limits: Limits | null | undefined; now: number }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [edit, setEdit] = useState(false);
  const on = active(a);
  const tone = a.phase === "latched" ? "amber" : on ? "" : "faint";
  const r = a.reading;
  const resetAt = a.phase === "latched" ? (a.hit?.resetsAt ?? r?.resetsAt ?? null) : null;
  const facts = [
    r ? `сейчас ${Math.round(r.pct)} %${r.fresh ? "" : `, замер ${hhmm(r.at)}`}` : a.when.kind !== "time" && on ? "замера окна нет" : null,
    resetAt && resetAt > now ? `сброс через ${duration(resetAt - now)}` : null,
    a.when.kind !== "time" && on ? `циклов ${a.cycles}` : null,
    on ? `живёт до ${whenShort(a.expiresAt, now)}` : a.why ?? null,
  ].filter(Boolean);
  const cancel = async () => {
    setBusy(true);
    setError(await alarmAction(a.id));
    setBusy(false);
  };
  return (
    <li className={`alarm-row${on ? "" : " is-ended"}`}>
      <div className="alarm-line">
        <span className={`dot ${a.phase === "latched" ? "dot-amber" : ""}`} />
        <span className="alarm-cond clip" data-tip={a.note ? `Заметка ведущего: ${a.note}` : a.words}>
          {alarmCondition(a, limits, now)} → {actionWords(a)}
        </span>
        <span className={`alarm-state ${tone}`}>{a.state}</span>
      </div>
      <div className="alarm-meta faint">
        <span className="clip">{facts.join(" · ")}</span>
        {on && (
          <span className="alarm-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => (setEdit(!edit), setError(null))} aria-expanded={edit} disabled={busy}>
              Изменить
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void cancel()} disabled={busy} data-tip="Будильник снимется; удержанные им отчёты исполнителей уйдут ведущему">
              {busy ? <Loader2 size={12} className="spin" /> : <X size={12} />} Снять
            </button>
          </span>
        )}
      </div>
      {a.phase === "latched" && a.hit?.runs.length ? (
        <div className="alarm-meta faint">
          <span className="clip">
            Остановлены:{" "}
            {a.hit.runs.map((x, i) => (
              <span key={x.id}>
                {i ? ", " : ""}
                <a className="link" href={`#/r/${x.id}`}>
                  {x.title}
                </a>
              </span>
            ))}
          </span>
        </div>
      ) : null}
      {edit && on && <AlarmEdit a={a} onDone={() => setEdit(false)} />}
      {error && (
        <div className="alarm-error coral" role="alert">
          {error}
        </div>
      )}
    </li>
  );
}

/** Правка владельца: только поля, которые есть у вида будильника; отправляются только изменённые. */
function AlarmEdit({ a, onDone }: { a: AlarmView; onDone: () => void }) {
  const [pct, setPct] = useState(a.when.kind === "window" ? String(a.when.pct) : "");
  const [at, setAt] = useState(a.when.kind === "time" ? localInput(a.when.atMs) : "");
  const [cycles, setCycles] = useState(String(a.cycles));
  const [until, setUntil] = useState(localInput(a.expiresAt));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const patch: { pct?: number; at?: string; cycles?: number; ttlHours?: number } = {};
    const atMs = new Date(at).getTime();
    const untilMs = new Date(until).getTime();
    if (a.when.kind === "window" && Number(pct) !== a.when.pct) patch.pct = pct.trim() ? Number(pct) : NaN;
    if (a.when.kind === "time" && at !== localInput(a.when.atMs)) patch.at = Number.isFinite(atMs) ? new Date(atMs).toISOString() : "";
    if (a.when.kind !== "time" && Number(cycles) !== a.cycles) patch.cycles = cycles.trim() ? Number(cycles) : NaN;
    if (until !== localInput(a.expiresAt)) patch.ttlHours = (untilMs - a.createdAt) / 3600e3;
    if (!Object.keys(patch).length) return onDone();
    // Потолки проверяет ядро и отвечает словами; здесь — только пустые поля, которые иначе ушли бы как «нет правки»
    if (Object.values(patch).some((v) => v === "" || (typeof v === "number" && !Number.isFinite(v)))) return setError("Заполни поля: число и дату со временем");
    setBusy(true);
    const err = await alarmAction(a.id, patch);
    setBusy(false);
    if (err) setError(err);
    else onDone();
  };
  return (
    <form
      className="alarm-edit"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {a.when.kind === "window" && (
        <label>
          Порог, %
          <input type="number" min={1} max={100} value={pct} onChange={(e) => setPct(e.target.value)} />
        </label>
      )}
      {a.when.kind === "time" && (
        <label>
          Время
          <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
        </label>
      )}
      {a.when.kind !== "time" && (
        <label>
          Циклов
          <input type="number" min={1} max={6} value={cycles} onChange={(e) => setCycles(e.target.value)} />
        </label>
      )}
      <label>
        Живёт до
        <input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
      </label>
      <span className="alarm-actions">
        <button type="submit" className="btn btn-sm" disabled={busy}>
          {busy && <Loader2 size={12} className="spin" />} Сохранить
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onDone} disabled={busy}>
          Отмена
        </button>
      </span>
      {error && (
        <div className="alarm-error coral" role="alert">
          {error}
        </div>
      )}
    </form>
  );
}
