// Поиск по тексту разговоров (страница «Сессии») и подсказки поля ввода: «@» — файлы проекта, «/» — скиллы и команды.
// Что подставить и что подходит, решают функции без DOM.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { Command, FileMatch, FilePage } from "../../../core/suggest.ts";
import type { TextFound, TextPage } from "../../../core/text-search.ts";

export type { TextFound };

async function ask<T>(url: string, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, { headers: { "x-jarvis": "1" }, signal });
  const j = (await r.json()) as T & { error?: string };
  if (!r.ok) throw Object.assign(new Error(j.error ?? `ошибка ${r.status}`), { code: r.status });
  return j;
}

// ---------- Поиск по тексту ----------

export interface TextSearch {
  q: string;
  /** busy — идёт; pause — найдено на экран, дальше по кнопке; done — прочитано всё; error — ядро не ответило. */
  state: "busy" | "pause" | "done" | "error";
  found: TextFound[];
  left: number;
  next: string | null;
  error?: string;
}

/** Столько разговоров находится за один заход. */
const SCREEN = 40;

// Найденное живёт в памяти вкладки: открыл разговор, вернулся — список на месте
let now: TextSearch | null = null;
let stop: AbortController | null = null;
const subs = new Set<() => void>();
const set = (s: TextSearch | null) => {
  now = s;
  subs.forEach((f) => f());
};

async function run(from: TextSearch) {
  stop?.abort();
  const mine = (stop = new AbortController());
  return scanText(from, mine, SCREEN, set);
}

async function scanText(from: TextSearch, mine: AbortController, count: number, publish: (v: TextSearch) => void) {
  const goal = from.found.length + count;
  let s: TextSearch = { ...from, state: "busy", error: undefined };
  publish(s);
  try {
    while (s.state === "busy" && !mine.signal.aborted) {
      const p: TextPage = await ask(`/api/find/text?q=${encodeURIComponent(s.q)}&limit=${goal - s.found.length}${s.next ? `&after=${encodeURIComponent(s.next)}` : ""}`, mine.signal);
      if (mine.signal.aborted) return;
      // Разговор, где написали посреди поиска, мог встретиться дважды
      const found = [...s.found, ...p.found.filter((f) => !s.found.some((x) => x.id === f.id))];
      s = { ...s, found, left: p.left, next: p.next, state: !p.next ? "done" : found.length >= goal ? "pause" : "busy" };
      publish(s);
    }
  } catch (e) {
    if (!mine.signal.aborted) publish({ ...s, state: "error", error: (e as Error).message });
  }
}

export const startText = (q: string) => void run({ q: q.trim(), state: "busy", found: [], left: 0, next: null });
export const moreText = () => void (now && run(now));

/** Поиск по этому запросу; null — его не начинали. Ушли со страницы — ядро больше не читает, вернулись — продолжает. */
export function useTextSearch(q: string): TextSearch | null {
  const s = useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => now);
  const mine = s?.q === q.trim() ? s : null;
  const on = !!mine;
  useEffect(() => {
    if (!on) return;
    if (now?.state === "busy" && stop?.signal.aborted) moreText();
    return () => stop?.abort();
  }, [on]);
  return mine;
}

/** Палитра и страница ищут одним способом, но у каждой свой результат и своя отмена. */
export function useQuickText(query: string) {
  const q = query.trim();
  const [result, setResult] = useState<TextSearch | null>(null);
  useEffect(() => {
    if (q.length < 2) return;
    const c = new AbortController();
    const timer = setTimeout(() => void scanText({ q, state: "busy", found: [], left: 0, next: null }, c, 8, setResult), 1100);
    return () => { clearTimeout(timer); c.abort(); };
  }, [q]);
  return q.length >= 2 && result?.q === q ? result : null;
}

interface FileResults {
  key: string;
  matches: FileMatch[];
  state: "busy" | "ready" | "error";
  cut: boolean;
}

export function useFileSearch(query: string, project: string, limit: number) {
  const q = query.trim();
  const key = q.length >= 2 || q.startsWith("@") ? new URLSearchParams({ q: q.replace(/^@/, ""), project }).toString() : "";
  const [result, setResult] = useState<FileResults | null>(null);
  useEffect(() => {
    if (!key) return;
    const c = new AbortController();
    const timer = setTimeout(async () => {
      let offset: number | null = 0;
      const matches: FileMatch[] = [];
      let cut = false;
      try {
        do {
          const page: FilePage = await ask(`/api/find/files?${key}&offset=${offset}&limit=${limit - matches.length}`, c.signal);
          if (c.signal.aborted) return;
          matches.push(...page.matches);
          cut ||= page.cut || (matches.length >= limit && page.next !== null);
          offset = matches.length >= limit ? null : page.next;
          setResult({ key, matches: [...matches], cut, state: offset === null ? "ready" : "busy" });
        } while (offset !== null);
      } catch {
        if (!c.signal.aborted) setResult({ key, matches, cut, state: "error" });
      }
    }, 450);
    return () => { clearTimeout(timer); c.abort(); };
  }, [key, limit]);
  return key && result?.key === key ? result : null;
}

/** Отрывок по частям: найденные слова — отдельно, их страница выделяет. */
export function marks(cut: string, q: string): { text: string; hit: boolean }[] {
  const words = q.trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words.length) return [{ text: cut, hit: false }];
  return cut.split(new RegExp(`(${words.join("|")})`, "gi")).map((text, i) => ({ text, hit: i % 2 === 1 })).filter((p) => p.text);
}

// ---------- Подсказки поля ----------

export interface Token {
  kind: "/" | "@";
  /** Место знака в тексте. */
  at: number;
  /** Набранное после знака до курсора. */
  q: string;
}

/** Что набирается у курсора: «/» — только в самом начале текста (дальше это путь или дробь), «@» — в начале слова (не почта). */
export function tokenAt(text: string, caret: number): Token | null {
  const head = text.slice(0, caret);
  const cmd = /^\/([\w:.-]*)$/.exec(head);
  if (cmd) return { kind: "/", at: 0, q: cmd[1]! };
  const file = /(^|[\s("«[])@([^\s@"]*)$/.exec(head);
  return file ? { kind: "@", at: caret - file[2]!.length - 1, q: file[2]! } : null;
}

export interface Hint {
  blocked?: string;
  key: string;
  title: string;
  about: string;
  /** Что встаёт на место набранного. */
  put: string;
}

/** Насколько строка подходит набранному: меньше — лучше, -1 — не подходит. Имя главнее папки, начало — середины. */
function rank(text: string, name: string, q: string): number {
  if (name.startsWith(q)) return 0;
  if (name.includes(q)) return 1;
  if (text.includes(q)) return 2;
  return -1;
}

const SHOWN = 12;

/** Подходящие: лучшие первыми, при равенстве — в прежнем порядке (у файлов сначала короткий путь). */
function best<T>(list: readonly T[], score: (x: T) => number): T[] {
  const tiers: T[][] = [[], [], [], []];
  for (const x of list) {
    const n = score(x);
    if (n >= 0) tiers[n]!.push(x);
  }
  return tiers.flat().slice(0, SHOWN);
}

export function fileHints(files: readonly string[], q: string, at: boolean): Hint[] {
  const n = q.toLowerCase().replace(/\\/g, "/");
  return best(files, (f) => {
    const low = f.toLowerCase();
    return rank(low, low.slice(low.lastIndexOf("/") + 1), n);
  }).map((f) => {
    const cut = f.lastIndexOf("/");
    // Путь с пробелом Claude Code узнаёт в кавычках
    const path = /\s/.test(f) ? `"${f}"` : f;
    return { key: f, title: f.slice(cut + 1), about: cut > 0 ? f.slice(0, cut) : "", put: `${at ? "@" : ""}${path} ` };
  });
}

export function commandHints(list: readonly Command[], q: string): Hint[] {
  const n = q.toLowerCase();
  return best(list, (c) => {
    const name = c.name.toLowerCase();
    const r = rank(name, name, n);
    // У скилла плагина ищут и по имени после приставки; по пояснению — последним
    return r === 0 ? 0 : name.split(":").at(-1)!.startsWith(n) ? 1 : r > 0 ? 2 : n.length > 2 && c.about.toLowerCase().includes(n) ? 3 : -1;
  }).map((c) => ({ key: c.name, title: `/${c.name}`, about: c.about, put: c.put, ...(c.blocked ? { blocked: c.blocked } : {}) }));
}

/** Поставить выбранное вместо набранного: хвост слова после курсора уходит вместе с ним, двойного пробела не остаётся. */
export function putHint(text: string, caret: number, token: Token, put: string): { value: string; caret: number } {
  const tail = text.slice(caret).replace(token.kind === "/" ? /^[\w:.-]*[ \t]?/ : /^[^\s"]*[ \t]?/, "");
  const head = text.slice(0, token.at) + put;
  return { value: head + tail, caret: head.length };
}

interface Lists {
  note?: string;
  files?: { files: string[]; cut: boolean; at: boolean };
  commands?: Command[];
}

/**
 * Подсказки к набираемому. scope — откуда пишут («run=…», «project=…&model=…»); нет — подсказок нет. Список приходит
 * целиком и ищется здесь: ответ на букву — сразу. Спрашивается заново на каждый новый «@» или «/» — файлы меняются.
 */
export function useHints(scope: string | undefined, token: Token | null): { hints: Hint[]; state: "busy" | "ready" | "error" | "off"; cut: boolean; note?: string } {
  const [got, setGot] = useState<{ key: string; lists: Lists; state: "ready" | "error" | "off" }>({ key: "", lists: {}, state: "off" });
  const kind = scope && token ? token.kind : null;
  const key = kind ? `${kind}${scope}` : "";
  useEffect(() => {
    if (!kind) return;
    const c = new AbortController();
    const load = kind === "@" ? ask<NonNullable<Lists["files"]>>(`/api/find/files?${scope}`, c.signal).then((files) => ({ files: { ...files, files: files.files.sort((a, b) => a.length - b.length) } })) : ask<{ commands: Command[] }>(`/api/find/commands?${scope}`, c.signal);
    load.then(
      (lists) => setGot({ key, lists, state: "ready" }),
      // 404 — подсказывать некому: разговор ведущего, папки больше нет
      (e: { code?: number }) => c.signal.aborted || setGot({ key, lists: {}, state: e.code === 404 ? "off" : "error" }),
    );
    return () => c.abort();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = got.key === key && key !== "";
  const { files, commands } = got.lists;
  const q = token?.q ?? "";
  const hints = useMemo(() => (!mine ? [] : kind === "@" ? fileHints(files?.files ?? [], q, !!files?.at) : commandHints(commands ?? [], q)), [mine, got, kind, q]); // eslint-disable-line react-hooks/exhaustive-deps
  return { hints, state: mine ? got.state : "busy", cut: !!mine && !!files?.cut, note: mine ? got.lists.note : undefined };
}
