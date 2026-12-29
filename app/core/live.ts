// Живые сессии: реестр ~/.claude/sessions/<pid>.json (его пишет сам Claude Code) плюс хвост
// транскрипта — что агент делал за последние минуты. Файл вырос — дочитывается только прирост.
import fsp from "node:fs/promises";
import path from "node:path";
import { alive } from "./files.ts";
import { paths } from "./paths.ts";
import { promptText } from "./history.ts";

export interface Pulse {
  t: number;
  k: "tool" | "reply" | "prompt";
  label: string;
}

export interface LiveSession {
  program?: string;
  window?: number;
  pid: number | null;
  sessionId: string;
  name: string | null;
  cwd: string;
  state: "working" | "waiting" | "turn"; // работает / вопрос держит ход / ход завершён
  since: number; // с какого момента в этом состоянии
  entrypoint: string | null;
  version: string | null;
  startedAt: number | null;
  /** id сессии в десктопе (local_…): из него собирается ссылка claude://claude.ai/epitaxy/<id>. */
  hostSessionId: string | null;
  quiet?: boolean;
  doing: string | null; // последнее действие: «Edit · core/live.ts»
  lastReply: string | null;
  lastAt: number | null;
  pulses: Pulse[]; // события за последние PULSE_WINDOW мс
}

interface Registry {
  pid: number;
  sessionId: string;
  cwd: string;
  name?: string;
  status?: string;
  updatedAt?: number;
  statusUpdatedAt?: number;
  startedAt?: number;
  entrypoint?: string;
  version?: string;
  hostSessionId?: string;
}

export const PULSE_WINDOW = 20 * 60e3;
// Хвост читается с запасом и удваивается, пока не покроет окно пульса: строки с записью файлов
// весят десятки килобайт, и фиксированного хвоста на 20 минут не хватает.
const TAIL_START = 512 * 1024;
const TAIL_MAX = 16 * 1024 * 1024;

type Json = Record<string, any>;

interface TailInfo {
  size: number;
  /** Разобрано до этого байта: конец последней полной строки. Недописанная строка дочитается в следующий раз. */
  offset: number;
  /** Ответ модели идёт несколькими строками с одним id: в пульсе он — одно событие. */
  lastMsg: string | null;
  pulses: Pulse[];
  doing: string | null;
  lastReply: string | null;
  lastAt: number | null;
}

const tails = new Map<string, TailInfo>();

function label(rawName: string, input: Json | undefined): string {
  const name = rawName.replace(/^mcp__(.+?)__/, "");
  const f = input?.file_path ?? input?.notebook_path ?? input?.path;
  if (typeof f === "string") return `${name} · ${f.split(/[\\/]/).slice(-2).join("/")}`;
  const s = input?.command ?? input?.pattern ?? input?.description ?? input?.url ?? input?.query ?? input?.skill;
  return typeof s === "string" ? `${name} · ${s.replace(/\s+/g, " ").slice(0, 60)}` : name;
}

const NL = 10;
const STAMP = '"timestamp":"';

async function span(fh: fsp.FileHandle, from: number, to: number): Promise<Buffer> {
  const buf = Buffer.alloc(to - from);
  const { bytesRead } = await fh.read(buf, 0, buf.length, from);
  return buf.subarray(0, bytesRead);
}

/** Начинается ли хвост раньше окна пульса: время первой записи после обрезанной строки. */
function covers(buf: Buffer, horizon: number): boolean {
  const nl = buf.indexOf(NL);
  const at = nl === -1 ? -1 : buf.indexOf(STAMP, nl);
  if (at === -1) return false;
  const text = buf.toString("latin1", at + STAMP.length, at + STAMP.length + 40);
  return Date.parse(text.slice(0, text.indexOf('"'))) < horizon;
}

/** Последнее, что было в транскрипте: действие, ответ, события окна пульса. now — подмена в проверках. */
export async function readTail(file: string, now = Date.now()): Promise<TailInfo | null> {
  const hit = tails.get(file);
  const horizon = now - PULSE_WINDOW;
  let info: TailInfo;
  let buf: Buffer;
  let from: number;
  try {
    const st = await fsp.stat(file);
    if (hit && hit.size === st.size) return hit;
    const fh = await fsp.open(file, "r");
    try {
      // С байта перед местом остановки: там конец строки, если файл дописали, а не переписали
      const grown = hit && hit.offset > 0 && st.size > hit.size && st.size - hit.offset < TAIL_MAX ? await span(fh, hit.offset - 1, st.size) : null;
      if (hit && grown && grown[0] === NL) {
        info = { ...hit, size: st.size, pulses: hit.pulses.filter((p) => p.t >= horizon) };
        buf = grown.subarray(1);
        from = hit.offset;
      } else {
        info = { size: st.size, offset: 0, lastMsg: null, pulses: [], doing: null, lastReply: null, lastAt: null };
        from = Math.max(0, st.size - TAIL_START);
        buf = await span(fh, from, st.size);
        while (from > 0 && st.size - from < TAIL_MAX && !covers(buf, horizon)) {
          const next = Math.max(0, st.size - (st.size - from) * 2);
          buf = Buffer.concat([await span(fh, next, from), buf]);
          from = next;
        }
        const cut = from > 0 ? buf.indexOf(NL) + 1 : 0; // первая строка обрезана
        buf = buf.subarray(cut);
        from += cut;
      }
    } finally {
      await fh.close();
    }
  } catch {
    return hit ?? null; // файл удалён или занят
  }
  const end = buf.lastIndexOf(NL) + 1;
  info.offset = from + end;
  for (const l of buf.toString("utf8", 0, end).split("\n")) {
    if (!l || l.length > 2_000_000 || l.includes('"isSidechain":true')) continue;
    if (!l.includes('"type":"assistant"') && !l.includes('"type":"user"')) continue;
    let o: Json;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    const t = Date.parse(o.timestamp);
    if (!Number.isFinite(t)) continue;
    if (o.type === "assistant" && Array.isArray(o.message?.content)) {
      info.lastAt = t;
      for (const c of o.message.content) {
        if (c?.type === "tool_use") {
          const lb = label(c.name ?? "?", c.input);
          info.doing = lb;
          if (t >= horizon) info.pulses.push({ t, k: "tool", label: lb });
        } else if (c?.type === "text" && c.text?.trim()) {
          const reply: string = c.text.trim().replace(/\s+/g, " ").slice(0, 220);
          info.lastReply = reply;
          info.doing = null;
          const id = o.message.id ?? null;
          if (t >= horizon && id !== info.lastMsg) info.pulses.push({ t, k: "reply", label: reply.slice(0, 80) });
          info.lastMsg = id;
        }
      }
    } else if (o.type === "user" && !o.isMeta) {
      const text = promptText(o.message?.content);
      if (text) {
        info.lastAt = t;
        if (t >= horizon) info.pulses.push({ t, k: "prompt", label: text.slice(0, 80) });
      }
    }
  }
  info.pulses = info.pulses.slice(-120);
  tails.set(file, info);
  return info;
}

export async function readLive(findFile: (sessionId: string, cwd: string) => string | null): Promise<LiveSession[]> {
  let names: string[];
  try {
    names = (await fsp.readdir(paths.sessions)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: LiveSession[] = [];
  const read = new Set<string>();
  for (const f of names) {
    let r: Registry;
    try {
      r = JSON.parse(await fsp.readFile(path.join(paths.sessions, f), "utf8")) as Registry;
    } catch {
      continue; // файл переписывается прямо сейчас
    }
    // Реестр пишет Claude Code, формат меняется: запись без папки или id — не повод ронять остальные
    if (!r?.pid || typeof r.sessionId !== "string" || typeof r.cwd !== "string" || !alive(r.pid)) continue;
    const file = findFile(r.sessionId, r.cwd);
    if (file) read.add(file);
    const tail = file ? await readTail(file) : null;
    const working = r.status === "busy";
    out.push({
      pid: r.pid,
      sessionId: r.sessionId,
      name: r.name ?? null,
      cwd: r.cwd,
      state: working ? "working" : "turn",
      since: r.statusUpdatedAt ?? r.updatedAt ?? Date.now(),
      entrypoint: r.entrypoint ?? null,
      version: r.version ?? null,
      startedAt: r.startedAt ?? null,
      hostSessionId: typeof r.hostSessionId === "string" && /^local_[\w-]+$/.test(r.hostSessionId) ? r.hostSessionId : null,
      doing: working ? tail?.doing ?? null : null,
      lastReply: tail?.lastReply ?? null,
      lastAt: tail?.lastAt ?? null,
      pulses: tail?.pulses ?? [],
    });
  }
  for (const file of tails.keys()) if (!read.has(file)) tails.delete(file);
  // Работающие сверху, затем свежие по времени последнего события.
  return out.sort((a, b) => (a.state === b.state ? (b.lastAt ?? b.since) - (a.lastAt ?? a.since) : a.state === "working" ? -1 : 1));
}
