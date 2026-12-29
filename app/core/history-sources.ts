// Один и тот же источник для обхода, наблюдателя, индекса, ленты, поиска и списка работающих.
import path from "node:path";
import fsp from "node:fs/promises";
import type { Stats } from "node:fs";
import type { SessionRecord } from "./history.ts";
import type { LiveSession } from "./live.ts";
import type { Item } from "./transcript.ts";
import { claudeHistory } from "./history-claude.ts";
import { codexHistory } from "./history-codex.ts";
import { geminiHistory } from "./history-gemini.ts";
import { paths } from "./paths.ts";

export type SessionInfo = { cwd: string | null; aiTitle: string | null };
export interface HistorySource {
  root: string;
  depth: number;
  /** Для программ с отдельным каталогом разговоров. Ключ — полный путь журнала. */
  catalog?(): Promise<ReadonlyMap<string, SessionInfo>>;
  /** Отсев записей из прежнего снимка до первого показа панели. */
  restore?(): (r: SessionRecord) => boolean;
  id(name: string): string | null;
  index(r: SessionRecord, line: Buffer, alien?: ReadonlySet<string>): void | false;
  countSubagents?(r: SessionRecord): Promise<number>;
  live(records: ReadonlyMap<string, SessionRecord>, find: (id: string, cwd: string) => string | null): Promise<LiveSession[]>;
  // Для форматов со своим декодером. У Claude остаётся быстрый отбор по байтам.
  items?(line: Buffer, i: number): Item[];
  accept?(r: SessionRecord): boolean;
  inherit?(r: SessionRecord, file: string): Promise<void>;
  stale?(r: SessionRecord): boolean;
  safe?(file: string): Promise<boolean>;
}

export const sources = [
  claudeHistory(paths.projects),
  codexHistory(path.join(paths.home, ".codex", "sessions")),
  codexHistory(path.join(paths.home, ".codex", "archived_sessions"), true),
  geminiHistory(path.join(paths.home, ".gemini", "antigravity-cli")),
  geminiHistory(path.join(paths.home, ".gemini", "antigravity")),
];
export const sourceFor = (file: string, list = sources) => list.find((s) => s.id(path.relative(s.root, file)));

export async function plainFile(file: string) {
  const st = await fsp.lstat(file).catch(() => null);
  if (!st?.isFile() || st.nlink !== 1) return false;
  const real = await fsp.realpath(file).catch(() => "");
  return !!real && path.relative(file, real) === "";
}

export async function sourceFiles(source: HistorySource) {
  const files: { file: string; id: string; st: Stats; source: HistorySource; info?: SessionInfo }[] = [];
  async function add(file: string, info?: SessionInfo) {
    const id = source.id(path.relative(source.root, file));
    if (!id) return;
    const st = await fsp.lstat(file).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
      return null;
    });
    if (st?.isFile()) files.push({ file, id, st, source, info });
  }
  async function visit(dir: string, depth: number) {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return [];
    });
    if (depth < source.depth) {
      for (const d of entries) if (d.isDirectory()) await visit(path.join(dir, d.name), depth + 1);
      return;
    }
    await Promise.all(entries.filter((d) => d.isFile()).map((d) => add(path.join(dir, d.name))));
  }
  if (source.safe) {
    const real = await fsp.realpath(source.root).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return "";
    });
    if (!real || path.relative(source.root, real)) return files;
  }
  if (source.catalog) {
    const entries = [...await source.catalog()];
    for (let i = 0; i < entries.length; i += 64)
      await Promise.all(entries.slice(i, i + 64).map(([file, info]) => add(file, info)));
  } else await visit(source.root, 0);
  return files;
}
