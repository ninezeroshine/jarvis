// Инкрементальный индекс истории Claude Code: ~/.claude/projects/<ключ>/<sessionId>.jsonl.
// Читает потоком по байтам, до JSON.parse отсеивает строки поиском подстроки, дочитывает выросшие файлы
// с запомненного смещения. Субагентов только считает: их транскрипты (85% объёма) не разбирает.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { paths } from "./paths.ts";

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };
/** Точка кривой контекста: время и размер запроса в токенах (input + cache read + cache write). */
export type CurvePoint = [number, number];

export interface SessionRecord {
  id: string;
  file: string;
  projectKey: string; // имя папки в ~/.claude/projects
  size: number;
  mtimeMs: number;
  offset: number; // разобрано до этого байта (конец последней полной строки)
  lastMsgId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  version: string | null;
  entrypoint: string | null;
  customTitle: string | null;
  agentName: string | null;
  aiTitle: string | null;
  summary: string | null;
  firstPrompt: string | null;
  lastPrompt: string | null;
  /** Последний текстовый ответ агента — почти всегда итог сессии. Бесплатно, без модели. */
  lastReply: string | null;
  startedAt: number | null;
  lastAt: number | null;
  prompts: number;
  replies: number;
  tokens: Tokens;
  model: string | null;
  models: Record<string, number>;
  context: number;
  contextPeak: number;
  curve: CurvePoint[];
  compactions: number;
  tools: Record<string, number>;
  days: Record<string, number>;
  /** Ответы по часам «YYYY-MM-DDTHH» за последние HOURS_KEEP_DAYS дней — для ритма дня. */
  hours: Record<string, number>;
  costUSD: number | null;
  subagents: number;
}

const INDEX_VERSION = 7;
/** Не чаще раза в 5 минут: индекс — кэш транскриптов, потерянное при падении дочитается заново. */
const SAVE_DELAY_MS = 5 * 60e3;
const CURVE_MAX = 360;
const HOURS_KEEP_DAYS = 3;
const CHUNK = 1 << 20;
const NL = 10;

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

function emptyRecord(id: string, file: string, projectKey: string): SessionRecord {
  return {
    id, file, projectKey, size: 0, mtimeMs: 0, offset: 0, lastMsgId: null,
    cwd: null, gitBranch: null, version: null, entrypoint: null,
    customTitle: null, agentName: null, aiTitle: null, summary: null, firstPrompt: null, lastPrompt: null, lastReply: null,
    startedAt: null, lastAt: null, prompts: 0, replies: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    model: null, models: {}, context: 0, contextPeak: 0, curve: [], compactions: 0,
    tools: {}, days: {}, hours: {}, costUSD: null, subagents: 0,
  };
}

export function hourKey(t: number): string {
  return `${dayKey(t)}T${String(new Date(t).getHours()).padStart(2, "0")}`;
}

function pruneHours(rec: SessionRecord) {
  const keep = dayKey(Date.now() - HOURS_KEEP_DAYS * 86400e3);
  for (const k of Object.keys(rec.hours)) if (k < keep) delete rec.hours[k];
}

export function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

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

function pushCurve(rec: SessionRecord, p: CurvePoint) {
  rec.curve.push(p);
  if (rec.curve.length > CURVE_MAX) {
    // Прореживание пар с сохранением пика: кривая не теряет максимумы перед сжатием.
    const out: CurvePoint[] = [];
    for (let i = 0; i < rec.curve.length; i += 2) {
      const a = rec.curve[i]!, b = rec.curve[i + 1];
      out.push(b ? [b[0], Math.max(a[1], b[1])] : a);
    }
    rec.curve = out;
  }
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

function onAssistant(rec: SessionRecord, o: Json) {
  const m = o.message as Json | undefined;
  if (!m) return;
  const t = Date.parse(o.timestamp);
  touch(rec, t);
  envelope(rec, o);
  if (Array.isArray(m.content)) {
    for (const c of m.content) {
      if (c?.type === "tool_use" && typeof c.name === "string") rec.tools[c.name] = (rec.tools[c.name] ?? 0) + 1;
      else if (c?.type === "text" && typeof c.text === "string" && c.text.trim().length > 20) rec.lastReply = c.text.trim().slice(0, 1200);
    }
  }
  // Каждый блок ответа пишется отдельной строкой с тем же message.id и тем же usage.
  const id = (m.id as string | undefined) ?? (o.requestId as string | undefined) ?? null;
  if (id !== null && id === rec.lastMsgId) return;
  rec.lastMsgId = id;
  if (o.isApiErrorMessage || m.model === "<synthetic>") return;
  if (typeof m.model === "string") {
    rec.model = m.model;
    rec.models[m.model] = (rec.models[m.model] ?? 0) + 1;
  }
  const u = m.usage as Json | undefined;
  if (u) {
    const input = u.input_tokens ?? 0, cacheRead = u.cache_read_input_tokens ?? 0, cacheWrite = u.cache_creation_input_tokens ?? 0;
    rec.tokens.input += input;
    rec.tokens.output += u.output_tokens ?? 0;
    rec.tokens.cacheRead += cacheRead;
    rec.tokens.cacheWrite += cacheWrite;
    const ctx = contextOf(u);
    if (ctx > 0) {
      rec.context = ctx;
      if (ctx > rec.contextPeak) rec.contextPeak = ctx;
      if (Number.isFinite(t)) pushCurve(rec, [t, ctx]);
    }
  }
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
  if (!rec.firstPrompt) rec.firstPrompt = text;
  rec.lastPrompt = text;
}

function handleLine(rec: SessionRecord, line: Buffer) {
  if (line.includes(M.sidechain)) return;
  try {
    if (line.includes(M.assistant)) {
      const o = JSON.parse(line.toString("utf8")) as Json;
      if (o.type === "assistant") onAssistant(rec, o);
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

/** Разбирает файл с байта start до конца; неполную последнюю строку оставляет на следующий раз. */
async function parseFrom(rec: SessionRecord, start: number): Promise<void> {
  const fh = await fsp.open(rec.file, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = start;
    let parts: Buffer[] = [];
    let partsLen = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      let ls = 0;
      for (;;) {
        const nl = chunk.indexOf(NL, ls);
        if (nl === -1) break;
        if (partsLen > 0) {
          parts.push(chunk.subarray(ls, nl));
          handleLine(rec, Buffer.concat(parts));
          parts = [];
          partsLen = 0;
        } else if (nl > ls) handleLine(rec, chunk.subarray(ls, nl));
        ls = nl + 1;
      }
      if (ls < chunk.length) {
        const rest = Buffer.from(chunk.subarray(ls)); // буфер переиспользуется — копия обязательна
        parts.push(rest);
        partsLen += rest.length;
      }
    }
    rec.offset = pos - partsLen;
    pruneHours(rec);
  } finally {
    await fh.close();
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

async function byteAt(file: string, pos: number): Promise<number> {
  const fh = await fsp.open(file, "r");
  try {
    const b = Buffer.alloc(1);
    const { bytesRead } = await fh.read(b, 0, 1, pos);
    return bytesRead ? b[0]! : -1;
  } finally {
    await fh.close();
  }
}

export interface ScanResult {
  changed: SessionRecord[];
  removed: string[];
  ms: number;
}

export class HistoryIndex {
  records = new Map<string, SessionRecord>(); // ключ — id сессии
  private dirty = false;
  private chain: Promise<unknown> = Promise.resolve();
  private saveTimer: NodeJS.Timeout | null = null;

  private cacheFile: string;
  private root: string;

  /** cacheFile, root — подмена в проверках; ядро пишет кэш в %LOCALAPPDATA%\Jarvis и читает ~/.claude/projects. */
  constructor(cacheFile = path.join(paths.data, `index-v${INDEX_VERSION}.json`), root = paths.projects) {
    this.cacheFile = cacheFile;
    this.root = root;
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await fsp.readFile(this.cacheFile, "utf8")) as { records: SessionRecord[] };
      for (const r of raw.records) this.records.set(r.id, r);
    } catch {
      // Кэша нет или он старой версии — соберём заново.
    }
  }

  /**
   * Отложенная запись: все изменения за delayMs уходят на диск одной записью. Индекс — кэш в несколько мегабайт, который
   * пишется целиком, а живые сессии дописывают транскрипты каждые секунды; раньше это давало запись раз в 15 с и до
   * гигабайта в час на SSD (замер 2026-12-06). Потеря при падении ядра — только время: изменившиеся файлы дочитаются
   * при следующем проходе. Штатная остановка зовёт save() сразу.
   */
  saveLater(delayMs = SAVE_DELAY_MS): void {
    if (this.saveTimer || !this.dirty) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save().catch((e) => console.error("[index] save:", (e as Error).message));
    }, delayMs);
    this.saveTimer.unref();
  }

  /** Записать сейчас, если есть изменения; отложенная запись при этом снимается. */
  async save(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.dirty) return;
    this.dirty = false;
    try {
      await fsp.mkdir(path.dirname(this.cacheFile), { recursive: true });
      const tmp = this.cacheFile + ".tmp";
      await fsp.writeFile(tmp, JSON.stringify({ version: INDEX_VERSION, records: [...this.records.values()] }));
      await fsp.rename(tmp, this.cacheFile);
    } catch (e) {
      this.dirty = true; // не записалось — изменения остаются за следующей записью
      throw e;
    }
  }

  /** Последовательный доступ: сканирование и точечные обновления не пересекаются. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Обновить одну сессию по файлу. Возвращает запись, если она изменилась. */
  updateFile(file: string): Promise<SessionRecord | null> {
    return this.serial(() => this.refresh(file));
  }

  /**
   * Одна сессия бывает в двух папках: её продолжили из другой папки, и Claude Code завёл там файл с тем же id. Запись
   * ведёт более свежий файл — иначе два файла на каждом проходе вытесняли бы друг друга.
   */
  private async refresh(file: string, st?: fs.Stats): Promise<SessionRecord | null> {
    const id = path.basename(file, ".jsonl");
    const known = this.records.get(id);
    const prev = known?.file === file ? known : undefined;
    let stat = st;
    if (!stat) {
      try {
        stat = await fsp.stat(file);
      } catch {
        if (prev && this.records.delete(id)) this.dirty = true;
        return null;
      }
    }
    if (known && !prev && known.mtimeMs >= stat.mtimeMs && fs.existsSync(known.file)) return null;
    if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) return null;
    let rec: SessionRecord;
    if (prev && stat.size > prev.size && prev.offset > 0 && (await byteAt(file, prev.offset - 1)) === NL) {
      rec = prev; // дописали в конец — дочитываем
      await parseFrom(rec, rec.offset);
    } else {
      rec = emptyRecord(id, file, path.basename(path.dirname(file)));
      await parseFrom(rec, 0);
    }
    rec.size = stat.size;
    rec.mtimeMs = stat.mtimeMs;
    rec.subagents = await countSubagents(rec);
    this.records.set(id, rec);
    this.dirty = true;
    return rec;
  }

  /** Полный проход: stat всех основных транскриптов, разбор новых и изменившихся. */
  scan(onProgress?: (done: number, total: number) => void): Promise<ScanResult> {
    return this.serial(async () => {
      const t0 = performance.now();
      let files: { file: string; st: fs.Stats }[] = [];
      let dirs: fs.Dirent[] = [];
      try {
        dirs = await fsp.readdir(this.root, { withFileTypes: true });
      } catch (e) {
        // Папки нет, пока Claude Code не открывали: история пуста. Любой другой сбой — не повод забыть её
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const dir = path.join(this.root, d.name);
        let entries: fs.Dirent[];
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const f of entries) {
          if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
          const file = path.join(dir, f.name);
          try {
            files.push({ file, st: await fsp.stat(file) });
          } catch {
            // файл исчез между readdir и stat
          }
        }
      }
      // Свежие файлы первыми: панель быстрее показывает то, что важно сейчас, а из двух файлов сессии остаётся свежий
      files.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
      const seen = new Set<string>();
      files = files.filter((f) => {
        const id = path.basename(f.file, ".jsonl");
        return !seen.has(id) && !!seen.add(id);
      });
      const removed = [...this.records.keys()].filter((id) => !seen.has(id));
      for (const id of removed) this.records.delete(id);
      if (removed.length) this.dirty = true;

      const changed: SessionRecord[] = [];
      let done = 0;
      for (const { file, st } of files) {
        try {
          const r = await this.refresh(file, st);
          if (r) changed.push(r);
        } catch (e) {
          // Занятый файл дочитает следующий проход; прерванный проход потерял бы события об остальных
          console.warn(`[index] ${path.basename(file)}: ${(e as Error).message}`);
        }
        done++;
        if (onProgress && done % 25 === 0) onProgress(done, files.length);
      }
      onProgress?.(files.length, files.length);
      return { changed, removed, ms: Math.round(performance.now() - t0) };
    });
  }
}

/** Заголовок сессии: имя, данное человеком, затем имя из десктопа, затем сгенерированное, затем первый промпт. */
export function sessionTitle(r: SessionRecord): { title: string; source: "custom" | "agent" | "ai" | "summary" | "prompt" | "none" } {
  if (r.customTitle) return { title: r.customTitle, source: "custom" };
  if (r.agentName) return { title: r.agentName, source: "agent" };
  if (r.aiTitle) return { title: r.aiTitle, source: "ai" };
  if (r.summary) return { title: r.summary, source: "summary" };
  if (r.firstPrompt) return { title: r.firstPrompt.slice(0, 120), source: "prompt" };
  return { title: "Без названия", source: "none" };
}
