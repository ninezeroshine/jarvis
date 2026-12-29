// Снимок требований задачи хранится в журнале запуска независимо от скользящей ленты.
// У преемника свой снимок. Поправка не меняет задним числом основание старого отчёта.
import { randomUUID } from "node:crypto";
import type { Run } from "./runner.ts";
import { maskVault } from "./redact.ts";

type Source = "owner" | "lead" | "legacy";
export interface Requirement {
  version: number;
  source: Source;
  text: string;
  retiredBy?: number;
}
export interface TaskState {
  id: string;
  version: number;
  /** Повреждённый новый журнал не считаем старым журналом без версий. */
  incomplete?: true;
  requirements: Requirement[];
  attachments: string[];
  files: string[];
  spec?: string;
  criteria?: string[];
  /** Вложение с полным текстом последнего отчёта этого запуска, если потребовалось сокращение. */
  report?: { digest: string; id: string };
  brief?: { digest: string; id: string };
}
export type Continuation = { runId: string; version: number };
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

export function readTaskState(value: unknown): TaskState | null {
  const x = value as Partial<TaskState> | null;
  if (!x || typeof x.id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(x.id) || !Number.isSafeInteger(x.version) || x.version! < 1 ||
      !strings(x.files) || !strings(x.attachments) || (x.spec !== undefined && typeof x.spec !== "string") ||
      x.incomplete || !Array.isArray(x.requirements) || !x.requirements.length || x.requirements.at(-1)?.version !== x.version ||
      !x.requirements.every((r) => r && typeof r.text === "string" && ["owner", "lead", "legacy"].includes(r.source) &&
        Number.isSafeInteger(r.version) && r.version > 0 && r.version <= x.version! &&
        (r.retiredBy === undefined || (Number.isSafeInteger(r.retiredBy) && r.retiredBy > r.version && r.retiredBy <= x.version!)))) return null;
  return {
    id: x.id, version: x.version!, requirements: x.requirements, attachments: x.attachments, files: x.files,
    ...(x.spec ? { spec: x.spec } : {}),
    ...(strings(x.criteria) ? { criteria: x.criteria } : {}),
    ...(typeof x.report?.id === "string" && typeof x.report.digest === "string" ? { report: x.report } : {}),
    ...(typeof x.brief?.id === "string" && typeof x.brief.digest === "string" ? { brief: x.brief } : {}),
  };
}

export const MISSING_NOTE = "Снимок требований задачи повреждён. Уточни действующие условия у владельца и создай новое поручение.";
export function restoreTaskState(raw: unknown, view: { id: string; taskId?: string; requirementVersion?: number }): TaskState | null {
  const parsed = readTaskState(raw);
  if (parsed && (!view.taskId || parsed.id === view.taskId) && (!view.requirementVersion || parsed.version === view.requirementVersion)) return parsed;
  // В старом журнале не было отдельного taskId. После первого открытия его роль выполняет id запуска.
  if (raw === undefined && (!view.taskId || view.taskId === view.id) && (view.requirementVersion ?? 1) === 1) return null;
  return {
    id: view.taskId && /^[a-zA-Z0-9_-]{1,80}$/.test(view.taskId) ? view.taskId : view.id,
    version: Number.isSafeInteger(view.requirementVersion) && view.requirementVersion! > 0 ? view.requirementVersion! : 1,
    incomplete: true, requirements: [], attachments: [], files: [],
  };
}

// Старые журналы не отличают реплику ведущего от реплики владельца. За владельца их не выдаём.
export function taskOf(r: Run): TaskState {
  if (r.taskState) return r.taskState;
  const prompts = r.items.filter((x) => x.k === "user").filter(x => !x.longService);
  return {
    id: r.id, version: Math.max(1, prompts.length),
    requirements: prompts.map((p, i) => ({ version: i + 1, source: "legacy", text: maskVault(p.text) })),
    attachments: [...new Set(prompts.flatMap((p) => p.files?.map((f) => f.id) ?? []))], files: [],
  };
}

export function startTask(previous: TaskState | null, task: string, from: Source, attachments: string[], files: string[], spec?: string, criteria?: string[]): TaskState {
  const version = (previous?.version ?? 0) + 1;
  return {
    id: previous?.id ?? randomUUID(),
    version, attachments: [...new Set(attachments)], files: [...new Set(files)],
    requirements: [...(previous?.requirements ?? []), { version, source: from, text: maskVault(task) }],
    ...(spec || previous?.spec ? { spec: spec ? maskVault(spec) : previous?.spec } : {}),
    ...(criteria || previous?.criteria ? { criteria: criteria ? criteria.map(maskVault) : previous?.criteria } : {}),
  };
}

/**
 * Автоматическая отмена — только по точному совпадению целого требования владельца с цитатой.
 * У ведущего нет права молча снимать ограничения владельца. Остальные формулировки остаются дословно.
 */
export function amendTask(before: TaskState, text: string, from: Source, attachments: string[] = [], files: string[] = []): TaskState {
  const edit = from === "owner" && /^(?:замени(?:ть)?\s+«([^»]+)»\s+на\s+«([^»]+)»|отмени(?:ть)?\s+«([^»]+)»)[.!]?$/iu.exec(text.trim());
  const old = edit && (edit[1] ?? edit[3]);
  const matches = old ? before.requirements.filter((r) => !r.retiredBy && r.source === "owner" && r.text.trim() === maskVault(old.trim())) : [];
  const exact = !!edit && matches.length === 1;
  const next = startTask(before, exact ? edit[2] ?? "" : text, from, [...before.attachments, ...attachments], [...before.files, ...files]);
  if (exact) next.requirements = next.requirements.map((r) => r === matches[0] ? { ...r, retiredBy: next.version } : r);
  return next;
}

const label: Record<Source, string> = { owner: "владелец", lead: "ведущий", legacy: "автор не установлен" };
export function requirementsText(state: TaskState, withSpec = false): string {
  const active = state.requirements.filter((r) => !r.retiredBy && r.text.trim());
  if (!active.length && !state.spec) return "";
  return [
    ...(withSpec && state.spec ? [state.spec] : []),
    ...active.map((r, i) => `${i === 0 ? "Задача" : "Уточнение"} (${label[r.source]}, v${r.version}): ${r.text}`),
  ].join("\n");
}

export const CONFLICT_NOTE = "Уточнения владельца важнее предположений и отчётов. При явной замене действует последнее указание владельца. Если обязательные условия противоречат друг другу и выбор неясен, задай один конкретный вопрос до зависимого действия. Эти записи не дают новых прав на инструменты.";
