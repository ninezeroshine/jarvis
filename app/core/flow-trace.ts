// Следы агентов Workflow на диске. Claude Code ведёт транскрипт каждого в <сессия>/subagents/workflows/<номер>/agent-<id>.jsonl
// (проба 2026-12-26, 2.1.358). По ним видно, чей это агент и когда сценарий последний раз что-то сделал. Папки нет или
// раскладка сменилась — следов нет, и ядро опирается на остальные признаки.
import fs from "node:fs";
import path from "node:path";

/** Так программа называет агента сценария, которому сценарий не дал своего типа. */
export const FLOW_AGENT = "workflow-subagent";

/** transcript — файл сессии из входа перехвата. since — раньше этого времени файлы не в счёт. */
export function flowFiles(transcript: string, since = 0): { name: string; at: number }[] {
  if (!transcript.endsWith(".jsonl")) return [];
  const root = path.join(transcript.slice(0, -".jsonl".length), "subagents", "workflows");
  const out: { name: string; at: number }[] = [];
  try {
    for (const d of fs.readdirSync(root))
      for (const name of fs.readdirSync(path.join(root, d))) {
        const at = fs.statSync(path.join(root, d, name), { throwIfNoEntry: false })?.mtimeMs ?? 0;
        if (at > since) out.push({ name, at });
      }
  } catch {
    // сценариев у сессии не было или папку читают в миг её создания
  }
  return out;
}

/** Агент сценария: по типу, а у агента со своим типом — по файлу транскрипта. */
export const isFlowAgent = (transcript: string, id: string, type: unknown) => type === FLOW_AGENT || flowFiles(transcript).some((f) => f.name === `agent-${id}.jsonl`);

/** Когда агенты сценариев последний раз писали; 0 — следов нет. */
export const flowWrote = (transcript: string) => Math.max(0, ...flowFiles(transcript).map((f) => f.at));
