// Что изменилось в папке запуска мимо инструментов правки: команда оболочки, владелец, другой исполнитель. Git говорит, чем
// папка отличается от начала хода, но не кто это сделал, поэтому такие правки панель только показывает. Git здесь только
// читает: --no-optional-locks не берёт index.lock, который в эту минуту нужен самому исполнителю.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ChangeKind } from "./changes-types.ts";

export interface GitBase {
  head: string;
  /** Файлы, которые уже отличались от коммита до начала хода, и их метка на тот момент. */
  dirty: Record<string, string>;
}
export interface GitChange {
  /** От папки запуска, через «/». */
  path: string;
  from?: string;
  kind: ChangeKind;
  /** Unified diff без заголовков файла; нет — файл двоичный или слишком большой. */
  text?: string;
  /** Файл был изменён ещё до начала хода: дифф против коммита показывает не только этот ход. */
  mixed?: true;
  /** Почему содержимое не взято вовсе: ключи, ссылка. */
  closed?: string;
}

const FILES_MAX = 60;
const TEXT_MAX = 200_000;
const NEW_MAX = 512 * 1024;

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["--no-optional-locks", "-c", "core.quotePath=false", ...args], { cwd, windowsHide: true, timeout: 20_000, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" }, (e, out) => resolve(e ? null : out));
  });
}

const list = (out: string | null) => (out ?? "").split("\0").filter(Boolean);
const untracked = (cwd: string) => git(cwd, ["ls-files", "-o", "--exclude-standard", "-z"]).then(list);

function stamp(cwd: string, rel: string): string {
  const st = fs.lstatSync(path.join(cwd, rel), { throwIfNoEntry: false });
  return st ? `${st.size}-${st.mtimeMs}` : "none";
}

/** Состояние папки перед ходом; null — не git или в нём ещё нет коммитов. */
export async function gitBase(cwd: string): Promise<GitBase | null> {
  const [head, changed, fresh] = await Promise.all([git(cwd, ["rev-parse", "--verify", "HEAD"]), git(cwd, ["diff", "--name-only", "-z", "--relative", "HEAD"]), untracked(cwd)]);
  if (!head) return null;
  return { head: head.trim(), dirty: Object.fromEntries([...list(changed), ...fresh].map((f) => [f, stamp(cwd, f)])) };
}

/**
 * Что с тех пор изменилось. more — сколько файлов сверх предела не показано. skip — файлы, которые показаны и без git,
 * closed — почему содержимое файла брать нельзя (null — можно).
 */
export async function gitSince(cwd: string, base: GitBase, skip: (rel: string) => boolean, closed: (rel: string) => string | null): Promise<{ files: GitChange[]; more: number }> {
  const diff = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", "--relative"];
  const [names, patch, fresh] = await Promise.all([git(cwd, [...diff, "--name-status", "-z", base.head]), git(cwd, [...diff, base.head]), untracked(cwd)]);
  const found: GitChange[] = [];
  // Порядок файлов в списке и в патче один; строки самого файла в патче начинаются со знака, поэтому заголовок не спутать
  const texts = (patch ?? "").split(/^(?=diff --git )/m).filter((t) => t.startsWith("diff --git "));
  const parts = list(names);
  let n = 0;
  for (let i = 0; i < parts.length; n++) {
    const code = parts[i++]![0]!;
    const from = code === "R" || code === "C" ? parts[i++] : undefined;
    const file = parts[i++];
    if (!file) break;
    const body = texts[n];
    const at = body?.search(/^@@ /m) ?? -1;
    found.push({
      path: file, ...(code === "R" && from ? { from } : {}),
      kind: code === "A" || code === "C" ? "create" : code === "D" ? "delete" : code === "R" ? "rename" : "modify",
      ...(body && at >= 0 && body.length <= TEXT_MAX ? { text: body.slice(at) } : body && /^similarity index 100%$/m.test(body) ? { text: "" } : {}),
    });
  }
  for (const f of fresh) found.push({ path: f, kind: "create" });
  const mine = found.filter((f) => !skip(f.path) && !(f.from && skip(f.from)) && base.dirty[f.path] !== stamp(cwd, f.path));
  const files = mine.slice(0, FILES_MAX).map(({ text: patched, ...f }): GitChange => {
    const why = closed(f.path) ?? (f.from ? closed(f.from) : null);
    if (why) return { ...f, closed: why };
    const text = patched ?? (f.kind === "create" ? created(path.join(cwd, f.path)) : undefined);
    return { ...f, ...(text !== undefined ? { text } : {}), ...(base.dirty[f.path] !== undefined ? { mixed: true as const } : {}) };
  });
  return { files, more: mine.length - files.length };
}

/** Новый файл, которого git ещё не знает, — тем же видом, что дифф. */
function created(file: string): string | undefined {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > NEW_MAX) return undefined;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
    if (text.includes("\0")) return undefined;
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
    return text ? `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}` : "";
  } catch {
    return undefined;
  }
}
