// Рисует миниатюры отдельным процессом: библиотека на C разбирает чужие картинки, и её падение не должно ронять ядро
// (core/thumbs.ts). На запрос {file, out} пишет out и отвечает {ok}. Ядро ушло — процесс кончается сам.
import fs from "node:fs/promises";
import sharp from "sharp";

const SIDE = 640;
sharp.cache(false);
sharp.concurrency(1);

process.on("disconnect", () => process.exit(0));
process.on("message", async ({ file, out }) => {
  const part = `${out}.part`;
  let ok = false;
  try {
    // Анимация даёт первый кадр, снимок с телефона — повёрнут как надо
    await sharp(file, { limitInputPixels: 150e6, failOn: "error", autoOrient: true })
      .resize(SIDE, SIDE, { fit: "inside", withoutEnlargement: true })
      .timeout({ seconds: 12 })
      .webp({ quality: 78 })
      .toFile(part);
    await fs.rename(part, out);
    ok = true;
  } catch {
    await fs.rm(part, { force: true }).catch(() => undefined);
  }
  process.send?.({ ok });
});
