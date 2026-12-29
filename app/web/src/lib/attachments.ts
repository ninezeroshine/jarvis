// Вложения на стороне панели: подготовка изображения в браузере, загрузка с прогрессом и отменой,
// передача файлов между полями ввода и признак «над окном тащат файл».
import { useSyncExternalStore } from "react";
import type { AttachmentMeta, FileRef } from "./types.ts";
import { AWAY, checkSession, refused } from "./away.ts";
import type { EntryState } from "./entry.ts";
import { isLocked, unlocked } from "./lock.ts";

const MB = 1024 * 1024;
/** Зеркало лимитов ядра (core/attachments.ts): панель отказывает сразу, ядро проверяет ещё раз. */
export const LIMITS = {
  file: 50 * MB,
  image: 5 * MB,
  /** Длинная сторона, которую видит модель: больше она не разглядит, а байты в разговоре копятся. */
  side: 2576,
  perMessage: 10,
  uploads: 4,
  /** Вставка текста длиннее этого становится вложением, а не содержимым поля. */
  pasteChars: 4000,
} as const;

export const rawUrl = (id: string) => `/api/attachments/${id}/raw`;

export function sizeText(n: number): string {
  if (n >= MB) return `${(n / MB).toFixed(n >= 10 * MB ? 0 : 1).replace(".", ",")} МБ`;
  return `${Math.max(1, Math.round(n / 1024))} КБ`;
}

export function kindText(f: Pick<FileRef, "kind" | "name" | "width" | "height" | "pages">): string {
  if (f.kind === "image") return f.width && f.height ? `${f.width}×${f.height}` : "изображение";
  if (f.kind === "pdf") return f.pages ? `PDF · ≈ ${f.pages} стр.` : "PDF";
  if (f.kind === "text") return "текст";
  const ext = f.name.includes(".") ? f.name.split(".").pop()!.toLowerCase() : "";
  return ext ? `файл ${ext}` : "файл";
}

// ---------- подготовка изображения ----------

type Sig = "png" | "jpeg" | "gif" | "webp" | "heic" | "tiff" | null;

async function signature(file: File): Promise<Sig> {
  const h = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const s = String.fromCharCode(...h);
  if (s.startsWith("\x89PNG")) return "png";
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return "jpeg";
  if (s.startsWith("GIF8")) return "gif";
  if (s.startsWith("RIFF") && s.slice(8, 12) === "WEBP") return "webp";
  if (s.slice(4, 8) === "ftyp" && /^(hei[cxms]|hev[cx]|mif1|msf1)/.test(s.slice(8, 12))) return "heic";
  if (s.startsWith("II*\0") || s.startsWith("MM\0*")) return "tiff";
  return null;
}

const renamed = (name: string, type: string) => `${name.replace(/\.[^.\\/]+$/, "")}.${type === "image/jpeg" ? "jpg" : type === "image/png" ? "png" : "webp"}`;

/**
 * Файл в том виде, в каком он уйдёт ядру. Изображения готовятся здесь, без зависимостей:
 * JPEG всегда проходит через канвас (поворот из EXIF запекается в пиксели, геометки уходят);
 * PNG, WebP и GIF в пределах лимитов идут как есть, чтобы текст на скриншоте остался резким;
 * всё, что больше 2576 px или 5 МБ, уменьшается. Не изображения возвращаются без изменений.
 * HEIC с iPhone открывает только Safari: там он становится JPEG, в остальных браузерах — отказ словами. WebP Safari писать
 * не умеет и молча отдаёт PNG, поэтому фотографии остаются в JPEG и при ужатии.
 */
export async function prepare(file: File): Promise<File> {
  if (file.size === 0) throw new Error("Файл пустой (0 байт) — прикладывать нечего.");
  const sig = await signature(file);
  // SVG — текст: исходник читает модель, как картинка он нигде не отрисовывается
  const isSvg = file.type === "image/svg+xml" || /\.svg$/i.test(file.name);
  if (isSvg || (!sig && !file.type.startsWith("image/"))) {
    if (file.size > LIMITS.file) throw new Error(`Файл ${sizeText(file.size)}, принимаю до ${sizeText(LIMITS.file)}: положи его в папку проекта и назови путь.`);
    return file;
  }
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    if (sig === "heic" || sig === "tiff") throw new Error(`Это ${sig.toUpperCase()}: сохрани как JPEG или PNG и приложи снова.`);
    throw new Error("Браузер не смог открыть это изображение: сохрани его как PNG или JPEG и приложи снова.");
  }
  const long = Math.max(bmp.width, bmp.height);
  if ((sig === "png" || sig === "webp" || sig === "gif") && file.size <= LIMITS.image && long <= LIMITS.side) {
    bmp.close();
    return file;
  }
  const scale = Math.min(1, LIMITS.side / long);
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * scale)), Math.max(1, Math.round(bmp.height * scale)));
  canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const photo = sig === "jpeg" || sig === "heic";
  let blob = await canvas.convertToBlob({ type: photo ? "image/jpeg" : "image/webp", quality: 0.92 });
  if (blob.size > LIMITS.image) blob = await canvas.convertToBlob({ type: photo ? "image/jpeg" : "image/webp", quality: photo ? 0.75 : 0.8 });
  if (blob.size > LIMITS.image) throw new Error(`Изображение не удалось ужать до ${sizeText(LIMITS.image)}: уменьши его и приложи снова.`);
  return new File([blob], renamed(file.name, blob.type), { type: blob.type });
}

// ---------- загрузка ----------

let active = 0;
const waiting: (() => void)[] = [];
const acquire = () =>
  new Promise<void>((go) => {
    const start = () => (active++, go());
    if (active < LIMITS.uploads) start();
    else waiting.push(start);
  });
const release = () => (active--, waiting.shift()?.());

/** Отправить файл ядру. XMLHttpRequest, а не fetch: у fetch нет прогресса отправки. Одновременно идут не больше четырёх. */
export function upload(file: File, onProgress: (pct: number) => void): { done: Promise<AttachmentMeta>; abort: () => void } {
  let xhr: XMLHttpRequest | null = null;
  let cancelled = false;
  const stopped = () => new DOMException("Загрузка отменена", "AbortError");
  /** Одна отправка. null — вход был заперт, файл ядро не взяло; его уже отперли, и отправить надо ещё раз. */
  const send = () =>
    new Promise<AttachmentMeta | null>((resolve, reject) => {
      const x = (xhr = new XMLHttpRequest());
      x.open("POST", `/api/attachments?name=${encodeURIComponent(file.name)}`);
      x.setRequestHeader("x-jarvis", "1");
      x.setRequestHeader("content-type", "application/octet-stream");
      x.responseType = "json";
      x.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
      x.onload = async () => {
        const r = x.response as (AttachmentMeta & { error?: string; state?: EntryState }) | null;
        if (x.status === 200 && r?.id) return resolve(r);
        if (await refused(x.status, r?.state)) return resolve(null);
        reject(new Error(r?.error ?? (AWAY ? "Связь с домом прервалась: файл не загружен. Нажми «Повторить»." : `Ядро ответило ошибкой ${x.status}: файл не загружен.`)));
      };
      x.onerror = async () => {
        // Замок рвёт отправку на полуслове, и причины в ответе нет: где вход, спрашивает отдельный запрос
        if (AWAY) await checkSession();
        if (isLocked()) return void unlocked().then(() => resolve(null));
        reject(new Error(AWAY ? "Нет связи с домом: файл не загружен. Нажми «Повторить», когда связь вернётся." : "Ядро не ответило — файл не загружен. Проверь, что Jarvis запущен, и нажми «Повторить»."));
      };
      x.onabort = () => reject(stopped());
      x.send(file);
    });
  const done = (async () => {
    await acquire();
    try {
      for (;;) {
        // Час мог выйти, пока снимок сжимался: ждать замка дешевле, чем гнать файл в отказ
        if (AWAY) await unlocked();
        if (cancelled) throw stopped();
        const meta = await send();
        if (meta) return meta;
      }
    } finally {
      release();
    }
  })();
  return { done, abort: () => ((cancelled = true), xhr?.abort()) };
}

const own = { "x-jarvis": "1" };

/** Описание вложения; gone — файла в ядре нет, error — ядро не ответило, и про файл ничего не известно. */
async function meta(id: string): Promise<AttachmentMeta | "gone" | "error"> {
  try {
    const r = await fetch(`/api/attachments/${id}`, { headers: own });
    if (r.status === 404 || r.status === 410) return "gone";
    if (!r.ok) return "error";
    const m = (await r.json()) as AttachmentMeta;
    return m.gone ? "gone" : m;
  } catch {
    return "error";
  }
}

/** Вложение черновика: описание, если файл ещё лежит в ядре и не отправлен; gone — прикладывать нечего; error — спросить ещё раз. */
export async function unsentMeta(id: string): Promise<AttachmentMeta | "gone" | "error"> {
  const m = await meta(id);
  return typeof m === "object" && m.sentAt ? "gone" : m;
}

/**
 * Что с файлом в ядре: на месте, удалён по сроку хранения или ядро не ответило. Вложение и картинка в ленте по этому
 * отличают «удалён по сроку» от «не загрузился, повтори».
 */
export async function fileState(id: string): Promise<"ok" | "gone" | "error"> {
  const m = await meta(id);
  return typeof m === "object" ? "ok" : m;
}

/** Убрать неотправленное вложение из ядра. Не получилось — его уберёт суточная уборка. */
export const discard = (id: string) => void fetch(`/api/attachments/${id}`, { method: "DELETE", headers: own }).catch(() => undefined);

export interface AttachmentsUsage {
  files: number;
  bytes: number;
  days: number;
  quota: number;
}
export async function usage(): Promise<AttachmentsUsage | null> {
  try {
    const r = await fetch("/api/attachments", { headers: own });
    return r.ok ? ((await r.json()) as AttachmentsUsage) : null;
  } catch {
    return null;
  }
}
export async function clearAll(): Promise<({ removed: number } & Pick<AttachmentsUsage, "files" | "bytes">) | null> {
  try {
    const r = await fetch("/api/attachments/clear", { method: "POST", headers: own });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

// ---------- передача файлов и текста в другое поле ввода ----------

interface Parcel {
  files: File[];
  text: string;
}
const inboxes = new Map<string, Parcel>();
const inboxSubs = new Set<() => void>();
let inboxVersion = 0;

/** Передать файлы или текст полю ввода с этим ключом; если оно ещё не на экране — получит их, когда появится. */
export function passTo(key: string, p: Partial<Parcel>) {
  const cur = inboxes.get(key) ?? { files: [], text: "" };
  inboxes.set(key, { files: [...cur.files, ...(p.files ?? [])], text: [cur.text, p.text].filter(Boolean).join("\n") });
  inboxVersion++;
  inboxSubs.forEach((f) => f());
}
export function takeParcel(key: string): Parcel | undefined {
  const p = inboxes.get(key);
  inboxes.delete(key);
  return p;
}
export function useInbox(): number {
  return useSyncExternalStore(
    (f) => (inboxSubs.add(f), () => inboxSubs.delete(f)),
    () => inboxVersion,
  );
}

// ---------- над окном тащат файл ----------

let dragDepth = 0;
let dragging = false;
const dragSubs = new Set<() => void>();
let dragWired = false;
const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
function setDragging(v: boolean) {
  if (dragging === v) return;
  dragging = v;
  dragSubs.forEach((f) => f());
}
function wireDrag() {
  if (dragWired) return;
  dragWired = true;
  window.addEventListener("dragenter", (e) => hasFiles(e) && (dragDepth++, setDragging(true)));
  window.addEventListener("dragleave", (e) => hasFiles(e) && ((dragDepth = Math.max(0, dragDepth - 1)), dragDepth === 0 && setDragging(false)));
  // Файл, брошенный мимо поля ввода, браузер открыл бы вместо панели — гасим это для всего окна.
  window.addEventListener("dragover", (e) => hasFiles(e) && e.preventDefault());
  window.addEventListener("drop", (e) => {
    if (hasFiles(e)) e.preventDefault();
    dragDepth = 0;
    setDragging(false);
  });
}
/** true, пока над окном панели тащат файлы. */
export function useFileDrag(): boolean {
  return useSyncExternalStore(
    (f) => (wireDrag(), dragSubs.add(f), () => dragSubs.delete(f)),
    () => dragging,
  );
}
