// Счётчики относятся к запускам. Доля лимита аккаунта сюда не входит.
import { createHash } from "node:crypto";
import type { RunStatus, RunView } from "./run-types.ts";

import { type Tokens, type WorkStats } from "./work-types.ts";
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const tokens = (t: Tokens) => t && count(t.input) && count(t.output) &&
  (t.cached === null || (count(t.cached) && t.cached <= t.input)) && (t.reasoning === null || (count(t.reasoning) && t.reasoning <= t.output));
function sum(a: Tokens | null, b: Tokens | null) {
  if (!a || !b) return a ?? b;
  return { input: a.input + b.input, output: a.output + b.output,
    cached: a.cached === null || b.cached === null ? null : a.cached + b.cached,
    reasoning: a.reasoning === null || b.reasoning === null ? null : a.reasoning + b.reasoning };
}
const fields = ["turns", "steps", "retries", "interventions", "activeMs", "waitMs", "subagentSteps", "repeats", "runs"] as const;
const initial = (): WorkStats => ({ tokens: null, turns: 0, steps: 0, retries: 0, interventions: 0, activeMs: 0,
  waitMs: 0, subagentSteps: 0, repeats: 0, runs: 1, incomplete: false });

export class TaskMeter {
  private last = new Map<string, Tokens>();
  private state: RunStatus = "idle";
  private at = 0;
  private stats = initial();
  private processResumed = false;
  private sub = new Set<string>();

  transition(next: RunStatus, now = Date.now()) {
    const elapsed = Math.max(0, now - this.at);
    if (this.state === "working") this.stats.activeMs += elapsed;
    if (this.state === "queued" || this.state === "waiting") this.stats.waitMs += elapsed;
    this.at = now;
    this.state = next;
  }

  process(resume: boolean) { this.processResumed = resume; }
  retry() { this.stats.retries++; }
  intervene() { this.stats.interventions++; }
  subagent(id: string) {
    if (!this.sub.has(id)) this.stats.subagentSteps++;
    this.sub.add(id);
    if (this.sub.size > 512) this.sub.delete(this.sub.values().next().value!);
  }

  observe(session: string, value: Tokens, baseline = this.processResumed) {
    if (!tokens(value)) { this.stats.incomplete = true; return; }
    const key = createHash("sha256").update(session).digest("hex");
    const old = this.last.get(key);
    if (old && (value.input < old.input || value.output < old.output)) {
      // Новый интервал либо старое событие. Не приписываем задаче неизвестный расход до сброса.
      this.stats.incomplete = true;
      return;
    }
    this.last.set(key, value);
    if (!old && baseline) { this.stats.incomplete = true; return; } // старый журнал без базы
    if (!old) { this.stats.tokens = sum(this.stats.tokens, value); return; }
    const input = value.input - old.input, output = value.output - old.output;
    if (!input && !output) return;
    const sub = (a: number | null, b: number | null, total: number) => a !== null && b !== null && a >= b && a - b <= total ? a - b : null;
    this.stats.tokens = sum(this.stats.tokens, { input, output, cached: sub(value.cached, old.cached, input), reasoning: sub(value.reasoning, old.reasoning, output) });
  }

  codex(session: string, total: Record<string, unknown> | null) {
    if (total && count(total.inputTokens) && count(total.outputTokens))
      this.observe("codex/" + session, { input: total.inputTokens, output: total.outputTokens,
        cached: count(total.cachedInputTokens) ? total.cachedInputTokens : null,
        reasoning: count(total.reasoningOutputTokens) ? total.reasoningOutputTokens : null });
  }

  result(session: string, steps: unknown, models: unknown, loop: string | null, turn?: { wrap: boolean; lastOk?: string }) {
    this.stats.turns++;
    if (count(steps)) this.stats.steps += steps;
    // У итогового хода без инструментов сохраняем подсказку. У следующего рабочего хода своя оценка.
    if (loop) {
      this.stats.repeats++;
      const step = turn?.lastOk;
      this.stats.repeatHint = step && /^[\w.:-]{1,160}$/.test(step) ? { step } : {};
    } else if (!turn?.wrap) delete this.stats.repeatHint;
    if (!models || typeof models !== "object") return;
    for (const [model, m] of Object.entries(models)) {
      if (!m || !count(m.inputTokens) || !count(m.outputTokens)) continue;
      const cached = count(m.cacheReadInputTokens) ? m.cacheReadInputTokens : null;
      this.observe("claude/" + session + "/" + model, {
        input: m.inputTokens + (cached ?? 0) + (count(m.cacheCreationInputTokens) ? m.cacheCreationInputTokens : 0),
        cached, output: m.outputTokens, reasoning: null,
      });
    }
  }

  view(now = Date.now()): WorkStats {
    const v = { ...this.stats };
    if (this.state === "working") v.activeMs += Math.max(0, now - this.at);
    if (this.state === "queued" || this.state === "waiting") v.waitMs += Math.max(0, now - this.at);
    return v;
  }
  snapshot() { return { stats: this.view(), last: [...this.last.entries()] }; }
  /** Счётчики без интервала, который ещё идёт: сами по себе, от одних часов, они не меняются. */
  settled() { return { stats: this.stats, last: [...this.last.entries()] }; }
  restore(data: unknown) {
    const x = data as Partial<ReturnType<TaskMeter["snapshot"]>> | null;
    if (!x?.stats || !fields.every(k => count(x.stats![k])) || (x.stats.tokens !== null && !tokens(x.stats.tokens))) return;
    this.stats = { ...x.stats, runs: 1 };
    const hint = this.stats.repeatHint;
    if (hint !== undefined && (!hint || typeof hint !== "object" ||
      (hint.step !== undefined && (typeof hint.step !== "string" || !/^[\w.:-]{1,160}$/.test(hint.step))))) delete this.stats.repeatHint;
    if (Array.isArray(x.last)) for (const row of x.last) {
      if (Array.isArray(row) && /^[a-f0-9]{64}$/.test(row[0]) && tokens(row[1])) this.last.set(row[0], row[1]);
    }
  }
}

export type HistoryStat = Pick<RunView, "taskId" | "requirementVersion" | "workStats"> & { runId: string };
export function groupWork(rows: RunView[], history: HistoryStat[] = []) {
  const sums = new Map<string, WorkStats>();
  const newest = new Map<string, number>();
  for (const row of [...history, ...rows]) {
    if (!row.taskId || !row.workStats) continue;
    const b = row.workStats;
    const a = sums.get(row.taskId);
    newest.set(row.taskId, Math.max(newest.get(row.taskId) ?? 0, row.requirementVersion ?? 1));
    if (!a) {
      const total = { ...b };
      delete total.repeatHint; // ссылка принадлежит ленте конкретного запуска
      sums.set(row.taskId, total);
      continue;
    }
    for (const k of fields) a[k] += b[k];
    a.incomplete ||= b.incomplete || !a.tokens || !b.tokens;
    a.tokens = sum(a.tokens, b.tokens);
  }
  for (const row of rows) {
    if (!row.taskId) continue;
    row.taskStats = sums.get(row.taskId);
    if (row.outcome && row.requirementVersion! < newest.get(row.taskId)!)
      row.outcome = { ...row.outcome, state: "stale", reason: "Есть новая версия требований задачи." };
  }
  return rows;
}
