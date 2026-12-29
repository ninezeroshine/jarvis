// Журналы запусков при старте ядра. Поднять нужно три десятка, а лежат сотни, и читать их все целиком — секунды до открытия
// панели, с каждым запуском дольше (замер 2026-12-25: 650 журналов — 4–6 с). Поэтому от каждого рядом хранится выжимка: вид
// запуска, счётчики и открытые листы опроса. По ней ядро выбирает, кого поднять, и целиком читает только их.
import fs from "node:fs";
import path from "node:path";
import { whenFree } from "./files.ts";
import type { RunItem, RunView } from "./run-types.ts";

/** Журнал запуска на диске (Run.snapshot). carry и held в журналах до 2026-11-21 нет, heldFiles и media — до вложений. */
export type SavedRun = { init?: unknown; attachmentIds?: unknown; meter?: unknown; review?: unknown; taskState?: unknown; view: RunView; items: RunItem[]; carry?: string[]; held?: string | null; heldFiles?: string[]; heldTurnSet?: unknown; deep?: unknown; media?: number; turnCut?: unknown; restartCut?: unknown; softStop?: unknown; unread?: unknown; rev?: unknown };
/** Журнал при выборе: из ленты только открытые листы, file — откуда прочитать целиком (whole). */
export type Digest = Pick<SavedRun, "view" | "items" | "meter" | "restartCut"> & { file: string };

/** Менять вместе с составом Digest: выжимка другой версии собирается заново. */
const VERSION = 1;
const pending = new Map<string, Promise<void>>();

/** Повторная загрузка может прийти до окончания записи. Публикуем снимки по порядку, без общего файла с другим процессом. */
function saveDigest(cache: string, text: string) {
  const kept = (pending.get(cache) ?? Promise.resolve()).then(async () => {
    const tmp = `${cache}.${process.pid}.tmp`;
    try {
      await fs.promises.writeFile(tmp, text);
      whenFree(() => fs.renameSync(tmp, cache));
    } catch (e) {
      console.warn("[runs] выжимка журналов:", (e as Error).message);
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    }
  }).finally(() => {
    if (pending.get(cache) === kept) pending.delete(cache);
  });
  pending.set(cache, kept);
  return kept;
}
interface Cached {
  size: number;
  mtimeMs: number;
  d: Omit<Digest, "file">;
}

/** null — не читается: не JSON или без вида и ленты; undefined — пустой объект, данных в нём нет и терять нечего. */
export function readJournal(file: string): SavedRun | null | undefined {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8")) as SavedRun | null;
    if (s && typeof s === "object" && !Array.isArray(s) && Object.keys(s).length === 0) return undefined;
    return s && typeof s.view?.id === "string" && Array.isArray(s.items) ? s : null;
  } catch {
    return null;
  }
}

/** Журнал целиком; проверки отдают готовый — у него file нет. */
export const whole = (s: SavedRun | Digest): SavedRun | null => ("file" in s ? (readJournal(s.file) ?? null) : s);

function cached(file: string): Record<string, Cached> {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { v?: number; runs?: Record<string, Cached> };
    return raw.v === VERSION && raw.runs && typeof raw.runs === "object" ? raw.runs : {};
  } catch {
    return {}; // выжимки ещё нет или она испорчена: журналы прочитаются целиком
  }
}

/** Выжимки журналов из папок dirs; bad — имена битых. cache — файл выжимок: неизменившийся журнал второй раз не открывается. kept — выжимки записаны. */
export function readDigests(dirs: readonly string[], cache: string): { saved: Digest[]; bad: string[]; read: number; kept: Promise<void> } {
  const had = cached(cache);
  const next: Record<string, Cached> = {};
  const saved: Digest[] = [], bad: string[] = [];
  let read = 0;
  let kept = Promise.resolve();
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(dir, name);
      const st = fs.statSync(file, { throwIfNoEntry: false });
      if (!st) continue;
      let c: Cached | undefined = had[file];
      if (c?.size !== st.size || c.mtimeMs !== st.mtimeMs) {
        read++;
        const s = readJournal(file);
        if (!s) {
          if (s === null) bad.push(name);
          else console.warn(`[run] пропущен пустой журнал: ${name}`);
          continue;
        }
        c = { size: st.size, mtimeMs: st.mtimeMs, d: { view: s.view, items: s.items.filter((x) => x.k === "survey" && x.state === "open"), meter: s.meter, restartCut: s.restartCut } };
      }
      next[file] = c;
      saved.push({ ...c.d, file });
    }
  }
  if (read || Object.keys(had).length !== saved.length || pending.has(cache)) {
    // Кэш: не записался — следующий старт прочитает журналы заново
    kept = saveDigest(cache, JSON.stringify({ v: VERSION, runs: next }));
  }
  return { saved, bad, read, kept };
}
