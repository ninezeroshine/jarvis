// PDFium разбирает недоверенный PDF в отдельном потоке. Модель получает только страницы своего сообщения. Для просмотра на
// телефоне страницы рисует отдельный процесс (core/pdf-child.mjs): он держит книгу открытой, пока её листают.
import { fork, type ChildProcess } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { crc32, deflateSync } from "node:zlib";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import { fail } from "./errors.ts";

export interface Page { text: string; png?: Uint8Array }
export type Pages = { pages: Page[]; bytes: number } | { error: string; invalid?: boolean };
const unreadable = "Не удалось прочитать PDF. Проверь файл или приложи страницы изображениями.";
const tooLarge = "PDF не помещается в сообщение с изображениями. Раздели его на части или выбери движок с поддержкой PDF.";
const maxMedia = 10 * 1024 * 1024;

function integer(n: number) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

function chunk(name: string, buf: Buffer) {
  const body = Buffer.concat([Buffer.from(name), buf]);
  return Buffer.concat([integer(buf.length), body, integer(crc32(body))]);
}

function png(width: number, height: number, pixels: Uint8Array) {
  const row = width * 4;
  if (!width || !height || pixels.length !== row * height) throw Error(unreadable);
  const bytes = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y++) bytes.set(pixels.subarray(y * row, (y + 1) * row), y * (row + 1) + 1);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", Buffer.concat([integer(width), integer(height), Buffer.from([8, 6, 0, 0, 0])])),
    chunk("IDAT", deflateSync(bytes)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function convert(source: Uint8Array, limit: number): Promise<Pages> {
  const lib = await PDFiumLibrary.init();
  try {
    const doc = await lib.loadDocument(source).catch(() => null);
    if (!doc) return { error: unreadable, invalid: true };
    try {
      const count = doc.getPageCount();
      if (count < 1) return { error: unreadable, invalid: true };
      if (count > limit) return { error: "Слишком много страниц PDF. Раздели его на части.", invalid: true };
      const pages: Page[] = [];
      let bytes = 0, chars = 0, images = 0;
      for (const page of doc.pages()) {
        try {
          const text = page.getText().trim();
          chars += Buffer.byteLength(text);
          if (chars > 240 * 1024) return { error: tooLarge };
          const entry: Page = { text };
          const visual = !text || [...page.objects()].some(o => o.type !== "text");
          if (visual) {
            if (++images > 16) return { error: tooLarge };
            const { originalWidth: w, originalHeight: h } = page.getOriginalSize();
            const scale = Math.min(3, 1600 / Math.max(w, h));
            if (!(w * scale >= 1 && h * scale >= 1)) return { error: unreadable };
            const frame = await page.render({ scale, colorSpace: "RGBA", render: "bitmap" });
            entry.png = png(frame.width, frame.height, frame.data);
            bytes += entry.png.length;
            if (bytes > maxMedia || entry.png.length > 5 * 1024 * 1024) return { error: tooLarge };
          }
          pages.push(entry);
        } finally { page.close(); }
      }
      return { pages, bytes };
    } finally { doc.destroy(); }
  } finally { lib.destroy(); }
}

/** Первая страница картинкой шириной до 480 точек. */
async function cover(source: Uint8Array): Promise<Pages> {
  const lib = await PDFiumLibrary.init();
  const doc = await lib.loadDocument(source);
  const page = doc.getPage(0);
  const { originalWidth: w, originalHeight: h } = page.getOriginalSize();
  const frame = await page.render({ scale: Math.min(3, 480 / Math.max(w, h)), colorSpace: "RGBA", render: "bitmap" });
  const image = png(frame.width, frame.height, frame.data);
  return { pages: [{ text: "", png: image }], bytes: image.length };
}

if (parentPort && workerData?.type === "jarvis-pdf") {
  void (workerData.cover ? cover(workerData.source) : convert(workerData.source, workerData.limit))
    .then(result => parentPort!.postMessage(result))
    .catch(() => parentPort!.postMessage({ error: unreadable }));
}

const COVER_MAX = 50 * 1024 * 1024;
const covers = new Map<string, Promise<Buffer | null>>();
let drawing: Promise<unknown> = Promise.resolve();

/** Миниатюра PDF; null — не нарисовалась. key меняется вместе с файлом. Рисуются по одной: лента просит их пачкой. */
export function pdfCover(file: string, key: string): Promise<Buffer | null> {
  let made = covers.get(key);
  if (!made) {
    made = drawing.then(async () => {
      if ((await fsp.stat(file)).size > COVER_MAX) return null;
      const r = await renderPdf(await fsp.readFile(file), 1, true);
      return "pages" in r && r.pages[0]?.png ? Buffer.from(r.pages[0].png) : null;
    }).catch(() => null);
    drawing = made;
    covers.set(key, made);
    if (covers.size > 64) covers.delete(covers.keys().next().value!);
  }
  return made;
}

export async function renderPdf(source: Buffer, limit: number, cover = false): Promise<Pages> {
  return new Promise<Pages>((resolve) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { type: "jarvis-pdf", source, limit, cover }, env: {},
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    const timer = setTimeout(() => finish({ error: tooLarge }), 12000);
    function finish(result: Pages) {
      clearTimeout(timer);
      resolve(result);
      void worker.terminate();
    }
    worker.once("error", () => finish({ error: unreadable }));
    worker.once("exit", () => { clearTimeout(timer); resolve({ error: unreadable }); });
    worker.once("message", finish);
  }).catch(() => ({ error: unreadable }));
}

// ---------- страницы для просмотра ----------

const CHILD = path.join(import.meta.dirname, "pdf-child.mjs");
const BOOK = { bytes: 200 * 1024 * 1024, waitMs: 20e3, idleMs: 60e3 };
/** Ширина картинки страницы, точек: уже нечитаемо, шире не видно и при увеличении. */
const WIDTH = { min: 200, max: 2400 };
/** Окружение процессов, которые разбирают чужие файлы: системе Windows хватает этого, ключам ядра там делать нечего. */
export const DRAW_ENV = Object.fromEntries(["SystemRoot", "windir", "TEMP", "TMP"].flatMap((n) => (process.env[n] ? [[n, process.env[n]]] : [])));

type Drawn = { sizes?: [number, number][]; pages?: number; image?: Uint8Array; error?: string };
let reader: ChildProcess | null = null;
let idle: NodeJS.Timeout | undefined;
let last = 0;
const asked = new Map<number, (r: Drawn) => void>();

/** Процесс кончился, завис или больше не нужен: кто ждал ответа, получает отказ. */
function dropReader(): void {
  clearTimeout(idle);
  reader?.kill();
  reader = null;
  for (const done of [...asked.values()]) done({ error: "broken" });
}
function startReader(): ChildProcess {
  const child = fork(CHILD, [], { stdio: ["ignore", "ignore", "ignore", "ipc"], env: DRAW_ENV, execArgv: [], serialization: "advanced", windowsHide: true });
  child.on("message", (m) => asked.get((m as { id: number }).id)?.(m as Drawn));
  for (const e of ["exit", "error"]) child.on(e, () => reader === child && dropReader());
  // Ожидающий процесс не держит ядро при выключении
  child.unref();
  child.channel?.unref();
  return child;
}

async function read(file: string, key: string, page?: number, width?: number): Promise<Drawn> {
  if ((await fsp.stat(file)).size > BOOK.bytes) throw fail("PDF больше 200 МБ: страницами панель его не показывает. Скачай файл.", 413);
  clearTimeout(idle);
  const child = (reader ??= startReader()), id = ++last;
  const r = await new Promise<Drawn>((resolve) => {
    const late = setTimeout(dropReader, BOOK.waitMs);
    asked.set(id, (got) => {
      clearTimeout(late);
      asked.delete(id);
      resolve(got);
    });
    child.send({ id, file, key, page, width }, (e) => e && reader === child && dropReader());
  });
  if (!asked.size) idle = setTimeout(dropReader, BOOK.idleMs).unref();
  if (r.error) throw fail(r.error === "password" ? "PDF под паролем: открой его на компьютере или скачай." : "PDF не прочитался: возможно, файл повреждён.", 415);
  return r;
}

/** Размеры страниц PDF в точках и сколько их в файле всего: у очень длинной книги размеры есть только у начала. key меняется вместе с файлом. */
export async function pdfSheets(file: string, key: string): Promise<{ sizes: [number, number][]; pages: number }> {
  const { sizes, pages } = await read(file, key);
  return { sizes: sizes!, pages: pages! };
}
/** Страница PDF картинкой WebP; n — с единицы. */
export async function pdfPage(file: string, key: string, n: number, width: number): Promise<Buffer> {
  if (!Number.isInteger(n) || n < 1) throw fail("Такой страницы нет.", 404);
  return Buffer.from((await read(file, key, n - 1, Math.min(WIDTH.max, Math.max(WIDTH.min, Math.round(width) || WIDTH.min)))).image!);
}
