// Текст для просмотрщика файлов: пути в ответах агента, чем файл назвать, строки кода с подсветкой, таблица из CSV. Без DOM.
import type { DiskFile, ViewKind } from "../../../core/view-rules.ts";

/** Что это за файл для человека: от этого значок, слово в карточке и то, чем путь стоит в тексте, — чипом или ссылкой. */
export type FileLook = "image" | "video" | "audio" | "pdf" | "page" | "model" | "doc" | "sheet" | "archive" | "code" | "other";
const BY_KIND: Record<ViewKind, FileLook> = {
  image: "image", svg: "image", video: "video", audio: "audio", pdf: "pdf", html: "page", markdown: "code", csv: "code", json: "code", text: "code", other: "other",
};
/** Модели — по имени: файл модели бывает и текстом. Остальное ядро видом не называет. */
const MODEL = /^(stl|glb|gltf|3mf|obj|ply|step|stp|fbx)$/;
const BY_EXT: Record<string, FileLook> = {
  docx: "doc", doc: "doc", odt: "doc", rtf: "doc", epub: "doc", pptx: "doc", ppt: "doc", odp: "doc", xlsx: "sheet", xls: "sheet", ods: "sheet",
  zip: "archive", rar: "archive", "7z": "archive", gz: "archive", tar: "archive",
};
const WORDS: Record<FileLook, string> = {
  image: "картинка", video: "видео", audio: "звук", pdf: "PDF", page: "страница", model: "3D-модель", doc: "документ", sheet: "таблица", archive: "архив", code: "текст", other: "файл",
};
const KIND_WORD: Partial<Record<ViewKind, string>> = { svg: "SVG", markdown: "Markdown", csv: "таблица", json: "JSON" };

type Named = Pick<DiskFile, "name" | "kind">;
export const extOf = (name: string) => (name.includes(".") ? name.split(".").at(-1)!.toLowerCase() : "");
export function lookOf(f: Named): FileLook {
  const ext = extOf(f.name);
  if (MODEL.test(ext)) return "model";
  return f.kind === "other" ? (BY_EXT[ext] ?? "other") : BY_KIND[f.kind];
}
/** Вид файла словом: «видео», «3D-модель», «файл psd». */
export function kindWord(f: Named): string {
  const look = lookOf(f);
  if (look === "other") return extOf(f.name) ? `файл ${extOf(f.name)}` : WORDS.other;
  return (look !== "model" && KIND_WORD[f.kind]) || WORDS[look];
}

const LINE = String.raw`(?::\d{1,7}(?:[:–-]\d+)*|#L\d{1,7}(?:-L?\d+)?)?`;
const EXT = String.raw`\.[A-Za-z][A-Za-z0-9]{0,9}`;
const WORD = String.raw`[\p{L}\p{N}_.@()+~-]`;
/**
 * Путь в обычном тексте: с диском, от ~ или хотя бы с одной папкой, и обязательно с расширением — «и/или» путём не станет.
 * Имени длиннее 255 знаков не бывает; без этого предела линия из тысяч «+» или «~» искалась бы заново от каждого знака.
 */
const IN_TEXT = new RegExp(String.raw`(?<![\p{L}\p{N}_/\\:.@-])(?:[A-Za-z]:[\\/]|~[\\/]|/[a-z]/)?(?:${WORD}{1,255}[\\/])+${WORD}{0,255}?${EXT}${LINE}(?![\p{L}\p{N}_/\\])`, "gu");

/** Куски обычного текста: пути отдельно от остального. */
export function splitPaths(text: string): { text: string; path: boolean }[] {
  const out: { text: string; path: boolean }[] = [];
  let at = 0;
  for (const m of text.matchAll(IN_TEXT)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index), path: false });
    out.push({ text: m[0], path: true });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at), path: false });
  return out;
}

/** Строка в `обратных кавычках` похожа на путь к файлу: имя с расширением, пробелы можно. Есть ли такой файл, скажет ядро. */
export function codePath(code: string): string | null {
  const s = code.trim();
  if (s.length > 400 || /[\n"<>|*?]/.test(s) || /^[a-z][a-z+.-]+:\/\//i.test(s)) return null;
  return new RegExp(`${EXT}${LINE}$`).test(s) || /[\\/][^\\/\s]+$/.test(s) ? s : null;
}

/** Адрес ссылки или картинки Markdown, если это файл, а не страница: %20 раскрыт. */
export function hrefPath(href: string): string | null {
  // Схема — от двух букв: одна буква с двоеточием — это диск
  if (!href || /^(#|\/\/|(?!file:)[a-z][a-z+.-]+:)/i.test(href)) return null;
  if (/^file:/i.test(href)) return href;
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

export const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Разметка подсветки по строкам: раскраска, которая тянется через строки (комментарий), закрывается и открывается заново. */
export function htmlLines(html: string): string[] {
  const open: string[] = [];
  return html.split("\n").map((line) => {
    const head = open.join("");
    for (const m of line.matchAll(/<span[^>]*>|<\/span>/g)) {
      if (m[0] === "</span>") open.pop();
      else open.push(m[0]);
    }
    return head + line + "</span>".repeat(open.length);
  });
}

/** Таблица из CSV или TSV: кавычки, переводы строк внутри них, разделитель — тот, которого больше в первой строке. */
export function parseCsv(text: string): string[][] {
  const first = text.slice(0, text.search(/\r?\n|$/)).replace(/"[^"]*"/g, "");
  const sep = [",", ";", "\t", "|"].map((c) => [c, first.split(c).length] as const).sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const endCell = () => {
    row.push(cell);
    cell = "";
  };
  const endRow = () => {
    endCell();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === sep) endCell();
    else if (c === "\n") endRow();
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) endRow();
  return rows;
}

/** Строка файла, с которой начинается правка куска диффа lines[at]: окружение перед ней пропущено. Новый файл и «@@ @@» — без строки. */
export function hunkLine(lines: readonly string[], at: number): number | undefined {
  const m = /^@@ -\d+(?:,(\d+))? \+(\d+)/.exec(lines[at] ?? "");
  if (!m || m[1] === "0") return undefined;
  let n = Number(m[2]);
  for (let i = at + 1; lines[i]?.startsWith(" "); i++) n++;
  return Math.max(1, n);
}
/** Строка первой правки диффа. */
export function diffLine(text: string | undefined): number | undefined {
  const lines = text?.split("\n") ?? [];
  return hunkLine(lines, lines.findIndex((l) => l.startsWith("@@")));
}

const LANG: Record<string, string> = {
  mjs: "javascript", cjs: "javascript", mts: "typescript", cts: "typescript", ps1: "powershell", psm1: "powershell", vue: "xml", svelte: "xml", astro: "xml", svg: "xml",
  toml: "ini", conf: "ini", cfg: "ini", env: "ini", jsonl: "json", jsonc: "json", json5: "json", h: "c", hpp: "cpp", ino: "cpp", kt: "kotlin", yml: "yaml", bat: "dos", cmd: "dos", sh: "bash",
};
/** Имя языка для подсветки по имени файла; незнакомое расширение подсветка сверит сама. */
export function langOf(name: string): string {
  const base = name.split(/[\\/]/).at(-1)!.toLowerCase();
  if (base === "dockerfile" || base === "makefile") return base;
  const ext = base.includes(".") ? base.split(".").at(-1)! : "";
  return LANG[ext] ?? ext;
}
