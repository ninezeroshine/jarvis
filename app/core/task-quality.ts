// Сводка по сохранённым исполнителям для сопоставления одинаковых интервалов. Не запускает ядро.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { RUNS_DIR } from "./paths.ts";
import type { RunView } from "./run-types.ts";
import type { WorkResult, WorkStats } from "./work-types.ts";

export interface Sample {
  id: string;
  task: string;
  at: number;
  project: string | null;
  role: string | null;
  history: WorkResult[];
  stats?: WorkStats;
  truncated?: boolean;
}

export function quality(rows: Sample[], now: number, days: number) {
  const followup = days * 86_400_000;
  const tasks = new Map<string, Sample[]>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const group = tasks.get(row.task) ?? [];
    group.push(row);
    tasks.set(row.task, group);
  }
  let mature = 0, pending = 0, unverified = 0, manual = 0, reopened = 0, repeatFailure = 0, truncated = 0;
  let input = 0, output = 0, unknown = 0, interventions = 0, elapsed = 0;
  for (const group of tasks.values()) {
    const events = group.flatMap(s => s.history).sort((a, b) => a.at - b.at);
    const first = events.find(r => r.state === "verified");
    if (group.some(r => r.truncated)) truncated++;
    if (!first) {
      if (events.some(r => r.state === "manual")) manual++;
      else unverified++;
    } else if (first.at + followup > now) pending++;
    else {
      mature++;
      elapsed += Math.max(0, first.at - Math.min(...group.map(s => s.at)));
      const later = events.filter(e => e.at > first.at && e.at <= first.at + followup);
      if (later.length || group.some(s => s.at > first.at && s.at <= first.at + followup)) reopened++;
      if (later.some(e => e.evidence.some(x => !x.ok && first.evidence.some(c => c.ok && x.command === c.command)))) repeatFailure++;
    }
    for (const { stats } of group) {
      interventions += stats?.interventions ?? 0;
      if (!stats?.tokens || stats.incomplete) unknown++;
      if (stats?.tokens) { input += stats.tokens.input; output += stats.tokens.output; }
    }
  }
  return {
    days, tasks: tasks.size, runs: seen.size, unverified, manual, pending, mature, reopened, repeatFailure, truncated,
    withoutReopen: mature ? (mature - reopened) / mature : null,
    meanToVerificationMs: mature ? Math.round(elapsed / mature) : null,
    interventions, incompleteRuns: unknown,
    measuredInput: seen.size > 0 && rows.some(r => r.stats?.tokens) ? input : null,
    measuredOutput: seen.size > 0 && rows.some(r => r.stats?.tokens) ? output : null,
  };
}

export function sampleJournals(dir: string, project?: string, role?: string) {
  const rows: Sample[] = [];
  let skipped = 0;
  for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, file.name), "utf8"));
      const v: RunView = data.view;
      if (v.kind !== "worker" || (project && v.projectId !== project) || (role && v.role !== role)) continue;
      if (!v.taskId || !v.workStats || !Array.isArray(data.review?.history)) { skipped++; continue; }
      const history: WorkResult[] = data.review.history;
      if (!history.every(e => e && Number.isFinite(e.at) && Array.isArray(e.evidence) && e.evidence.every(x => x && typeof x.command === "string")))
        throw Error();
      const stats = v.workStats;
      if (![stats.interventions, stats.tokens?.input ?? 0, stats.tokens?.output ?? 0, v.createdAt].every(Number.isFinite)) throw Error();
      rows.push({ id: v.id, task: v.taskId, at: v.createdAt, project: v.projectId, role: v.role, history, stats, truncated: history.length >= 20 });
    } catch { skipped++; }
  }
  return { rows, skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const option = (k: string) => process.argv.slice(2).find(a => a.startsWith("--" + k + "="))?.slice(k.length + 3);
  const days = Number(option("days") ?? 7);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw Error("--days must be 1..365");
  const { rows, skipped } = sampleJournals(option("dir") ?? RUNS_DIR, option("project"), option("role"));
  const from = Date.parse(option("from") ?? "1970-01-01"), until = Date.parse(option("until") ?? "9999-12-31");
  if (!(from < until)) throw Error("Invalid interval");
  const started = new Map<string, number>();
  for (const r of rows) started.set(r.task, Math.min(started.get(r.task) ?? Infinity, r.at));
  const cohort = rows.filter(r => started.get(r.task)! >= from && started.get(r.task)! < until);
  console.log(JSON.stringify({ skipped, ...quality(cohort, Date.now(), days) }, null, 2));
}
