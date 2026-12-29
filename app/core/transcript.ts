// Постраничное чтение одной сессии. При первом открытии файл проходится один раз, и запоминаются
// байтовые смещения строк, которые стоит показывать. Страница — позиционное чтение только своих строк.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { byteAt, contextOf, eachLine, promptText } from "./history.ts";
import { sourceFor, type HistorySource } from "./history-sources.ts";
import { redact } from "./redact.ts";
import { resultPatch, stepDiff, stepFile, type StepDiff } from "./step-diff.ts";

type Kind = "external" | "prompt" | "assistant" | "result" | "compact";
interface LineRef {
  off: number;
  len: number;
  t: number; // у результатов инструментов — время предыдущей строки
  kind: Kind;
}
interface FileRefs {
  size: number;
  mtimeMs: number;
  refs: LineRef[];
  /** Байт, до которого файл размечен: дальше — недописанная строка или прирост. */
  end: number;
}

export type Item =
  | { k: "prompt"; i: number; t: number; text: string }
  | { k: "text"; i: number; t: number; text: string; model?: string; ctx?: number; uuid?: string }
  | { k: "thinking"; i: number; t: number; text: string }
  | { k: "tool"; i: number; t: number; id: string; name: string; target: string; file?: string; line?: number }
  | { k: "result"; i: number; id: string; err: boolean; preview: string; bytes: number; diff?: StepDiff }
  | { k: "compact"; i: number; t: number; pre: number | null };

const M = {
  assistant: Buffer.from('"type":"assistant"'),
  user: Buffer.from('"type":"user"'),
  toolUseId: Buffer.from('"tool_use_id"'),
  isMeta: Buffer.from('"isMeta":true'),
  sidechain: Buffer.from('"isSidechain":true'),
  compact: Buffer.from('"subtype":"compact_boundary"'),
  ts: Buffer.from('"timestamp":"'),
};
const CHUNK = 1 << 20;
const RESULT_READ_MAX = 2 * 1024 * 1024;

const cache = new Map<string, FileRefs>();
const CACHE_MAX = 8;

/** Время из строки без полного разбора: первое вхождение "timestamp" после конца message. */
function quickTime(line: Buffer): number {
  const i = line.lastIndexOf(M.ts);
  if (i === -1) return NaN;
  return Date.parse(line.subarray(i + M.ts.length, i + M.ts.length + 30).toString("latin1").split('"')[0]!);
}

/** Разметка файла; was — прежняя: журнал дописали в конец, и читается только прирост, а не сотни мегабайт с начала. */
async function buildRefs(file: string, size: number, mtimeMs: number, source: HistorySource | undefined, was?: FileRefs): Promise<FileRefs> {
  const refs: LineRef[] = was ? [...was.refs] : [];
  let lastT = refs.at(-1)?.t ?? NaN;
  const end = await eachLine(file, was?.end ?? 0, (line, off) => {
    if (source?.items) {
      const item = source.items(line, refs.length)[0];
      if (!item) return;
      if ("t" in item) lastT = item.t;
      refs.push({ off, len: line.length, t: lastT, kind: "external" });
      return;
    }
    if (line.includes(M.sidechain)) return;
    let kind: Kind | null = null;
    if (line.includes(M.assistant)) kind = "assistant";
    else if (line.includes(M.user)) {
      if (line.includes(M.isMeta)) return;
      kind = line.includes(M.toolUseId) ? "result" : "prompt";
    } else if (line.length < 65536 && line.includes(M.compact)) kind = "compact";
    if (!kind) return;
    let t = kind === "result" ? lastT : quickTime(line);
    if (!Number.isFinite(t)) t = lastT;
    else lastT = t;
    refs.push({ off, len: line.length, t, kind });
  });
  return { size, mtimeMs, refs, end };
}

async function getRefs(file: string, source?: HistorySource): Promise<FileRefs> {
  const st = await fsp.stat(file);
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit;
  const grown = hit && st.size > hit.size && hit.end > 0 && (await byteAt(file, hit.end - 1)) === 10;
  const fresh = await buildRefs(file, st.size, st.mtimeMs, source, grown ? hit : undefined);
  cache.delete(file);
  cache.set(file, fresh);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return fresh;
}

function toolTarget(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  const pick = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const file = pick("file_path") || pick("notebook_path") || pick("path");
  if (file) return file.split(/[\\/]/).slice(-2).join("/");
  const s = pick("command") || pick("pattern") || pick("url") || pick("query") || pick("skill") || pick("description") || pick("prompt") || pick("subagent_type");
  return s.replace(/\s+/g, " ").slice(0, 140);
}

function resultPreview(content: unknown): string {
  if (typeof content === "string") return content.slice(0, 600);
  if (Array.isArray(content)) {
    let s = "";
    for (const c of content) {
      if (c?.type === "text") s += c.text ?? "";
      else if (c?.type === "image") s += "[изображение] ";
      if (s.length > 600) break;
    }
    return s.slice(0, 600);
  }
  return "";
}

type Json = Record<string, any>;

function toItems(ref: LineRef, i: number, line: Buffer | null): Item[] {
  if (ref.kind === "result" && !line) {
    return [{ k: "result", i, id: "", err: false, preview: `Большой вывод инструмента, ${(ref.len / 1048576).toFixed(1)} МБ`, bytes: ref.len }];
  }
  let o: Json;
  try {
    o = JSON.parse(line!.toString("utf8"));
  } catch {
    return [];
  }
  const t = ref.t;
  if (ref.kind === "prompt") {
    // Строка найдена по байтам «"type":"user"»: служебные записи с вложенным сообщением (копия запроса к API) — не реплики.
    if (o.type !== "user") return [];
    const content = o.message?.content;
    const text = promptFull(content);
    // Вложения реплики (вставленная картинка, PDF) в ленте истории — пометкой: байты из транскрипта панель не показывает.
    const marks = Array.isArray(content) ? content.map((c) => (c?.type === "image" ? "[изображение]" : c?.type === "document" ? "[документ]" : "")).filter(Boolean).slice(0, 20).join(" ") : "";
    if (!text && !marks) return [];
    return [{ k: "prompt", i, t, text: [text, marks].filter(Boolean).join("\n") }];
  }
  if (ref.kind === "compact") return [{ k: "compact", i, t, pre: o.compactMetadata?.preTokens ?? null }];
  if (ref.kind === "result") {
    const found = (Array.isArray(o.message?.content) ? o.message.content : []).filter((c: Json) => c?.type === "tool_result");
    // toolUseResult один на запись: чей он при нескольких ответах, не сказано
    const patch = found.length === 1 && !found[0].is_error ? resultPatch(o.toolUseResult) : null;
    const diff = patch ? stepDiff(patch) : null;
    return found.map((c: Json): Item => ({ k: "result", i, id: c.tool_use_id ?? "", err: !!c.is_error, preview: resultPreview(c.content), bytes: ref.len, ...(diff ? { diff } : {}) }));
  }
  const m = o.message as Json | undefined;
  if (!m || !Array.isArray(m.content)) return [];
  const ctx = m.usage ? contextOf(m.usage as Json) : undefined;
  const out: Item[] = [];
  for (const c of m.content) {
    if (c?.type === "text" && c.text?.trim()) out.push({ k: "text", i, t, text: c.text, model: m.model, ctx, ...(typeof o.uuid === "string" ? { uuid: o.uuid } : {}) });
    else if (c?.type === "thinking") {
      // Сессии без сводки мыслей пишут пустой блок: показывать нечего
      const text = String(c.thinking ?? "").trim();
      if (text) out.push({ k: "thinking", i, t, text: redact(text).slice(0, 20000) });
    }
    else if (c?.type === "tool_use") out.push({ k: "tool", i, t, id: c.id ?? "", name: c.name ?? "?", target: toolTarget(c.input), ...stepFile(c.name ?? "", c.input) });
  }
  return out;
}

/** Полный текст промпта без служебных блоков, но с переносами строк. Пустая строка — не промпт (promptText в core/history.ts). */
export function promptFull(content: unknown): string {
  if (!promptText(content)) return "";
  return cleanFull(typeof content === "string" ? content : (content as Json[]).flatMap((c) => (c?.type === "text" ? [String(c.text ?? "")] : [])).join("\n"));
}

function cleanFull(s: string): string {
  const cmd = s.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) return `${cmd[1]!.trim()} ${s.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? ""}`.trim();
  return s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim().slice(0, 20000);
}

export interface Page {
  total: number;
  from: number;
  to: number;
  items: Item[];
}

/** Страница строк [from, to). around — время: страница с центром у ближайшей строки. */
export async function readPage(file: string, opts: { before?: number; around?: number; limit?: number }, source = sourceFor(file)): Promise<Page> {
  if (source?.safe && !(await source.safe(file))) throw new Error("Файл сессии недоступен");
  const limit = Math.min(Math.max(opts.limit ?? 120, 10), 400);
  if (file.endsWith(".zst") && source?.items) {
    // Без произвольного доступа: держим только одну страницу, даже если нужен конец большого файла.
    const decode = source.items;
    const ring: Item[] = [];
    let total = 0, last = 0, end = opts.around === undefined ? opts.before ?? Infinity : Infinity;
    await eachLine(file, 0, (line) => {
      for (const item of decode(line, total)) {
        if ("t" in item) last = item.t;
        if (opts.around !== undefined && last >= opts.around && end === Infinity) end = total + Math.floor(limit / 2);
        if (total < end) ring[total % limit] = item;
        total++;
      }
    });
    const to = Math.max(0, Math.min(total, end)), from = Math.max(0, to - limit);
    return { total, from, to, items: Array.from({ length: to - from }, (_, i) => ring[(from + i) % limit]!) };
  }
  const { refs } = await getRefs(file, source);
  let to = refs.length;
  if (opts.around !== undefined) {
    let lo = 0, hi = refs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((refs[mid]!.t || 0) < opts.around) lo = mid + 1;
      else hi = mid;
    }
    to = Math.min(refs.length, lo + Math.floor(limit / 2));
  } else if (opts.before !== undefined) to = Math.max(0, Math.min(refs.length, opts.before));
  const from = Math.max(0, to - limit);
  const fh = await fsp.open(file, "r");
  const items: Item[] = [];
  try {
    for (let i = from; i < to; i++) {
      const ref = refs[i]!;
      let line: Buffer | null = null;
      if (ref.kind !== "result" || ref.len <= RESULT_READ_MAX) {
        line = Buffer.allocUnsafe(ref.len);
        if ((await fh.read(line, 0, ref.len, ref.off)).bytesRead !== ref.len) continue;
      }
      items.push(...(source?.items && line ? source.items(line, i) : toItems(ref, i, line)));
    }
  } finally {
    await fh.close();
  }
  return { total: refs.length, from, to, items };
}

// ---------- полные данные одного шага ----------

/**
 * Пределы полного шага. Вывод длиннее head + tail знаков отдаётся началом и концом, середина вырезана. Строка
 * транскрипта длиннее line не разбирается; сохранённый Claude Code вывод длиннее saved читается началом и концом.
 */
export const STEP = { head: 200_000, tail: 50_000, line: 32 * 1024 * 1024, saved: 16 * 1024 * 1024, savedHead: 1024 * 1024, savedTail: 256 * 1024 };

/** Полный шаг по запросу панели. state: ok — найден; running — ответа инструмента ещё нет; gone — данных нет, why — почему. */
export interface StepView {
  state: "ok" | "running" | "gone";
  why?: string;
  name?: string;
  /** Целиком, как их прислал агент. */
  command?: string;
  path?: string;
  url?: string;
  /** Вывод целиком или его начало; outputTail — конец, когда середина вырезана. */
  output?: string;
  outputTail?: string;
  /** Знаков в выводе всего; -1 — сохранённый вывод больше STEP.saved, знаков не считали. */
  total?: number;
  /** Байт в сохранённом выводе, когда он читался не целиком. */
  bytes?: number;
  err?: boolean;
  images?: number;
  /** saved — вывод из файла, куда Claude Code сохранил его целиком (в транскрипте у агента — превью). */
  source?: "transcript" | "saved";
  /** Правка файла целиком (до STEP.head знаков). */
  diff?: StepDiff;
  /** Шаг из разговора субагента. */
  sub?: boolean;
}

/** Имя файла сохранённого вывода: только буквы, цифры, дефис и подчёркивание и одно расширение. */
const SAVED_NAME = /^[A-Za-z0-9_-]{1,64}\.(txt|json)$/;

/**
 * Файл сохранённого вывода. Имя берётся только из структурного поля toolUseResult.persistedOutputPath (текст вывода мог
 * напечатать тег сам — например, cat старого транскрипта), папка вычисляется здесь: <папка транскрипта>/<сессия>/tool-results,
 * и по настоящим путям файл должен лежать в ней. Иначе null.
 */
export function savedOutputFile(transcript: string, sessionId: string, persisted: unknown): string | null {
  if (typeof persisted !== "string" || !/^[\w-]{1,100}$/.test(sessionId)) return null;
  const name = persisted.split(/[\\/]/).pop() ?? "";
  if (!SAVED_NAME.test(name)) return null;
  const dir = path.join(path.dirname(transcript), sessionId, "tool-results");
  const file = path.join(dir, name);
  try {
    const real = fs.realpathSync(file);
    const root = fs.realpathSync(dir);
    if (path.dirname(real).toLowerCase() !== root.toLowerCase() || !fs.statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

/** Текст ответа инструмента: блоки текста подряд, картинка — словом; картинки считаются. */
function resultText(content: unknown): { text: string; images: number } {
  if (typeof content === "string") return { text: content, images: 0 };
  let text = "";
  let images = 0;
  if (Array.isArray(content))
    for (const c of content) {
      if (c?.type === "text") text += c.text ?? "";
      else if (c?.type === "image") {
        images++;
        text += "[изображение]";
      }
    }
  return { text, images };
}

/** Маскировка по всему тексту, потом обрезка по знакам: значение на границе обрезки маскировка уже не узнала бы. */
export function cutOutput(text: string, mask: (s: string) => string): Pick<StepView, "output" | "outputTail" | "total"> {
  const t = mask(text);
  if (t.length <= STEP.head + STEP.tail) return { output: t, total: t.length };
  return { output: t.slice(0, STEP.head), outputTail: t.slice(-STEP.tail), total: t.length };
}

interface Found {
  use?: Json;
  result?: Json;
  /** toolUseResult строки ответа, когда в ней ровно один tool_result. */
  meta?: Json;
  /** Строка с этим id длиннее STEP.line: не разбиралась. */
  big?: number;
}

/** Строки файла, где встречается id вызова: вызов и ответ. Поток кусками, строка длиннее STEP.line пропускается. */
async function scanFor(file: string, id: string): Promise<Found> {
  const needle = Buffer.from(`"${id}"`);
  const found: Found = {};
  const take = (line: Buffer) => {
    if (!line.includes(needle)) return;
    let o: Json;
    try {
      o = JSON.parse(line.toString("utf8"));
    } catch {
      return;
    }
    const content = o.message?.content;
    if (!Array.isArray(content)) return;
    // Вызов — запись assistant. Служебные копии запроса к API (type "api-request-blob") несут тот же id с другим текстом
    // входа и идут после ответа: они не в счёт
    if (o.type === "assistant" && !found.use) found.use = content.find((c: Json) => c?.type === "tool_use" && c.id === id);
    if (o.type === "user" && !found.result) {
      found.result = content.find((c: Json) => c?.type === "tool_result" && c.tool_use_id === id);
      if (found.result && content.filter((c: Json) => c?.type === "tool_result").length === 1) found.meta = o.toolUseResult;
    }
  };
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = 0;
    let carry: Buffer[] = [];
    let carryLen = 0;
    let skipping = false;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      if (bytesRead === 0) break;
      const chunk = buf.subarray(0, bytesRead);
      let ls = 0;
      for (;;) {
        const nl = chunk.indexOf(10, ls);
        if (nl === -1) break;
        if (skipping) skipping = false;
        else if (carry.length) {
          carry.push(chunk.subarray(ls, nl));
          take(Buffer.concat(carry));
        } else take(chunk.subarray(ls, nl));
        carry = [];
        carryLen = 0;
        ls = nl + 1;
        if (found.result && found.use) return found;
      }
      if (ls < chunk.length && !skipping) {
        carry.push(Buffer.from(chunk.subarray(ls)));
        carryLen += chunk.length - ls;
        if (carryLen > STEP.line) {
          // id стоит в начале строки ответа: если он в уже прочитанной части — запомним, что ответ был, но слишком большой
          if (carry.some((b) => b.includes(needle))) found.big = carryLen;
          carry = [];
          carryLen = 0;
          skipping = true;
        }
      }
      pos += bytesRead;
    }
    if (carry.length) take(Buffer.concat(carry));
  } finally {
    await fh.close();
  }
  return found;
}

async function readSaved(file: string, mask: (s: string) => string): Promise<Pick<StepView, "output" | "outputTail" | "total" | "bytes">> {
  const size = (await fsp.stat(file)).size;
  if (size <= STEP.saved) return cutOutput(await fsp.readFile(file, "utf8"), mask);
  const fh = await fsp.open(file, "r");
  try {
    const head = Buffer.allocUnsafe(STEP.savedHead);
    const tail = Buffer.allocUnsafe(STEP.savedTail);
    await fh.read(head, 0, head.length, 0);
    await fh.read(tail, 0, tail.length, size - tail.length);
    return { output: mask(head.toString("utf8")).slice(0, STEP.head), outputTail: mask(tail.toString("utf8")).slice(-STEP.tail), total: -1, bytes: size };
  } finally {
    await fh.close();
  }
}

/** id вызова в адресе: так пишет Claude Code (toolu_…) и ядро (uuid). */
export const STEP_ID = /^[\w-]{1,100}$/;

/**
 * Ответ маршрута шага запуска: нет сессии, нет транскрипта, шаг ещё идёт или кончился без ответа — словами.
 * done — шаг в ленте запуска уже закончен (ok или err); undefined — шага в ленте нет (журнал держит последние события).
 */
export async function stepFor(sessionId: string | null, file: string | null, id: string, done: boolean | undefined, mask: (s: string) => string): Promise<StepView> {
  if (!STEP_ID.test(id)) return { state: "gone", why: "Неверный id шага." };
  if (!sessionId) return { state: "gone", why: "У запуска ещё нет сессии Claude Code." };
  if (!file) return { state: "gone", why: "Транскрипта сессии уже нет на диске." };
  try {
    const v = await readStep(file, sessionId, id, mask);
    // Ответа нет, а шаг в ленте закончен или его там нет — ответа уже не будет
    if (v.state === "running" && done !== false) return { ...v, state: "gone", why: "Ответа инструмента в транскрипте нет: ход оборвался раньше." };
    return v;
  } catch {
    // Текст ошибки чтения содержит путь транскрипта — наружу он не нужен
    return { state: "gone", why: "Транскрипт сессии не прочитался." };
  }
}

/**
 * Полный шаг из транскрипта сессии по id вызова: вход целиком и ответ инструмента. Ищет в основном транскрипте, затем
 * в разговорах субагентов этой сессии (<сессия>/subagents/agent-*.jsonl). Большой вывод Claude Code сохраняет файлом
 * в <сессия>/tool-results — тогда вывод читается оттуда. Всё текстовое проходит mask до обрезки.
 */
export async function readStep(file: string, sessionId: string, id: string, mask: (s: string) => string): Promise<StepView> {
  let f = await scanFor(file, id);
  let sub = false;
  if (!f.use && /^[\w-]{1,100}$/.test(sessionId)) {
    const dir = path.join(path.dirname(file), sessionId, "subagents");
    let names: string[] = [];
    try {
      names = (await fsp.readdir(dir)).filter((n) => n.startsWith("agent-") && n.endsWith(".jsonl"));
    } catch {
      // субагентов не было
    }
    for (const n of names) {
      const g = await scanFor(path.join(dir, n), id);
      if (g.use) {
        f = g;
        sub = true;
        break;
      }
    }
  }
  if (!f.use) return { state: "gone", why: "Шага нет в транскрипте сессии: разговор мог быть сжат или удалён." };
  const input: Json = f.use.input && typeof f.use.input === "object" ? f.use.input : {};
  const s = (k: string) => (typeof input[k] === "string" ? mask(input[k]) : undefined);
  const view: StepView = {
    state: "ok",
    name: String(f.use.name ?? "?"),
    command: s("command"),
    path: s("file_path") ?? s("notebook_path") ?? s("path"),
    url: s("url"),
    ...(sub ? { sub: true } : {}),
  };
  if (!f.result) {
    if (f.big) return { ...view, state: "gone", why: `Ответ инструмента в транскрипте больше ${Math.round(STEP.line / 1048576)} МБ: ядро его не читает.`, bytes: f.big };
    return { ...view, state: "running" };
  }
  const { text, images } = resultText(f.result.content);
  const saved = savedOutputFile(file, sessionId, f.meta?.persistedOutputPath);
  const patch = f.result.is_error ? null : resultPatch(f.meta);
  const diff = patch ? stepDiff(patch, STEP.head, mask) : null;
  return {
    ...view,
    ...(diff ? { diff } : {}),
    err: !!f.result.is_error,
    images,
    ...(saved ? { ...(await readSaved(saved, mask)), source: "saved" as const } : { ...cutOutput(text, mask), source: "transcript" as const }),
  };
}
