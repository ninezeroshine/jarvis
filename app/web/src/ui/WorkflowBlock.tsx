// Workflow своим блоком: сценарий, где работают несколько агентов. Видно фазы, агентов, их состояние и расход, и кнопка
// остановки. Программа не назвала ход (или назвала незнакомо) — остаётся строка «идёт работа».
import { ChevronDown, Loader2, Workflow, X } from "lucide-react";
import { memo, useState } from "react";
import type { FlowAgent, RunItem, StepTask } from "../lib/types.ts";
import { secs } from "../lib/feed.ts";
import { plural, tok } from "../lib/format.ts";
import { Elapsed, StopTask } from "./AgentBlock.tsx";
import { SwapText } from "./primitives.tsx";

type FlowStep = Extract<RunItem, { k: "tool" }> & { task: StepTask };
export const isFlowStep = (it: RunItem): it is FlowStep => it.k === "tool" && it.task?.kind === "workflow";

const STATE: Record<FlowAgent["state"], string> = { wait: "ждёт места", run: "работает", ok: "готово", err: "не закончил", stopped: "остановлен" };
const DOT: Record<FlowAgent["state"], string> = { wait: "", run: "dot-lime is-live", ok: "dot-lime", err: "dot-coral", stopped: "" };

function AgentRow({ a }: { a: FlowAgent }) {
  return (
    <li className={`flow-agent is-${a.state}`}>
      <span className={`dot ${DOT[a.state]}`} aria-hidden />
      <span className="clip flow-name" data-tip={a.name}>{a.name}</span>
      <span className={`clip flow-now ${a.state === "err" ? "coral" : "faint"}`} data-tip={a.why}>{a.why ? `${STATE.err}: ${a.why}` : a.now || STATE[a.state]}</span>
      {!!a.tokens && <span className="faint num">{tok(a.tokens)} токенов</span>}
      {!!a.ms && <span className="faint num">{secs(a.ms)}</span>}
    </li>
  );
}

export const WorkflowBlock = memo(function WorkflowBlock({ runId, it }: { runId: string; it: FlowStep }) {
  const { task } = it;
  const { flow, state } = task;
  // Пока работает — раскрыт, закончил — свёрнут; выбор человека сильнее
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = !!flow && (chosen ?? state === "run");
  const title = task.what || "без названия";
  const loose = flow?.agents.filter((a) => a.phase < 0) ?? [];
  const hidden = flow ? flow.total - flow.agents.length : 0;
  return (
    <section className={`agent-block is-${state}`} data-step={it.id} aria-label={`Workflow: ${title}`}>
      <div className="agent-head">
        <button type="button" className="th-step agent-toggle" onClick={() => setChosen(!open)} aria-expanded={open} disabled={!flow}>
          <span className="th-step-icon">{state === "run" ? <Loader2 size={14} className="spin" /> : state === "err" ? <X size={14} className="coral" /> : <Workflow size={14} />}</span>
          <span className="th-step-name">Workflow</span>
          <span className="clip agent-what">{title}</span>
          {flow && <ChevronDown size={13} className="th-turn" />}
        </button>
        <StopTask runId={runId} task={task} />
      </div>
      <div className="agent-meta faint">
        {state === "stopped" && <span>остановлен</span>}
        {state === "err" && <span className="coral">не закончил</span>}
        <Elapsed task={task} />
        {flow && (
          <span className="num">
            готово {flow.done} из {flow.total} {plural(flow.total, ["агента", "агентов", "агентов"])}
          </span>
        )}
        {!!task.tokens && <span className="num">{tok(task.tokens)} токенов</span>}
        {state === "run" && !open && <SwapText className="clip agent-now" text={task.now ? `сейчас: ${task.now}` : "идёт работа"} />}
      </div>
      {state === "err" && task.result && <p className="agent-prompt flow-why">{task.result}</p>}
      {open && (
        <div className="agent-body">
          {flow.phases.map((p, i) => (
            <div key={i} className="agent-part">
              <span className="agent-caption">
                {p.title}
                {p.total > 0 && <span className="num"> · {p.done} из {p.total}</span>}
              </span>
              <ul className="flow-agents">{flow.agents.filter((a) => a.phase === i).map((a) => <AgentRow key={a.n} a={a} />)}</ul>
            </div>
          ))}
          {loose.length > 0 && <ul className="flow-agents">{loose.map((a) => <AgentRow key={a.n} a={a} />)}</ul>}
          {hidden > 0 && <span className="faint">ещё {hidden} {plural(hidden, ["агент", "агента", "агентов"])} не {plural(hidden, ["показан", "показаны", "показаны"])}</span>}
        </div>
      )}
    </section>
  );
});
