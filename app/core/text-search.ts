// Поиск по тексту разговоров: реплики владельца и ответы агента во всех журналах истории. Индекса нет: журналы читаются
// потоком от свежих к старым, лишние строки отсеиваются по байтам, как в core/history.ts. Вызов отвечает тем, что успел за
// отведённое время, и местом, откуда продолжать: панель показывает найденное по ходу, а ушла — просто не спросит дальше.
import path from "node:path";
import { eachLine, type SessionRecord } from "./history.ts";
import { sourceFor } from "./history-sources.ts";
import { redact } from "./redact.ts";
import { promptFull } from "./transcript.ts";

/** Место в разговоре: по времени панель открывает ленту на нём. */
export interface TextPlace {
  t: number;
  who: "owner" | "agent";
  /** Отрывок вокруг найденного, секреты скрыты. */
  cut: string;
}
export interface TextFound {
  id: string;
  /** Свежие первыми, не больше PLACES. */
  places: TextPlace[];
  /** Сколько ещё реплик подошло. */
  more: number;
}
export interface TextPage {
  found: TextFound[];
  /** Откуда продолжать; null — прочитано всё. */
  next: string | null;
  /** Сколько сессий осталось. */
  left: number;
}

const PLACES = 3;
/** Журналов рядом: разбор всё равно в одном потоке, соседи только сокращают ожидание диска. */
const BESIDE = 4;
const BEFORE = 70, AFTER = 170;

const M = {
  assistant: Buffer.from('"type":"assistant"'),
  user: Buffer.from('"type":"user"'),
  toolUseId: Buffer.from('"tool_use_id"'),
  isMeta: Buffer.from('"isMeta":true'),
  sidechain: Buffer.from('"isSidechain":true'),
};

/**
 * Реплика ли это — по началу строки: ответ инструмента называет свой вызов сразу, служебные записи начинаются с типа. Это
 * девять десятых истории, целиком такие строки не просматриваются.
 * ponytail: замер 2026-12-25 на 16 ГБ и 1126 сессиях — первое найденное за 1–1,5 с, вся история за 11–14 с, упор в
 * процессор. Станет мало — разбор в worker_threads; маскировка останется здесь: значения хранилища знает только этот поток.
 */
const HEAD = 1500;
const SERVICE = Buffer.from('{"type":"');
const talk = (line: Buffer) => {
  const head = line.length > HEAD ? line.subarray(0, HEAD) : line;
  return !head.includes(M.toolUseId) && (head.indexOf(SERVICE) !== 0 || head.indexOf(M.assistant) === 1 || head.indexOf(M.user) === 1);
};

const wordsOf = (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean);

/** Отрывок: первое найденное слово запроса и текст вокруг, края — по границам слов. null — слова скрыла маскировка. */
export function excerpt(text: string, words: readonly string[]): string | null {
  const clean = redact(text).replace(/\s+/g, " ").trim();
  const low = clean.toLowerCase();
  const at = words.map((w) => low.indexOf(w));
  if (at.includes(-1)) return null;
  const hit = Math.min(...at);
  let from = Math.max(0, hit - BEFORE), to = Math.min(clean.length, hit + AFTER);
  if (from) from = Math.min(hit, clean.indexOf(" ", from) + 1 || hit);
  if (to < clean.length) {
    const space = clean.lastIndexOf(" ", to);
    if (space > hit) to = space;
  }
  return `${from ? "… " : ""}${clean.slice(from, to)}${to < clean.length ? " …" : ""}`;
}

async function searchOne(r: SessionRecord, words: readonly string[], stop: () => boolean): Promise<TextFound | null> {
  // В журнале текст лежит строкой JSON: кавычка и обратная косая черта в нём экранированы
  const raw = words.map((w) => JSON.stringify(w).slice(1, -1));
  const places: TextPlace[] = [];
  let hits = 0;
  const source = sourceFor(r.file);
  if (source?.safe && !(await source.safe(r.file))) return null;
  await eachLine(r.file, 0, (line) => {
    if (stop()) return false;
    if (source?.items) {
      const low = line.toString("utf8").toLowerCase();
      if (!raw.every((w) => low.includes(w))) return;
      for (const item of source.items(line, 0)) {
        if (item.k !== "prompt" && item.k !== "text") continue;
        if (r.copied && item.t <= r.copied.until) continue;
        const cut = excerpt(item.text, words);
        if (!cut) continue;
        hits++;
        places.push({ t: item.t, who: item.k === "text" ? "agent" : "owner", cut });
        if (places.length > PLACES) places.shift();
      }
      return;
    }
    if (!talk(line)) return;
    const agent = line.includes(M.assistant);
    if (!agent && (!line.includes(M.user) || line.includes(M.toolUseId) || line.includes(M.isMeta))) return;
    const json = line.toString("utf8");
    const low = json.toLowerCase();
    if (!raw.every((w) => low.includes(w)) || line.includes(M.sidechain)) return;
    let o: Record<string, any>;
    try {
      o = JSON.parse(json);
    } catch {
      return; // битая строка: формат меняется от версии к версии
    }
    if (o.type !== (agent ? "assistant" : "user")) return;
    const t = Date.parse(o.timestamp);
    // Начало копии — это разговор исходной сессии: там оно и найдётся
    if (!Number.isFinite(t) || t <= (r.copied?.until ?? 0)) return;
    const content = o.message?.content;
    // Ответ агента лежит строкой на блок, как и в ленте: каждый блок — своё место
    const text = agent ? (Array.isArray(content) ? content.flatMap((c) => (c?.type === "text" ? [String(c.text ?? "")] : [])).join("\n") : "") : promptFull(content);
    const cut = excerpt(text, words);
    if (cut === null) return;
    hits++;
    places.push({ t, who: agent ? "agent" : "owner", cut });
    if (places.length > PLACES) places.shift();
  });
  return hits ? { id: r.id, places: places.reverse(), more: hits - places.length } : null;
}

const byFresh = (a: SessionRecord, b: SessionRecord) => (b.lastAt ?? 0) - (a.lastAt ?? 0) || (a.id < b.id ? -1 : 1);

/**
 * Очередной кусок поиска: все слова запроса в одной реплике. after — место из прошлого ответа, ms — сколько искать, gone —
 * спрашивающий ушёл. Сессия, получившая реплику посреди поиска, уходит наверх списка и второй раз не читается.
 */
export async function searchText(records: ReadonlyMap<string, SessionRecord>, q: string, after: string | null, ms = 700, gone: () => boolean = () => false, limit = Infinity): Promise<TextPage> {
  const words = wordsOf(q);
  if (!words.length) return { found: [], next: null, left: 0 };
  let list = [...records.values()].sort(byFresh);
  if (after) {
    const [t, id = ""] = after.split("_");
    list = list.filter((r) => (r.lastAt ?? 0) < Number(t) || ((r.lastAt ?? 0) === Number(t) && r.id > id));
  }
  const found: (TextFound | null)[] = [];
  const until = performance.now() + ms;
  let i = 0, hits = 0;
  await Promise.all(
    Array.from({ length: BESIDE }, async () => {
      // Хотя бы один журнал за вызов: иначе поиск стоял бы на месте
      while (i < list.length && hits < limit && !gone() && (!i || performance.now() < until)) {
        const n = i++;
        try {
          found[n] = await searchOne(list[n]!, words, gone);
          if (found[n]) hits++;
        } catch (e) {
          // Журнал удалили или он занят: остальные это не отменяет
          console.warn(`[find] ${path.basename(list[n]!.file)}: ${(e as Error).message}`);
        }
      }
    }),
  );
  const last = list[i - 1];
  return { found: found.filter((x): x is TextFound => !!x), next: last && i < list.length ? `${last.lastAt ?? 0}_${last.id}` : null, left: list.length - i };
}
