// Просмотр файлов: что открыто в просмотрщике, какие пути из текста ведут к настоящим файлам и откуда брать байты.
// Открыть файл из любого места панели — openFile(путь, { runId, line }). Что можно показать, решает ядро (core/viewer.ts).
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { ASK_MAX, TEXT_SHOWN, textKind, type DiskFile, type ViewKind } from "../../../core/view-rules.ts";
import { rawUrl } from "./attachments.ts";
import { AWAY } from "./away.ts";
import { post } from "./control.ts";
import { isLocked } from "./lock.ts";
import type { FileRef, RunItem, SeenOrigin, ShownFile } from "./types.ts";

export type { DiskFile, ViewKind };

/**
 * Откуда смотрят: от этого ядро считает относительный путь. base — документ, из которого ведёт ссылка; via — исполнитель,
 * о котором говорит ведущий: короткий путь считается сначала от его папки.
 */
export interface Place {
  runId?: string;
  sessionId?: string;
  projectId?: string;
  base?: string;
  via?: string;
}
/** То же строкой: ключ кэша и параметр запроса сразу. */
export function scopeOf(p: Place): string {
  const q = new URLSearchParams();
  if (p.runId) q.set("run", p.runId);
  else if (p.sessionId) q.set("session", p.sessionId);
  else if (p.projectId) q.set("project", p.projectId);
  if (p.runId && p.via) q.set("via", p.via);
  if (p.base) q.set("base", p.base);
  return q.toString();
}
export function withBase(scope: string, base: string): string {
  const q = new URLSearchParams(scope);
  q.set("base", base);
  return q.toString();
}

/** Откуда текст, который рисует Markdown внутри. Пусто — пути в нём остаются текстом. */
export const FileScope = createContext("");
export const useFileScope = () => useContext(FileScope);

/** Лента вокруг: что в ней стоит карточкой и как из неё открыть файл. */
export interface Feed {
  /** Стоят карточкой: под текстом и в тексте картинкой они второй раз не рисуются. */
  paths: ReadonlySet<string>;
  /** Лента в узкой панели Джарвиса: снимки ложатся рядами, как на телефоне. */
  compact?: boolean;
  /** Снимок откроется в галерее разговора (ui/feed/gallery.ts), остальное — среди among. item — запись ленты, где нажали. */
  open: (s: Source, o?: { item?: string; among?: readonly Source[] }) => void;
}
export const Feed = createContext<Feed>({ paths: new Set(), open: (s, o) => openSource(s, o?.among) });
export type Card = { file: ShownFile; scope: string };

/**
 * О каком исполнителе говорит каждый ответ ведущего. С начала хода отчитался или запущен один — он; несколько — тот, чей
 * запуск назван в самом ответе, если такой один. Иначе никто: пути считаются от папок ведущего.
 */
export function talkedAbout(items: readonly RunItem[]): Map<string, string> {
  const out = new Map<string, string>();
  let turn = new Set<string>();
  for (const it of items) {
    if (it.k === "result" || (it.k === "user" && !it.longService)) turn = new Set();
    else if (it.k === "report") turn.add(it.from);
    else if (it.k === "delegation") turn.add(it.runId);
    else if (it.k === "text") {
      const one = turn.size === 1 ? turn : new Set([...it.text.matchAll(/#\/r\/([\w-]+)/g)].map((m) => m[1]!));
      if (one.size === 1) out.set(it.id, [...one][0]!);
    }
  }
  return out;
}

// ---------- что открыто ----------

/** Файл таким, каким его показал агент: открывшийся файл сверяется с ним. */
export type Was = Pick<DiskFile, "size" | "mtime">;
export const changed = (now: Was, was: Was) => now.mtime !== was.mtime || now.size !== was.size;

/**
 * Что смотреть. caption — подпись агента; step — что он делал, словами строки ленты; origin — откуда картинка; was — файл на
 * момент показа. kind, mtime и dims (ширина и высота) лента знает у снимка до открытия: по ним он рисуется раньше, чем ядро
 * ответит о файле.
 */
export type Source =
  | { from: "disk"; path: string; scope: string; line?: number; was?: Was; kind?: ShotKind; mtime?: number; dims?: Dims; caption?: string }
  | { from: "attachment"; file: FileRef; origin?: SeenOrigin; step?: string };

type Dims = readonly [width: number, height: number];
export const dimsOf = (f: { width?: number; height?: number }): Dims | undefined => (f.width && f.height ? [f.width, f.height] : undefined);

/** Снимок — то, что листается галереей: картинка или видео. */
type ShotKind = "image" | "svg" | "video";
export const shotKind = (k: ViewKind): ShotKind | undefined => (k === "image" || k === "svg" || k === "video" ? k : undefined);
const kindOf = (s: Source) => (s.from === "disk" ? s.kind : shotKind(attachmentKind(s.file)));
export const isShot = (s: Source) => !!kindOf(s);
export const isClip = (s: Source) => kindOf(s) === "video";
/** Миниатюра снимка: лёгкая копия, у видео — кадр. */
export function shotThumb(s: Source): { img?: string; clip?: string } {
  if (s.from === "attachment") {
    const { thumb, clip } = attachmentThumb(s.file);
    return thumb ? { img: thumb } : { clip };
  }
  const f = { path: s.path, kind: s.kind ?? "image", mtime: s.mtime ?? 0 };
  return s.kind === "video" ? { clip: `${diskRaw(s.path, s.scope)}&v=${f.mtime}#t=0.5` } : { img: diskPicture(f, s.scope) };
}
export const nameOf = (s: Source) => (s.from === "disk" ? s.path.split(/[\\/]/).at(-1)! : s.file.name);

/** Открытое в одном окне: файлы, которые листаются, и какой из них на экране. */
export interface Opened {
  list: readonly Source[];
  at: number;
}
let stack: readonly Opened[] = [];
const subs = new Set<() => void>();
function setStack(next: readonly Opened[]) {
  stack = next;
  subs.forEach((f) => f());
}
export const useOpenFiles = () => useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => stack);

const sameFile = (a: Source, b: Source) => (a.from === "disk" ? b.from === "disk" && a.path === b.path : b.from === "attachment" && a.file.id === b.file.id);

/** Сколько окон просмотра стоит за этой записью истории браузера. */
const depth = () => (history.state as { files?: number } | null)?.files ?? 0;
/**
 * Открыть файл; among — соседи, по которым он листается. Каждое открытие — запись в истории браузера: «назад» на телефоне
 * закрывает просмотр, а не уводит со страницы. Прокрутка страницы под окном остаётся своей, браузер её не возвращает.
 */
export function openSource(s: Source, among: readonly Source[] = []): void {
  const at = among.findIndex((x) => sameFile(x, s));
  setStack([...stack, at < 0 ? { list: [s], at: 0 } : { list: among.map((x, i) => (i === at ? s : x)), at }]);
  history.scrollRestoration = "manual";
  history.pushState({ ...(history.state as object | null), files: stack.length }, "");
}
/** Открыть файл с диска. path — полный или относительный, можно «файл:строка». Уже открыт другой файл (ссылка внутри документа) — к нему вернёт «Назад». */
export function openFile(path: string, o: Place & { line?: number; scope?: string; was?: Was; among?: readonly Source[] } = {}): void {
  openSource({ from: "disk", path, scope: o.scope ?? scopeOf(o), line: o.line, was: o.was }, o.among);
}
export function openAttachment(file: FileRef, among?: readonly FileRef[]): void {
  openSource({ from: "attachment", file }, among?.map((x) => ({ from: "attachment", file: x })));
}
/** Другой файл того же окна по его месту в списке; края не замкнуты. */
export function flipTo(at: number): void {
  const top = stack.at(-1);
  if (top?.list[at] && at !== top.at) setStack([...stack.slice(0, -1), { ...top, at }]);
}
export function closeFile(): void {
  if (!stack.length) return;
  setStack([]);
  if (depth()) history.go(-depth());
}
export const backFile = () => history.back();
/** Браузер сменил запись истории: лишние окна закрываются, а запись уже закрытого окна проходится насквозь. */
export function onHistory(): void {
  const n = depth();
  // Под замком файл остаётся открытым: жест «назад», который замку не достался, отматывается обратно
  if (n < stack.length && isLocked()) return history.go(stack.length - n);
  if (n < stack.length) setStack(stack.slice(0, n));
  else if (n > stack.length) history.go(stack.length - n);
  if (!n) history.scrollRestoration = "auto";
}

// ---------- откуда байты ----------

const query = (path: string, scope: string) => new URLSearchParams({ path, scope }).toString();
export const diskRaw = (path: string, scope: string) => `/api/files/raw?${query(path, scope)}`;
export const diskDownload = (path: string, scope: string) => `${diskRaw(path, scope)}&download`;
const diskCover = (path: string, scope: string) => `/api/files/cover?${query(path, scope)}`;
/** Эти картинки ядро не уменьшает: они и так малы. */
const AS_IS = /\.(svg|bmp|ico)$/i;
/** Лёгкая картинка файла: уменьшенная копия или первая страница PDF. mtime — чтобы правка файла сменила адрес. */
export function diskPicture(f: Pick<DiskFile, "path" | "kind" | "mtime">, scope: string): string {
  return `${f.kind === "svg" || AS_IS.test(f.path) ? diskRaw(f.path, scope) : diskCover(f.path, scope)}&v=${f.mtime}`;
}
export const attachmentCover = (id: string) => `/api/attachments/${id}/cover`;
/** Миниатюра чипа вложения: уменьшенная картинка, у PDF первая страница, у видео кадр. */
export function attachmentThumb(f: Pick<FileRef, "id" | "kind" | "mime">): { thumb?: string; clip?: string } {
  if (f.kind === "image" || f.kind === "pdf") return { thumb: attachmentCover(f.id) };
  return f.mime.startsWith("video/") ? { clip: `${rawUrl(f.id)}#t=0.5` } : {};
}
/** Отдать файл браузеру на скачивание. */
export function save(url: string, name: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
}
/** Показать файл в Проводнике. Издалека не предлагается: окно открылось бы на домашнем компьютере. */
export const reveal = (path: string, scope: string) => ask("/api/files/reveal", { path, scope });

/** Как показывать вложение: ядро знает только четыре класса. */
export function attachmentKind(f: Pick<FileRef, "kind" | "name" | "mime">): ViewKind {
  if (f.kind === "image" || f.kind === "pdf") return f.kind;
  if (f.kind === "text") return textKind(f.name);
  const m = /^(video|audio)\//.exec(f.mime);
  return m ? (m[1] as ViewKind) : "other";
}

/** Отказ ядра: gone — файла больше нет, closed — показывать нельзя, down — не ответило или сбой, можно повторить. */
export class FileError extends Error {
  readonly why: "gone" | "closed" | "down";
  /** Ядро ответило, что файл сейчас не прочитать: его держит другая программа. */
  readonly busy: boolean;
  constructor(message: string, why: "gone" | "closed" | "down", busy = false) {
    super(message);
    this.why = why;
    this.busy = busy;
  }
}
const DOWN = "Ядро не ответило. Проверь, что Jarvis запущен, и повтори.";
const reason = (status: number) => (status === 404 || status === 410 ? "gone" : status >= 400 && status < 500 && status !== 409 ? "closed" : "down");

async function get(url: string, stop?: AbortSignal): Promise<Response> {
  const r = await fetch(url, { headers: { "x-jarvis": "1" }, signal: stop }).catch(() => {
    throw new FileError(DOWN, "down");
  });
  if (r.ok) return r;
  const said = ((await r.json().catch(() => ({}))) as { error?: string }).error;
  throw new FileError(said ?? DOWN, reason(r.status));
}
async function ask<T>(url: string, body: unknown): Promise<T> {
  try {
    return await post<T>(url, body);
  } catch (e) {
    const status = (e as { status?: number }).status;
    throw new FileError(status ? (e as Error).message : DOWN, status ? reason(status) : "down", status === 409);
  }
}

/** Прочитать ответ кусками, называя процент: большой файл по мобильной связи едет долго. */
export async function readParts(r: Response, size: number, onPct?: (pct: number) => void): Promise<BlobPart[]> {
  const parts: BlobPart[] = [];
  let got = 0;
  for (const reader = r.body!.getReader(); ; ) {
    const { done, value } = await reader.read();
    if (done) return parts;
    parts.push(value);
    got += value.length;
    onPct?.(Math.min(99, Math.floor((got / Math.max(1, size)) * 100)));
  }
}

export interface FileText {
  text: string;
  /** Показано только начало. */
  cut: boolean;
  encoding?: string;
}

/** Страницы PDF: размеры в точках. pages — сколько их в файле всего: у очень длинной книги размеры есть только у начала. */
export interface PdfSheets {
  sizes: [number, number][];
  pages: number;
}

/** Файл, готовый к показу: одинаково для диска и вложения. */
export interface Shown {
  name: string;
  kind: ViewKind;
  size: number;
  path?: string;
  line?: number;
  /** Файл правили после того, как агент его показал. */
  changed?: boolean;
  /** Адрес для <img>, <video>, <audio>. */
  url: string;
  download: string;
  /** Лёгкая копия картинки: видна, пока едет оригинал. */
  preview?: string;
  dims?: Dims;
  text: () => Promise<FileText>;
  /** Файл целиком в память; stop — он больше не нужен. */
  blob: (onPct?: (pct: number) => void, stop?: AbortSignal) => Promise<Blob>;
  /** PDF картинками: размеры страниц и адрес страницы n (с единицы) шириной w точек. */
  pdf: { sheets: () => Promise<PdfSheets>; page: (n: number, w: number) => string };
  /** Адрес страницы для рамки. */
  page: () => Promise<string>;
  reveal?: () => Promise<unknown>;
}

const blobOf = (url: string, size: number) => async (onPct?: (pct: number) => void, stop?: AbortSignal) => {
  const r = await get(url, stop);
  try {
    return new Blob(await readParts(r, size, onPct), { type: r.headers.get("content-type") ?? "" });
  } catch {
    throw new FileError("Связь прервалась посреди файла.", "down");
  }
};
const pdfOf = (at: string, q = ""): Shown["pdf"] => ({
  sheets: async () => (await (await get(`${at}/pdf?${q}`)).json()) as PdfSheets,
  page: (n, w) => `${at}/pdf/page?${q}&n=${n}&w=${w}`,
});

/** Спросить ядро о файле: он есть, его можно показать, и какой он сейчас. */
export async function loadSource(s: Source): Promise<Shown> {
  if (s.from === "disk") return onDisk(await ask<DiskFile>("/api/files/info", { path: s.path, scope: s.scope }), s);
  // Описание удалённого вложения ядро отдаёт с пометкой gone
  const meta = (await (await get(`/api/attachments/${s.file.id}`)).json()) as { gone?: number };
  if (meta.gone) throw new FileError("Срок хранения вложения вышел: ядро удалило файл.", "gone");
  return attached(s.file);
}
/** Снимок — сразу, по тому, что о нём знает лента: при листании ответа ядра не ждут. Остальные файлы показывает только loadSource. */
export function glance(s: Source): Shown | undefined {
  if (s.from === "attachment") return isShot(s) ? attached(s.file) : undefined;
  return s.kind && onDisk({ path: s.path, name: nameOf(s), kind: s.kind, size: s.was?.size ?? 0, mtime: s.mtime ?? 0 }, { ...s, was: undefined });
}

function onDisk(f: DiskFile, s: Extract<Source, { from: "disk" }>): Shown {
  const url = diskRaw(f.path, s.scope);
  return {
    ...f,
    line: s.line ?? f.line,
    changed: !!s.was && changed(f, s.was),
    url,
    download: diskDownload(f.path, s.scope),
    preview: f.kind === "image" && !AS_IS.test(f.path) ? diskPicture(f, s.scope) : undefined,
    dims: s.dims,
    text: async () => (await (await get(`/api/files/text?${query(f.path, s.scope)}`)).json()) as FileText,
    blob: blobOf(url, f.size),
    pdf: pdfOf("/api/files", query(f.path, s.scope)),
    page: async () => (await ask<{ url: string }>("/api/files/site", { path: f.path, scope: s.scope })).url,
    reveal: AWAY ? undefined : () => reveal(f.path, s.scope),
  };
}
function attached(file: FileRef): Shown {
  const url = rawUrl(file.id);
  const text = async () => (await get(url)).text();
  return {
    name: file.name,
    kind: attachmentKind(file),
    size: file.size,
    url,
    download: url,
    preview: file.kind === "image" ? attachmentCover(file.id) : undefined,
    dims: dimsOf(file),
    text: async () => {
      const t = await text();
      if (t.length <= TEXT_SHOWN) return { text: t, cut: false };
      const end = t.lastIndexOf("\n", TEXT_SHOWN);
      return { text: t.slice(0, end > 0 ? end : TEXT_SHOWN), cut: true };
    },
    blob: blobOf(url, file.size),
    pdf: pdfOf(`/api/attachments/${file.id}`),
    // Адресом, а не текстом в srcdoc: такая рамка унаследовала бы правила панели, и скрипты страницы не работали бы
    page: async () => `/api/attachments/${file.id}/page`,
  };
}

// ---------- какие пути из текста настоящие ----------

const known = new Map<string, { file: DiskFile | null; at: number }>();
const waiting = new Map<string, Set<string>>();
const AGAIN_MS = 20_000;
const KNOWN_MAX = 5000;
let version = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const knownSubs = new Set<() => void>();
const slot = (scope: string, raw: string) => `${scope}\n${raw}`;

async function flush() {
  const work = [...waiting];
  waiting.clear();
  for (const [scope, raws] of work) {
    const all = [...raws];
    for (let i = 0; i < all.length; i += ASK_MAX) {
      const paths = all.slice(i, i + ASK_MAX);
      try {
        const { files } = await post<{ files: Record<string, DiskFile> }>("/api/files/known", { paths, scope });
        if (known.size > KNOWN_MAX) known.clear();
        for (const p of paths) known.set(slot(scope, p), { file: files[p] ?? null, at: Date.now() });
      } catch {
        // ядро не ответило: пути остаются текстом, спросим при следующем показе
      }
    }
  }
  version++;
  knownSubs.forEach((f) => f());
}

export const knownFile = (scope: string, raw: string): DiskFile | undefined => known.get(slot(scope, raw))?.file ?? undefined;

/**
 * Спросить ядро про пути из текста. Ответ агента идёт кусками, и половина пути — тоже «путь»: запрос уходит, когда текст
 * постоял. Чего на диске нет, спрашивается заново при следующем показе: файл мог появиться позже слов о нём.
 */
export function useKnownFiles(scope: string, raws: readonly string[]): number {
  const v = useSyncExternalStore((f) => (knownSubs.add(f), () => void knownSubs.delete(f)), () => version);
  const key = raws.join("\n");
  useEffect(() => {
    if (!scope || !key) return;
    const fresh = key.split("\n").filter((r) => {
      const k = known.get(slot(scope, r));
      return !k || (!k.file && Date.now() - k.at > AGAIN_MS);
    });
    if (!fresh.length) return;
    const raw = waiting.get(scope) ?? new Set<string>();
    fresh.forEach((r) => raw.add(r));
    waiting.set(scope, raw);
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), 250);
  }, [scope, key]);
  return v;
}

// ---------- что стало с показанными файлами ----------

/** Файл сейчас: какой он на диске или почему его не открыть (miss) — словами ядра. */
export type FileNow = { file: DiskFile } | { miss: "gone" | "closed" | "busy"; text: string };

async function filesNow(paths: readonly string[], scope: string): Promise<Map<string, FileNow>> {
  const { files } = await post<{ files: Record<string, DiskFile> }>("/api/files/known", { paths, scope });
  const out = new Map<string, FileNow>();
  await Promise.all(
    paths.map(async (path) => {
      const file = files[path];
      if (file) return void out.set(path, { file });
      // Причину называет только запрос про один файл
      const miss = await ask<DiskFile>("/api/files/info", { path, scope }).then(
        (f) => ({ file: f }),
        (e: FileError) => (e.why !== "down" ? { miss: e.why, text: e.message } : e.busy ? { miss: "busy" as const, text: e.message } : null),
      );
      if (miss) out.set(path, miss);
    }),
  );
  return out;
}

/**
 * Состояние приложенных файлов: спрашивается при показе карточек, при возвращении в окно и когда сменилось again (запуск
 * закончил ход — файл мог поменяться). Ядро не ответило — карточка остаётся такой, какой её запомнила лента.
 */
export function useFilesNow(files: readonly ShownFile[], scope: string, again: unknown): ReadonlyMap<string, FileNow> {
  const [now, setNow] = useState<ReadonlyMap<string, FileNow>>(new Map());
  const key = files.map((f) => f.path).join("\n");
  useEffect(() => {
    let live = true;
    const check = () => {
      if (document.visibilityState === "visible") filesNow(key.split("\n"), scope).then((m) => live && setNow(m), () => undefined);
    };
    check();
    document.addEventListener("visibilitychange", check);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", check);
    };
  }, [key, scope, again]);
  return now;
}

// ---------- подсветка кода ----------

type Hljs = (typeof import("highlight.js/lib/common"))["default"];
let hljs: Hljs | null = null;
let loading: Promise<Hljs> | null = null;
/** Подсветка грузится отдельным файлом и только когда на экране есть код. */
const loadHljs = () => (loading ??= import("highlight.js/lib/common").then((m) => (hljs = m.default)));
const hljsReady = (f: () => void) => {
  let live = true;
  // Не загрузилась — код остаётся без цвета
  void loadHljs().then(() => live && f(), () => undefined);
  return () => void (live = false);
};
const never = () => () => undefined;
export const useHljs = (need: boolean) => useSyncExternalStore(need ? hljsReady : never, () => hljs);
