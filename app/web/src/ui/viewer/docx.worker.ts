import mammoth from "mammoth";
import { TOO_BIG } from "./limits.ts";
import { answer } from "./worker.ts";
import { pack, tags, unzip } from "./zip.ts";

// Название документа — стиль, которого mammoth сам за заголовок не считает
const styleMap = ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => h2:fresh"];
/** Каждый тег mammoth держит объектом: миллион их — полгигабайта и книга на полторы тысячи страниц. */
const TAGS = 1e6;

answer(async (file: ArrayBuffer) => {
  // Вложенные файлы и шрифты на экран не идут
  const files = unzip(new Uint8Array(file), (name) => !/^word\/(embeddings|fonts)\//i.test(name));
  if (tags(files) > TAGS) throw new Error(TOO_BIG);
  return { ok: (await mammoth.convertToHtml({ arrayBuffer: pack(files) }, { styleMap })).value };
});
