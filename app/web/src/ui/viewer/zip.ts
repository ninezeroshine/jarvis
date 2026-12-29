// Архив внутри чужого документа (3MF, DOCX, XLSX). Объём складывается по оглавлению архива до распаковки, а распаковщик не
// пишет ни байта сверх названного там: килобайт, который раскрывается в гигабайты, до памяти не доходит.
import { unzipSync, zipSync } from "three/examples/jsm/libs/fflate.module.js";
import { ROOM, TOO_BIG } from "./limits.ts";

export type Files = Record<string, Uint8Array>;

/** Распаковать нужное; want видит имя и распакованный размер. */
export function unzip(file: Uint8Array, want: (name: string, size: number) => boolean): Files {
  let total = 0;
  return unzipSync(file, {
    filter: ({ name, originalSize }: { name: string; originalSize: number }) => {
      if (!want(name, originalSize)) return false;
      if ((total += originalSize) > ROOM) throw new Error(TOO_BIG);
      return true;
    },
  }) as Files;
}

/** Собрать проверенное обратно, без сжатия: библиотеки документов берут только архив, а сами объём не считают. */
export const pack = (files: Files): ArrayBuffer => zipSync(files, { level: 0 }).buffer as ArrayBuffer;

/** Сколько в разметке тегов: каждый библиотека держит отдельным объектом, и памяти они просят больше, чем сам текст. */
export function tags(files: Files): number {
  let n = 0;
  for (const [name, body] of Object.entries(files)) if (/\.(xml|rels)$/i.test(name)) for (let at = -1; (at = body.indexOf(60, at + 1)) >= 0; ) n++;
  return n;
}
