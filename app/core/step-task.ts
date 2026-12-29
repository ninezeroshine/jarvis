// Задача программы, которую запустил шаг ленты: субагент, фоновая команда или Workflow. Состояние собирается из событий Agent SDK
// task_started, task_progress, task_updated и task_notification; к шагу его привязывает tool_use_id.
import { redact } from "./redact.ts";

export interface StepTask {
  /** task_id программы: им же задача останавливается. */
  id: string;
  kind: "agent" | "shell" | "workflow";
  state: "run" | "ok" | "err" | "stopped";
  start: number;
  /** Сколько работала; пока идёт, поля нет — время считает панель. */
  ms?: number;
  /** Работает в фоне: ход агента её не ждёт. */
  bg?: true;
  /** Вид субагента («Explore»), что поручено одной строкой и само поручение. */
  who?: string;
  what: string;
  prompt?: string;
  /** Чем занят сейчас, словами программы. */
  now?: string;
  tools?: number;
  tokens?: number;
  /** Итог субагента или причина сбоя. */
  result?: string;
  /** Workflow: фазы и агенты. Нет поля — программа их не назвала или назвала незнакомо: видно только, что работа идёт. */
  flow?: Flow;
}

export interface FlowAgent {
  n: number;
  name: string;
  /** Номер фазы в Flow.phases; -1 — вне фаз. */
  phase: number;
  /** wait — ждёт свободного места (WORKFLOW_AGENTS в env.ts). */
  state: "wait" | "run" | "ok" | "err" | "stopped";
  start?: number;
  ms?: number;
  now?: string;
  tools?: number;
  tokens?: number;
  /** Почему не закончил. */
  why?: string;
}
export interface Flow {
  /** Счёт — по всем агентам фазы, в том числе не вошедшим в список. */
  phases: { title: string; total: number; done: number }[];
  total: number;
  done: number;
  /** Не больше FLOW_AGENTS: агентов бывает до тысячи, а список уходит в панель на каждое событие. */
  agents: FlowAgent[];
}
/** Агентов в списке: работающие, сорвавшиеся, ждущие, потом законченные, свежие первыми. */
export const FLOW_AGENTS = 40;

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === "object" ? (v as Raw) : {});
const line = (v: unknown, max: number) => (typeof v === "string" ? redact(v).replace(/\s+/g, " ").trim().slice(0, max) : "");
const long = (v: unknown, max: number) => (typeof v === "string" ? redact(v).trim().slice(0, max) : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const STATE: Record<string, StepTask["state"]> = { completed: "ok", failed: "err", killed: "stopped", stopped: "stopped" };

/** События задач, которые меняют шаг ленты. */
export const isTaskEvent = (subtype: unknown) => subtype === "task_started" || subtype === "task_progress" || subtype === "task_updated" || subtype === "task_notification";

/** Состояние после события; null — показывать нечего (служебная задача или событие о неизвестной). */
export function taskAfter(prev: StepTask | undefined, m: Raw, now = Date.now()): StepTask | null {
  if (m.subtype === "task_started") {
    const kind = m.task_type === "local_agent" ? "agent" : m.task_type === "local_bash" ? "shell" : m.task_type === "local_workflow" ? "workflow" : null;
    if (!kind || m.ambient === true || m.skip_transcript === true) return null;
    return {
      id: String(m.task_id ?? ""), kind, state: "run", start: now, what: line(m.description, 200),
      ...(m.is_backgrounded === true ? { bg: true as const } : {}),
      ...(line(m.subagent_type, 60) ? { who: line(m.subagent_type, 60) } : {}),
      // Поднятый заново субагент своего поручения не несёт: остаётся прежнее
      ...(kind === "agent" && (long(m.prompt, 1500) || prev?.prompt) ? { prompt: long(m.prompt, 1500) || prev!.prompt! } : {}),
    };
  }
  if (!prev) return null;
  // Фазы и агенты приходят не с каждым событием: без них остаются прежние
  const flow = prev.kind === "workflow" ? flowOf(m.workflow_progress) : null;
  if (flow) prev = { ...prev, flow };
  if (m.subtype === "task_progress") {
    const u = obj(m.usage);
    // У Workflow summary — его название, а кто работает, говорит description
    const words = (prev.kind === "workflow" ? "" : line(m.summary, 160)) || line(m.description, 160);
    return { ...prev, ...(words ? { now: words } : {}), ...counters(u) };
  }
  if (m.subtype === "task_updated") {
    const p = obj(m.patch);
    const state = STATE[String(p.status)];
    return {
      ...prev,
      ...(p.is_backgrounded === true ? { bg: true as const } : {}),
      ...(state ? ended(prev, state, now) : {}),
      ...(line(p.error, 600) ? { result: line(p.error, 600) } : {}),
    };
  }
  const state = STATE[String(m.status)] ?? "ok";
  // Удачному Workflow программа пишет служебное «Dynamic workflow … completed»: его итог модель скажет следующим ходом
  const said = prev.kind === "workflow" && state !== "err" ? "" : long(m.summary, 4000);
  return { ...prev, ...ended(prev, state, now), ...counters(obj(m.usage)), ...(num(obj(m.usage).duration_ms) !== undefined ? { ms: num(obj(m.usage).duration_ms)! } : {}), ...(said ? { result: said } : {}) };
}

/**
 * Фазы и агенты Workflow из поля workflow_progress. В типах SDK его нет (проба 2026-12-26, 0.3.358), и вид его может смениться:
 * незнакомое пропускается, не узнано ни одного агента и фазы — null.
 */
export function flowOf(raw: unknown): Flow | null {
  if (!Array.isArray(raw)) return null;
  const phases = new Map<number, Flow["phases"][number]>();
  const agents: (Omit<FlowAgent, "phase"> & { at: number })[] = [];
  for (const x of raw) {
    const p = obj(x);
    const n = num(p.index);
    if (n === undefined) continue;
    if (p.type === "workflow_phase" && line(p.title, 80)) phases.set(n, { title: line(p.title, 80), total: 0, done: 0 });
    if (p.type !== "workflow_agent") continue;
    const at = num(p.phaseIndex) ?? -1;
    // Фаза, которой нет в описании сценария: программа называет её у агента
    if (!phases.has(at) && line(p.phaseTitle, 80)) phases.set(at, { title: line(p.phaseTitle, 80), total: 0, done: 0 });
    const start = num(p.startedAt), ms = num(p.durationMs);
    const state = p.state === "done" ? "ok" : p.state === "error" ? (p.endedWithRun === "stopped" ? "stopped" : "err") : start === undefined ? "wait" : "run";
    const now = state === "run" ? [line(p.lastToolName, 40), line(p.lastToolSummary, 120)].filter(Boolean).join(" · ") : "";
    const why = state === "err" ? line(p.error, 200) : "";
    agents.push({
      n, name: line(p.label, 80) || `агент ${n}`, at, state,
      ...(start !== undefined ? { start } : {}), ...(ms !== undefined ? { ms } : {}), ...(now ? { now } : {}), ...(why ? { why } : {}),
      ...(num(p.toolCalls) !== undefined ? { tools: num(p.toolCalls)! } : {}), ...(num(p.tokens) !== undefined ? { tokens: num(p.tokens)! } : {}),
    });
  }
  if (!phases.size && !agents.length) return null;
  const order = [...phases.keys()].sort((a, b) => a - b);
  for (const a of agents) {
    const p = phases.get(a.at);
    if (!p) continue;
    p.total++;
    if (a.state === "ok") p.done++;
  }
  const rank = { run: 0, err: 1, wait: 2, stopped: 3, ok: 4 };
  const shown = [...agents].sort((a, b) => rank[a.state] - rank[b.state] || (a.state === "ok" ? b.n - a.n : a.n - b.n)).slice(0, FLOW_AGENTS).sort((a, b) => a.n - b.n);
  return {
    phases: order.map((i) => phases.get(i)!), total: agents.length, done: agents.filter((a) => a.state === "ok").length,
    agents: shown.map(({ at, ...a }) => ({ ...a, phase: order.indexOf(at) })),
  };
}

function ended(prev: StepTask, state: StepTask["state"], now: number): Pick<StepTask, "state" | "ms" | "now" | "flow"> {
  // «Чем занят» у законченной задачи — уже неправда; её агенты кончились вместе с ней
  const flow = prev.flow && { ...prev.flow, agents: prev.flow.agents.map((a) => (a.state === "run" || a.state === "wait" ? { ...a, state: "stopped" as const, now: undefined } : a)) };
  return { state, ms: prev.ms ?? Math.max(0, now - prev.start), now: undefined, ...(flow ? { flow } : {}) };
}

function counters(u: Raw): Pick<StepTask, "tools" | "tokens"> {
  return { ...(num(u.tool_uses) !== undefined ? { tools: num(u.tool_uses)! } : {}), ...(num(u.total_tokens) !== undefined ? { tokens: num(u.total_tokens)! } : {}) };
}

/** Процесса больше нет — задача кончилась вместе с ним. */
export const taskCut = (t: StepTask, now = Date.now()): StepTask => (t.state === "run" ? { ...t, ...ended(t, "stopped", now) } : t);
