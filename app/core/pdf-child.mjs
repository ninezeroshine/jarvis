// Страницы PDF картинками для просмотра на телефоне: отдельный процесс (core/pdf-pages.ts) держит открытой одну книгу и рисует
// из неё страницу за страницей. Чужой файл разбирается здесь, а не в ядре. Ядро ушло — процесс кончается сам.
import fs from "node:fs/promises";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import sharp from "sharp";

/** Страница-полотно не должна занять всю память: дальше масштаб уменьшается. */
const PIXELS = 12e6;
/** Столько страниц панель показывает: длиннее браузер не прокрутит — на пятикратном увеличении кончается высота элемента. */
const PAGES = 5000;
sharp.cache(false);
sharp.concurrency(1);

let lib = null, book = null, opened = "";

async function open(file, key) {
  if (opened === key) return;
  opened = "";
  book?.destroy();
  book = null;
  lib ??= await PDFiumLibrary.init();
  book = await lib.loadDocument(await fs.readFile(file));
  opened = key;
}

/** Без номера — сколько в книге страниц и размеры первых из них в точках, с номером — картинка шириной width. */
async function answer({ file, key, page, width }) {
  await open(file, key);
  const look = (n, use) => {
    const p = book.getPage(n);
    const { originalWidth: w, originalHeight: h } = p.getOriginalSize();
    return use(p, w, h);
  };
  if (page === undefined) {
    const pages = book.getPageCount();
    return { pages, sizes: Array.from({ length: Math.min(pages, PAGES) }, (_, n) => look(n, (p, w, h) => (p.close(), [w, h]))) };
  }
  return look(page, async (p, w, h) => {
    try {
      const frame = await p.render({ scale: Math.min(width / w, Math.sqrt(PIXELS / (w * h))), colorSpace: "RGBA", render: "bitmap" });
      return { image: await sharp(frame.data, { raw: { width: frame.width, height: frame.height, channels: 4 } }).webp({ quality: 82 }).toBuffer() };
    } finally {
      p.close();
    }
  });
}

let line = Promise.resolve();
process.on("disconnect", () => process.exit(0));
process.on("message", (m) => {
  line = line
    .then(() => answer(m))
    .catch((e) => ({ error: /password/i.test(String(e?.message)) ? "password" : "broken" }))
    .then((r) => void process.send?.({ id: m.id, ...r }));
});
