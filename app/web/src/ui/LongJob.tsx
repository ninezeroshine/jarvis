import { useEffect, useState } from "react";
import { remainingWork, type Budget } from "../../../core/long-types.ts";
import type { RunView } from "../lib/types.ts";
import { post } from "../lib/control.ts";
import "./long.css";

const defaults: Budget = { work: 480, total: 2880, week: 10, credits: false };
export function useBudget() {
  const [budget, set] = useState(defaults);
  return { budget, set, reset: () => set(defaults) };
}

function Credits({ value, change }: { value: boolean; change: (v: boolean) => void }) {
  return <label className="long-credit"><input type="checkbox" checked={value} onChange={e => change(e.target.checked)} />
    Разрешаю тратить купленные кредиты на эту задачу, даже если баланс неизвестен</label>;
}

function Limits({ budget, set }: Pick<ReturnType<typeof useBudget>, "budget" | "set">) {
  return <>
    <div className="long-cells">{(["work", "total", "week"] as const).map(key => {
      const unit = key === "week" ? 1 : 60;
      const value = budget[key] / unit;
      // Округление только для поля. До первого изменения в запрос уйдёт исходное число минут.
      const display = key === "week" ? value : Number(value.toFixed(2)) || Number(value.toPrecision(2));
      return <label key={key}>{({ work: "Работа, ч", total: "Общий срок, ч", week: "% недельного лимита" })[key]}
        <input type="number" step="any" min={0} required max={key === "week" ? 100 : undefined}
          defaultValue={display}
          onChange={e => set({ ...budget, [key]: Number(e.target.value) * unit })} /></label>;
    })}</div>
    <p>Закончится по тому, что кончится раньше. Расход считается по всей подписке.</p>
  </>;
}

export function LongFields({ budget, set }: ReturnType<typeof useBudget>) {
  return <section className="long-box">
    <strong>Долгая работа · Persistent</strong>
    <p>В задаче укажи, что считать готовым результатом. После сброса лимита работа продолжится сама, в том числе ночью.</p>
    <Limits budget={budget} set={set} />
    <Credits value={budget.credits} change={credits => set({ ...budget, credits })} />
  </section>;
}

const time = (ms: number) => {
  const m = Math.floor(Math.max(0, ms) / 60000);
  return m >= 60 ? Math.floor(m / 60) + " ч " + m % 60 + " мин" : m + " мин " + Math.floor(Math.max(0, ms) / 1000) % 60 + " с";
};
const until = (at: number) => new Date(at).toLocaleString("ru", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function LongJob({ run }: { run: RunView }) {
  const d = run.long!;
  const [now, setNow] = useState(Date.now);
  const [activeMs, setActiveMs] = useState(0);
  const [credits, agree] = useState(false);
  const [editing, edit] = useState(false);
  const limits = useBudget();
  const estimate = remainingWork(d);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (d.end) return;
    let last = Date.now();
    let delta = 0;
    setActiveMs(0);
    const id = setInterval(() => {
      const current = Date.now();
      if (d.since && !d.card && current - last <= 5000) delta += Math.max(0, current - last);
      setActiveMs(delta);
      setNow(current);
      last = current;
    }, 1000);
    return () => clearInterval(id);
  }, [d.end, d.since, d.card]);
  async function act(action: string) {
    setBusy(true);
    setError("");
    try {
      const { work, total, week } = limits.budget;
      await post("/api/runs/" + run.id + (action === "stop" ? "/stop" : "/long"),
        action === "limits" ? { action, limits: { work, total, week } } : { action, credits });
      edit(false);
      agree(false);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  const elapsed = (d.end ?? now) - d.start;
  const spent = d.spent + (d.since && !d.card ? activeMs : 0);
  const paused = d.phase === "paused";
  const fresh = !d.missingSince && d.measured && (d.end ?? now) - d.measured < 90000;
  const wake = d.sleeping ?? d.wake ?? d.waitReset;
  return <section className="long-box" aria-label="Долгая работа">
    <strong>Persistent · {d.card ? "Ждёт ответа на карточку" : d.phase === "sleep" && d.reason === d.checkpoint?.note ? "Ждёт продолжения" : d.reason}</strong>
    <details><summary>Цель · {d.goal.slice(0, 80)}{d.goal.length > 80 ? "…" : ""}</summary>{d.goal}</details>
    {d.grace && <p className="amber">Завершение до {until(d.grace)}</p>}
    <div className="long-cells">
      <span>Работа <b>{time(spent)}</b>осталось {time(d.work * 60000 - spent)}</span>
      <span>Всего <b>{time(elapsed)}</b>осталось {time(d.total * 60000 - elapsed)}</span>
      <span>% недельного лимита <b>{d.measured ? d.used + " %" : "нет данных"}</b>{d.measured && "осталось " + Math.max(0, d.week - d.used) + " %"}{!fresh && d.measured && <small> · замер {until(d.measured)}</small>}</span>
    </div>
    {d.missingSince && !d.end && <p className="amber">Лимит или кредиты · нет данных с {until(d.missingSince)}</p>}
    {!d.end && !editing && <p>Закончится по тому, что кончится раньше. Расход считается по всей подписке.</p>}
    {!d.end && (d.spent < 15 * 60000 || (d.samples ?? 0) < 2) && <p>Оценка остатка появится после 15 минут работы и двух замеров.</p>}
    {!d.end && fresh && estimate !== null && <p>{d.used <= 2 && "Грубая оценка при малом расходе. "}При нынешнем расходе выделенной доли хватит ещё примерно на {time(estimate)} работы.</p>}
    {!d.end && fresh && d.spent >= 15 * 60000 && (d.samples ?? 0) >= 2 && !d.used && <p>Пока расход ниже точности счётчика. Оценка появится после изменения расхода.</p>}
    <p>Ходов {d.turns}{wake && !d.card && !d.end && !paused ? " · " + (d.sleeping ? "спит до " : "ожидание до ") + until(wake) : ""}{run.doing && " · " + run.doing}</p>
    {d.checkpoint && (d.phase === "sleep" || !d.reason.endsWith(d.checkpoint.note)) && <p>Последний итог · {d.checkpoint.note}</p>}
    {d.credits ? <p className="amber">Разрешён расход кредитов</p> : paused && <Credits value={credits} change={agree} />}
    {editing && !d.end && <Limits {...limits} />}
    {error && <p className="coral" role="alert">{error}</p>}
    {!d.end && <div className="long-buttons">
      <button className="btn" disabled={busy} onClick={() => void act(paused ? "resume" : "pause")}>{busy ? "Подожди…" : paused ? "Продолжить" : "Пауза"}</button>
      <button className="btn btn-ghost" disabled={busy} onClick={() => void act("stop")}>Остановить</button>
      {editing ? <>
        <button className="btn" disabled={busy} onClick={() => void act("limits")}>Сохранить</button>
        <button className="btn btn-ghost" disabled={busy} onClick={() => edit(false)}>Отмена</button>
      </> : <button className="btn btn-ghost" disabled={busy} onClick={() => {
        limits.set({ work: d.work, total: d.total, week: d.week, credits: d.credits });
        edit(true);
      }}>Изменить пределы</button>}
    </div>}
  </section>;
}
