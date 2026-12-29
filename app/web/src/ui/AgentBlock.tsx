// Субагент своим блоком: кто, что поручено, чем занят, сколько работает; внутри — поручение, шаги и итог.
// Здесь же строка фоновой команды: у обеих одна задача программы (task) и одна кнопка остановки.
import { Bot, ChevronDown, CircleStop, Loader2, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { RunItem, StepTask } from "../lib/types.ts";
import { stopTask } from "../lib/control.ts";
import { secs } from "../lib/feed.ts";
import { plural, tok } from "../lib/format.ts";
import { Markdown } from "./Markdown.tsx";
import { SwapText, useNow } from "./primitives.tsx";

type Tool = Extract<RunItem, { k: "tool" }>;
export const isAgentStep = (it: RunItem): it is Tool & { name: "Agent" | "Task" } => it.k === "tool" && (it.name === "Agent" || it.name === "Task");

export function Elapsed({ task }: { task: StepTask }) {
  return task.state === "run" ? <Ticking start={task.start} /> : task.ms ? <span className="faint num">{secs(task.ms)}</span> : null;
}
function Ticking({ start }: { start: number }) {
  return <span className="faint num">{secs(useNow(1000) - start)}</span>;
}

/** Остановить одну задачу: ход агента идёт дальше. Пока программа не подтвердила, кнопка крутится; отказ оживляет её. */
export function StopTask({ runId, task }: { runId: string; task: StepTask }) {
  const [busy, setBusy] = useState(false);
  if (task.state !== "run") return null;
  return (
    <button
      type="button"
      className="btn btn-sm btn-ghost task-stop"
      disabled={busy}
      data-tip-end
      data-tip="Остановить только эту задачу: агент продолжит работу"
      onClick={() => {
        setBusy(true);
        void stopTask(runId, task.id).then((r) => r === null && setBusy(false));
      }}
    >
      {busy ? <Loader2 size={13} className="spin" /> : <CircleStop size={13} />} {busy ? "Останавливаю" : "Остановить"}
    </button>
  );
}

/** Фоновая команда под строкой своего шага. */
export function BgTask({ runId, task }: { runId: string; task: StepTask }) {
  return (
    <div className="th-bg">
      <span className={`dot ${task.state === "run" ? "dot-lime is-live" : task.state === "err" ? "dot-coral" : ""}`} />
      <span>{task.state === "run" ? "работает в фоне" : task.state === "ok" ? "фоновая команда закончилась" : task.state === "err" ? "фоновая команда упала" : "фоновая команда остановлена"}</span>
      <Elapsed task={task} />
      <StopTask runId={runId} task={task} />
    </div>
  );
}

export function AgentBlock({ runId, it, steps, open, onToggle, children }: { runId: string; it: Tool; /** Шагов внутри. */ steps: number; open: boolean; onToggle: () => void; children?: ReactNode }) {
  const task = it.task;
  const state = task?.state ?? (it.status === "cut" ? "stopped" : it.status);
  const result = task?.result || (task?.bg ? "" : it.preview);
  const n = Math.max(steps, task?.tools ?? 0);
  return (
    <section className={`agent-block is-${state}`} data-step={it.id} aria-label={`Субагент: ${task?.what || it.target}`}>
      <div className="agent-head">
        <button type="button" className="th-step agent-toggle" onClick={onToggle} aria-expanded={open}>
          <span className="th-step-icon">{state === "run" ? <Loader2 size={14} className="spin" /> : state === "err" ? <X size={14} className="coral" /> : <Bot size={14} />}</span>
          <span className="th-step-name">{task?.who ? `субагент ${task.who}` : "субагент"}</span>
          <span className="clip agent-what">{(task?.what || it.target).replace(/^субагент · /, "")}</span>
          <ChevronDown size={13} className="th-turn" />
        </button>
        {task && <StopTask runId={runId} task={task} />}
      </div>
      <div className="agent-meta faint">
        {state === "stopped" && <span>остановлен</span>}
        {state === "err" && <span className="coral">не закончил</span>}
        {task && <Elapsed task={task} />}
        {n > 0 && (
          <span className="num">
            {n} {plural(n, ["шаг", "шага", "шагов"])}
          </span>
        )}
        {!!task?.tokens && <span className="num">{tok(task.tokens)} токенов</span>}
        {state === "run" && <SwapText className="clip agent-now" text={task?.now ? `сейчас: ${task.now}` : "начинает"} />}
      </div>
      {open && (
        <div className="agent-body">
          {task?.prompt && (
            <div className="agent-part">
              <span className="agent-caption">Поручение</span>
              <p className="agent-prompt">{task.prompt}</p>
            </div>
          )}
          {children}
          {state !== "run" && result && (
            <div className="agent-part">
              <span className="agent-caption">Итог</span>
              <Markdown source={result} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
