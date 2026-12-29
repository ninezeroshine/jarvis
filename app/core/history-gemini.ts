// Личные профили agy и приложения Antigravity. Jarvis передаёт своей программе отдельный --gemini-dir.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import fsp from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dayKey, hourKey, HOURS_KEEP_DAYS, type SessionRecord } from "./history.ts";
import { plainFile, type HistorySource, type SessionInfo } from "./history-sources.ts";
import { alive, readJson } from "./files.ts";
import { paths } from "./paths.ts";
import { redact } from "./redact.ts";
import type { Item } from "./transcript.ts";

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const log = path.join(".system_generated", "logs", "transcript_full.jsonl");
const consultDir = (cwd: string) => /(?:^|[\\/])jarvis-consult-[^\\/]+(?:[\\/]|$)/i.test(cwd);

// Вопросы и черновики Neon идут в личный профиль. Учёт меняется независимо от каталога agy.
function neonIds() {
  const ids = new Set<string>();
  let saved: { conversations?: Record<string, { consultant?: string }> } | null;
  try { saved = readJson(path.join(paths.data, "consultants.json")) as typeof saved; }
  catch { return ids; } // Как в Consultants.load: при повреждении остаётся проверка рабочей папки.
  for (const [id, talk] of Object.entries(saved?.conversations ?? {}))
    if (talk?.consultant === "neon" && uuid.test(id)) ids.add("gemini-" + id.toLowerCase());
  return ids;
}

/** После аварийного выхода не трогаем копии работающего рядом ядра. */
export async function sweepGeminiCopies() {
  for (const d of await fsp.readdir(paths.data, { withFileTypes: true })) {
    const match = /^gemini-wal-(\d+)-[A-Za-z0-9]{6}$/.exec(d.name);
    if (!d.isDirectory() || !match || alive(Number(match[1]))) continue;
    const dir = path.join(paths.data, d.name);
    const files = await fsp.readdir(dir, { withFileTypes: true });
    if (files.some((f) => !f.isFile() || !/^catalog\.db(?:-wal|-shm)?$/.test(f.name))) continue;
    // Даже если после проверки появится другой файл, rmdir оставит непустую папку на месте.
    for (const f of files) await fsp.unlink(path.join(dir, f.name));
    await fsp.rmdir(dir);
  }
}

// null — нет единственной папки, undefined — запись неизвестного формата.
function workspace(value: unknown): string | null | undefined {
  if (value === "") return null;
  if (typeof value !== "string") return;
  try {
    const list = JSON.parse(value);
    if (!Array.isArray(list) || !list.every((v) => typeof v === "string")) return;
    if (list.some((uri) => consultDir(decodeURIComponent(new URL(uri).pathname)))) return;
    if (list.length !== 1) return null;
    const url = new URL(list[0]!);
    if (url.protocol !== "file:" || url.host || url.search || url.hash) return;
    const cwd = fileURLToPath(url);
    if (!path.isAbsolute(cwd) || /^[\\/]{2}/.test(cwd) || cwd.includes("\0") || redact(cwd) !== cwd) return;
    return cwd;
  } catch { return; }
}

async function stamp(file: string) {
  const st = await fsp.lstat(file, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (!st) return null;
  if (!await plainFile(file)) throw new Error("Каталог Gemini недоступен");
  const base = [st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
  const wal = file + "-wal";
  const side = await fsp.lstat(wal).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (!side) return { base, wal: null };
  if (!await plainFile(wal)) throw new Error("Журнал базы Gemini недоступен");
  // После checkpoint SQLite может повторно использовать WAL того же размера при открытом дескрипторе.
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(wal)) hash.update(chunk);
  return { base, wal: hash.digest("hex") };
}

async function readCatalog(root: string, app: string, file: string, copy: boolean) {
  const { DatabaseSync } = await import("node:sqlite");
  const uri = pathToFileURL(file).href + (copy ? "?mode=ro" : "?mode=ro&immutable=1");
  const db = new DatabaseSync(uri, { readOnly: true });
  const entries = new Map<string, SessionInfo>();
  try {
    const columns = db.prepare("PRAGMA table_info(conversation_summaries)").all();
    const level = columns.some((c) => c.name === "non_top_level") ? "non_top_level" : "nesting_depth";
    const rows = db.prepare("SELECT conversation_id, workspace_uris, title FROM conversation_summaries " +
      "WHERE app_data_dir = ? AND " + level + " = 0 AND parent_conversation_id = ''");
    for (const { conversation_id: id, workspace_uris, title } of rows.iterate(app)) {
      if (typeof id !== "string" || !uuid.test(id)) continue;
      const cwd = workspace(workspace_uris);
      if (cwd !== undefined) entries.set(path.join(root, id, log), { cwd, aiTitle: typeof title === "string" ? redact(title.trim()).slice(0, 200) || null : null });
    }
  } finally { db.close(); }
  return entries;
}

function catalog(root: string, app: string) {
  const file = path.join(root, "..", "conversation_summaries.db");
  let cached: { base: string; wal: string | null; entries: Map<string, SessionInfo> } | undefined;
  return async () => {
    const before = await stamp(file);
    if (!before) {
      cached = undefined;
      return new Map<string, SessionInfo>();
    }
    if (cached && cached.base === before.base && cached.wal === before.wal) return cached.entries;
    // SQLite создаёт -shm при чтении WAL. Даём ему только свою копию, оригиналы читаем обычным потоком.
    if (before.wal) await fsp.mkdir(paths.data, { recursive: true });
    const tmp = before.wal ? await fsp.mkdtemp(path.join(paths.data, "gemini-wal-" + process.pid + "-")) : null;
    try {
      const local = tmp ? path.join(tmp, "catalog.db") : file;
      if (tmp) {
        for (const suffix of ["", "-wal"])
          await pipeline(createReadStream(file + suffix), createWriteStream(local + suffix, { flags: "wx", mode: 0o600 }));
      }
      const entries = await readCatalog(root, app, local, !!tmp);
      const after = await stamp(file);
      if (!after || before.base !== after.base || before.wal !== after.wal) throw new Error("Каталог Gemini изменился во время чтения");
      cached = { ...after, entries };
      return entries;
    } finally {
      if (tmp) await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  };
}

function decode(line: Buffer, i: number): Extract<Item, { k: "prompt" | "text" }>[] {
  if (!line.includes("USER_INPUT") && !line.includes("PLANNER_RESPONSE")) return [];
  let o;
  try { o = JSON.parse(line.toString("utf8")); } catch { return []; }
  if (o?.status !== "DONE" || typeof o.content !== "string" || typeof o.created_at !== "string") return [];
  const t = Date.parse(o.created_at);
  if (!Number.isFinite(t)) return [];
  if (o.type === "USER_INPUT" && o.source === "USER_EXPLICIT") {
    // После закрывающей метки agy добавляет служебный контекст среды.
    const match = /^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(o.content);
    const text = match && redact(match[1]!.trim());
    if (text) return [{ k: "prompt", i, t, text }];
  }
  if (o.type === "PLANNER_RESPONSE" && o.source === "MODEL" && o.content.trim()) {
    const model = typeof o.model === "string" ? redact(o.model).slice(0, 120) : undefined;
    return [{ k: "text", i, t, text: redact(o.content), model }];
  }
  return [];
}

function index(r: SessionRecord, line: Buffer, program: string) {
  const x = decode(line, 0)[0];
  if (!x) return;
  r.program = program;
  r.messagesOnly = true;
  r.workspacesChecked = true;
  r.startedAt ??= x.t;
  r.lastAt = x.t;
  if (x.k === "prompt") {
    r.prompts++;
    r.lastPrompt = x.text.slice(0, 400);
    r.firstPrompt ??= r.lastPrompt;
    return;
  }
  r.replies++;
  r.lastReply = x.text.slice(0, 1200);
  if (x.model) {
    r.model = x.model;
    r.models[x.model] = (Object.hasOwn(r.models, x.model) ? r.models[x.model]! : 0) + 1;
  }
  const day = dayKey(x.t), hour = hourKey(x.t);
  r.days[day] = (r.days[day] ?? 0) + 1;
  if (Date.now() - x.t < HOURS_KEEP_DAYS * 86400e3) r.hours[hour] = (r.hours[hour] ?? 0) + 1;
}

export function geminiHistory(dir: string): HistorySource {
  const app = path.basename(dir);
  const program = app === "antigravity" ? "Antigravity" : "Gemini";
  const root = path.join(dir, "brain");
  const entries = catalog(root, app);
  const id = (name: string) => {
    const first = name.split(/[\\/]/)[0]!;
    return uuid.test(first) && name === path.join(first, log) ? "gemini-" + first.toLowerCase() : null;
  };
  return {
    root, depth: 3, id, index: (r, line) => index(r, line, program), items: decode,
    async catalog() {
      const all = await entries();
      if (!all.size) return all;
      const hidden = neonIds();
      if (!hidden.size) return all;
      return new Map([...all].filter(([file]) => !hidden.has(id(path.relative(root, file))!)));
    },
    restore() {
      const hidden = neonIds();
      return (r) => !hidden.has(r.id) && (r.cwd ? !consultDir(r.cwd) : !!r.workspacesChecked);
    },
    accept: (r) => r.program === program && r.prompts > 0,
    safe: async (file) => !!id(path.relative(root, file)) && plainFile(file),
    live: async () => [], // Сводка переживает процесс. По ней нельзя подтвердить работающий ход.
  };
}
