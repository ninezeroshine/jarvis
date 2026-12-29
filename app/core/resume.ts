// Продолжение сессии из истории: годится ли она, в какой папке пойдёт дальше и сколько разговора перечитает первый ход.
// Сам запуск — обычный (Control.startWorker): Claude Code поднимает копию разговора (resume с forkSession), файл исходной
// сессии не меняется (docs/boundaries/workers.md, «Продолжение сессии из истории»).
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fail } from "./errors.ts";
import { contextOf, sessionTitle, type SessionRecord } from "./history.ts";
import { insideDir, paths, placeKey } from "./paths.ts";
import { projectIdFor } from "./projects.ts";
import type { RunOrigin } from "./run-types.ts";

/** Программа, чьи сессии лежат в истории (~/.claude/projects): чужая этот разговор не поднимет. */
export const HISTORY_ENGINE = "claude";

/** Проверенная сессия: из неё можно начать запуск. */
export interface ResumeSource {
  origin: RunOrigin;
  cwd: string;
  projectId: string;
  /** Папка не та, где шла сессия, — словами; нет поля — та же. */
  moved?: string;
  /** Сколько токенов разговора прочитает первый ход; null — сессию только что сжали, нового замера ещё нет. */
  tokens: number | null;
}

/** Ответ панели до клика: можно ли продолжить и что при этом произойдёт. */
export type ResumeView =
  | { can: false; why: string; runId?: string }
  | { can: true; title: string; cwd: string; moved?: string; tokens: number | null; program: string; compactAt: number | null };

const isDir = (p: string) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory();
const claudeKey = (dir: string) => dir.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();

/**
 * Папка, где сессию начали: Claude Code кладёт транскрипт в папку с её именем. В записи — последняя рабочая папка, а агент
 * мог уйти в подпапку; ни одна папка выше не подошла — берётся она же.
 */
export function sessionHome(r: Pick<SessionRecord, "cwd" | "projectKey">): string | null {
  if (!r.cwd) return null;
  for (let d = path.resolve(r.cwd); ; d = path.dirname(d)) {
    if (claudeKey(d) === r.projectKey.toLowerCase()) return d;
    if (path.dirname(d) === d) return r.cwd;
  }
}

/** Реплика агента в транскрипте по её uuid: время и контекст на этом месте. null — такой в основном разговоре нет. */
export async function replyAt(file: string, uuid: string): Promise<{ t: number; tokens: number | null } | null> {
  if (!/^[\w-]{1,64}$/.test(uuid)) return null;
  const input = fs.createReadStream(file, "utf8");
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.includes(uuid)) continue;
      try {
        const o = JSON.parse(line) as Record<string, any>;
        if (o.uuid !== uuid || o.type !== "assistant" || o.isSidechain) continue;
        const u = o.message?.usage;
        const n = contextOf(u) + (u?.output_tokens ?? 0);
        return { t: Date.parse(o.timestamp) || 0, tokens: n > 0 ? n : null };
      } catch {
        // битая строка: формат меняется от версии к версии
      }
    }
    return null;
  } finally {
    input.destroy();
  }
}

/**
 * Проверить сессию перед продолжением. at — uuid реплики агента: разговор пойдёт от неё, без того, что было после. Отказ —
 * словами для владельца. Папка берётся из записи истории, а не из запроса панели.
 */
export async function resumeSource(r: SessionRecord, projectPath: (id: string) => string | null, at?: string): Promise<ResumeSource> {
  if (r.program) throw fail(`Продолжи разговор в ${r.program}. В панели он доступен только для чтения.`, 409);
  const home = sessionHome(r);
  if (!home) throw fail("В записи сессии нет рабочей папки: продолжать негде. Разговор остаётся для чтения.", 409);
  if (insideDir(home, paths.data)) throw fail("Это служебный вызов ядра Jarvis (сводка, замер лимита), а не разговор: продолжать в нём нечего.", 409);
  if (insideDir(placeKey(home), placeKey(paths.memory)))
    throw fail("Это разговор Джарвиса, помощника или утренний обход: без его инструментов он не продолжится. Напиши Джарвису — память проектов у него общая.", 409);
  if (!fs.existsSync(r.file)) throw fail("Файла разговора больше нет на диске: Claude Code удаляет старую историю сам. Начни новую сессию.", 409);
  if (!r.replies && !r.copied) throw fail("Агент в этой сессии ещё не ответил ни разу: продолжать нечего, начни новую.", 409);
  const projectId = projectIdFor(home);
  let cwd = home;
  let moved: string | undefined;
  if (!isDir(home)) {
    const p = projectPath(projectId);
    if (!p || !isDir(p)) throw fail(`Папки ${home} больше нет: продолжать негде. Разговор остаётся для чтения, а новую сессию можно начать в другой папке.`, 409);
    cwd = p;
    moved = `Папки ${home}, где шла сессия, больше нет: агент продолжит в папке проекта ${p}. Пути из разговора могут не совпасть.`;
  }
  const point = at ? await replyAt(r.file, at) : null;
  if (at && !point) throw fail("Этой реплики в файле сессии нет: обнови страницу и выбери её снова.", 409);
  // Нулевая точка кривой — сжатие: после него контекст прошлого ответа уже неверен
  const tokens = point ? point.tokens : r.curve.at(-1)?.[1] === 0 ? null : r.context || null;
  return { origin: { sessionId: r.id, title: sessionTitle(r).title, t: point?.t ?? r.lastAt ?? Date.now(), ...(at ? { at } : {}) }, cwd, projectId, tokens, ...(moved ? { moved } : {}) };
}

/** Имя запуска-продолжения: повторное продолжение приставку не копит. */
export const resumeTitle = (o: Pick<RunOrigin, "title" | "at">) => `${o.at ? "Ветка" : "Продолжение"}: ${o.title.replace(/^(?:(?:Продолжение|Ветка): )+/, "")}`;

/** Происхождение запуска из журнала на диске: форма проверяется. */
export function validOrigin(v: unknown): RunOrigin | undefined {
  const o = v as Partial<RunOrigin> | null | undefined;
  if (!o || typeof o.sessionId !== "string" || typeof o.title !== "string" || typeof o.t !== "number") return undefined;
  return { sessionId: o.sessionId, title: o.title, t: o.t, ...(typeof o.at === "string" ? { at: o.at } : {}) };
}
