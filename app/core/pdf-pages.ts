// PDFium разбирает недоверенный PDF в отдельном потоке. Модель получает только страницы своего сообщения.
import { Worker, parentPort, workerData } from "node:worker_threads";
import { crc32, deflateSync } from "node:zlib";
import { PDFiumLibrary } from "@hyzyla/pdfium";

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

if (parentPort && workerData?.type === "jarvis-pdf") {
  void convert(workerData.source, workerData.limit)
    .then(result => parentPort!.postMessage(result))
    .catch(() => parentPort!.postMessage({ error: unreadable }));
}

export async function renderPdf(source: Buffer, limit: number): Promise<Pages> {
  return new Promise<Pages>((resolve) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { type: "jarvis-pdf", source, limit }, env: {},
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
