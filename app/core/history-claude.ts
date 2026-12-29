// Формат Claude Code. Субагентов только считаем, их транскрипты не разбираем.
import fsp from "node:fs/promises";
import path from "node:path";
import { dayKey, hourKey, pushCurve, ID_TAIL, HOURS_KEEP_DAYS, type SessionRecord } from "./history.ts";
import { readLive } from "./live.ts";
import type { HistorySource } from "./history-sources.ts";

const M = {
  assistant: Buffer.from('"type":"assistant"'),
  user: Buffer.from('"type":"user"'),
  toolUseId: Buffer.from('"tool_use_id"'),
  isMeta: Buffer.from('"isMeta":true'),
  sidechain: Buffer.from('"isSidechain":true'),
  customTitle: Buffer.from('"type":"custom-title"'),
  agentName: Buffer.from('"type":"agent-name"'),
  aiTitle: Buffer.from('"type":"ai-title"'),
  summary: Buffer.from('"type":"summary"'),
  cost: Buffer.from('"type":"cost-state"'),
  compact: Buffer.from('"subtype":"compact_boundary"'),
};

/** Текст промпта пользователя без служебных обёрток. Пустая строка — не промпт. */
export function promptText(content: unknown): string {
  let s = "";
  if (typeof content === "string") s = content;
  else if (Array.isArray(content)) {
    for (const c of content) if (c && typeof c === "object" && (c as { type?: string }).type === "text") s += (c as { text?: string }).text ?? "";
  }
  if (!s) return "";
  const cmd = s.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) {
    const args = s.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? "";
    return `${cmd[1]!.trim()} ${args}`.trim().slice(0, 400);
  }
  // Служебные блоки целиком (до своего закрывающего тега), затем — обёртки без содержимого.
  // Вставленный текст (<pasted_content>) — часть промпта: снимаем только теги.
  s = s
    .replace(/<(system-reminder|local-command-[a-z-]+|bash-[a-z-]+|task-notification|side-sessions-event|ci-monitor-event)\b[^>]*>[\s\S]*?<\/\1>/g, "")
    .replace(/<\/?[a-z_-]+[^>]*>/g, "")
    .trim();
  if (!s || s.startsWith("[Request interrupted") || s.startsWith("Caveat:")) return "";
  return s.replace(/\s+/g, " ").slice(0, 400);
}

function touch(rec: SessionRecord, t: number) {
  if (!Number.isFinite(t)) return;
  if (rec.startedAt === null || t < rec.startedAt) rec.startedAt = t;
  if (rec.lastAt === null || t > rec.lastAt) rec.lastAt = t;
}

function envelope(rec: SessionRecord, o: Record<string, unknown>) {
  if (typeof o.cwd === "string") rec.cwd = o.cwd;
  if (typeof o.gitBranch === "string" && o.gitBranch) rec.gitBranch = o.gitBranch;
  if (typeof o.version === "string") rec.version = o.version;
  if (typeof o.entrypoint === "string") rec.entrypoint = o.entrypoint;
}

type Json = Record<string, any>;

/**
 * Размер контекста по usage ответа. Если в ходе был вызов советника, верхний usage складывает
 * несколько запросов основной модели (проверено: 288K + 289K = «577K»). Реальный контекст —
 * последняя итерация типа message.
 */
export function contextOf(u: Json | undefined): number {
  if (!u) return 0;
  const its = Array.isArray(u.iterations) ? (u.iterations as Json[]).filter((i) => i?.type === "message") : [];
  const src = its.length > 1 ? its.at(-1)! : u;
  return (src.input_tokens ?? 0) + (src.cache_read_input_tokens ?? 0) + (src.cache_creation_input_tokens ?? 0);
}

function onAssistant(rec: SessionRecord, o: Json, alien?: ReadonlySet<string>) {
  const m = o.message as Json | undefined;
  if (!m) return;
  const t = Date.parse(o.timestamp);
  touch(rec, t);
  envelope(rec, o);
  // Каждый блок ответа пишется отдельной строкой с тем же message.id и тем же usage.
  const id = (m.id as string | undefined) ?? (o.requestId as string | undefined) ?? null;
  // Ответ пришёл вместе с копией: заголовок, кривая и контекст его знают, счёт — у исходной сессии
  const copy = id !== null && !!alien?.has(id.slice(-ID_TAIL));
  if (Array.isArray(m.content)) {
    for (const c of m.content) {
      if (c?.type === "tool_use" && typeof c.name === "string" && !copy) rec.tools[c.name] = (rec.tools[c.name] ?? 0) + 1;
      else if (c?.type === "text" && typeof c.text === "string" && c.text.trim().length > 20) rec.lastReply = c.text.trim().slice(0, 1200);
    }
  }
  if (id !== null && id === rec.lastMsgId) return;
  rec.lastMsgId = id;
  if (o.isApiErrorMessage || m.model === "<synthetic>") return;
  if (id !== null && id.length >= ID_TAIL) rec.ids += id.slice(-ID_TAIL);
  if (copy) {
    rec.copied!.replies++;
    if (Number.isFinite(t)) rec.copied!.until = Math.max(rec.copied!.until, t);
    rec.prompts -= rec.asked;
  }
  rec.asked = 0;
  if (typeof m.model === "string") {
    rec.model = m.model;
    if (!copy) rec.models[m.model] = (rec.models[m.model] ?? 0) + 1;
  }
  const u = m.usage as Json | undefined;
  if (u) {
    const input = u.input_tokens ?? 0, cacheRead = u.cache_read_input_tokens ?? 0, cacheWrite = u.cache_creation_input_tokens ?? 0;
    if (!copy) {
      rec.tokens.input += input;
      rec.tokens.output += u.output_tokens ?? 0;
      rec.tokens.cacheRead += cacheRead;
      rec.tokens.cacheWrite += cacheWrite;
    }
    const ctx = contextOf(u);
    if (ctx > 0) {
      rec.context = ctx;
      if (ctx > rec.contextPeak) rec.contextPeak = ctx;
      if (Number.isFinite(t)) pushCurve(rec, [t, ctx]);
    }
  }
  if (copy) return;
  rec.replies++;
  if (Number.isFinite(t)) {
    const k = dayKey(t);
    rec.days[k] = (rec.days[k] ?? 0) + 1;
    if (Date.now() - t < HOURS_KEEP_DAYS * 86400e3) {
      const h = hourKey(t);
      rec.hours[h] = (rec.hours[h] ?? 0) + 1;
    }
  }
}

function onUser(rec: SessionRecord, o: Json) {
  const t = Date.parse(o.timestamp);
  touch(rec, t);
  envelope(rec, o);
  const text = promptText(o.message?.content);
  if (!text) return;
  rec.prompts++;
  rec.asked++;
  if (!rec.firstPrompt) rec.firstPrompt = text;
  rec.lastPrompt = text;
}

function handleLine(rec: SessionRecord, line: Buffer, alien?: ReadonlySet<string>) {
  if (line.includes(M.sidechain)) return;
  try {
    if (line.includes(M.assistant)) {
      const o = JSON.parse(line.toString("utf8")) as Json;
      if (o.type === "assistant") onAssistant(rec, o, alien);
      return;
    }
    if (line.includes(M.user)) {
      if (line.includes(M.toolUseId) || line.includes(M.isMeta)) return;
      const o = JSON.parse(line.toString("utf8")) as Json;
      if (o.type === "user") onUser(rec, o);
      return;
    }
    if (line.length > 65536) return;
    if (line.includes(M.customTitle)) rec.customTitle = String(JSON.parse(line.toString("utf8")).customTitle ?? "") || rec.customTitle;
    else if (line.includes(M.agentName)) {
      const o = JSON.parse(line.toString("utf8")) as Json;
      rec.agentName = String(o.agentName ?? o.name ?? "") || rec.agentName;
    } else if (line.includes(M.aiTitle)) rec.aiTitle = String(JSON.parse(line.toString("utf8")).aiTitle ?? "") || rec.aiTitle;
    else if (line.includes(M.summary)) rec.summary = String(JSON.parse(line.toString("utf8")).summary ?? "") || rec.summary;
    else if (line.includes(M.cost)) {
      const v = JSON.parse(line.toString("utf8")).totalCostUSD;
      if (typeof v === "number") rec.costUSD = v;
    } else if (line.includes(M.compact)) {
      const o = JSON.parse(line.toString("utf8")) as Json;
      if (o.subtype === "compact_boundary") {
        rec.compactions++;
        const t = Date.parse(o.timestamp);
        if (Number.isFinite(t)) pushCurve(rec, [t, 0]);
      }
    }
  } catch {
    // Битая или обрезанная строка: пропускаем, формат меняется от версии к версии.
  }
}

async function countSubagents(rec: SessionRecord): Promise<number> {
  try {
    const dir = path.join(path.dirname(rec.file), rec.id, "subagents");
    return (await fsp.readdir(dir)).filter((f) => f.startsWith("agent-") && f.endsWith(".jsonl")).length;
  } catch {
    return 0;
  }
}

export function claudeHistory(root: string): HistorySource {
  return {
    root, depth: 1, index: handleLine, countSubagents,
    id: (name) => /^[^\\/]+[\\/][^\\/]+\.jsonl$/.test(name) ? path.basename(name, ".jsonl") : null,
    live: (_, find) => readLive(find),
  };
}
