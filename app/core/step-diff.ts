// Правка файла в ленте: сколько строк добавлено и убрано и само «было — стало». Источник — структурный ответ
// инструмента (structuredPatch у Claude Code, unified diff у Codex, тексты «до» и «после» у Antigravity), а у карточки
// разрешения, где правки ещё не было, — вход инструмента и файл на диске.
import fs from "node:fs";
import path from "node:path";
import { fileDiff } from "./drafts.ts";
import { redact } from "./redact.ts";

export interface StepDiff {
  add: number;
  del: number;
  /** Строки диффа с заголовками «@@»; у правки нескольких файлов — с заголовком файла. Нет поля — текст в журнале не хранится. */
  text?: string;
  /** Текст обрезан по DIFF_MAX: целиком его отдаёт полный шаг (readStep в core/transcript.ts). */
  cut?: true;
}

/** Знаков диффа у шага в ленте и журнале: обычная правка помещается целиком, переписанный файл — началом. */
export const DIFF_MAX = 6000;
/** Файл больше этого для карточки разрешения с диска не читается: дифф строится по входу инструмента. */
const FILE_MAX = 512 * 1024;
/** Строк «до» и «после» вместе: дальше построчное сравнение заметно держит ядро. */
const LINES_MAX = 6000;

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Файл шага — для просмотра по клику: путь, как его назвал агент (в target ленты только два последних имени), и строка, с
 * которой он читал. Удалённый файл, несколько путей одной строкой (правка Codex) и путь под маскировкой не открываются.
 */
export function stepFile(name: string, input: Raw | undefined): { file?: string; line?: number } {
  const file = str(input?.file_path) || str(input?.notebook_path);
  if (!file || file.length > 1000 || /[\r\n]|, /.test(file) || name === "CodexDeleteFile" || redact(file) !== file) return {};
  const line = name === "Read" ? Number(input?.offset) : 0;
  return { file, ...(Number.isInteger(line) && line > 1 ? { line } : {}) };
}

/** Счёт строк и маскировка — по всему тексту, обрезка — последней: значение на границе маскировка уже не узнала бы. */
export function stepDiff(text: string, max = DIFF_MAX, mask: (s: string) => string = redact): StepDiff | null {
  let add = 0;
  let del = 0;
  // Заголовки файла (--- и +++) стоят только перед первым «@@» своего файла: в теле такая строка — сама правка
  let body = false;
  for (const l of text.split("\n")) {
    if (l.startsWith("@@")) body = true;
    else if (l.startsWith("=== ")) body = false;
    else if (body && l.startsWith("+")) add++;
    else if (body && l.startsWith("-")) del++;
  }
  if (!add && !del) return null;
  const clean = mask(text);
  return clean.length > max ? { add, del, text: clean.slice(0, max).replace(/\n[^\n]*$/, ""), cut: true } : { add, del, text: clean };
}

const hunks = (patch: unknown): string =>
  (Array.isArray(patch) ? patch : [])
    .map(obj)
    .filter((h): h is Raw => !!h && Array.isArray(h.lines))
    .map((h) => `@@ -${Number(h.oldStart) || 0},${Number(h.oldLines) || 0} +${Number(h.newStart) || 0},${Number(h.newLines) || 0} @@\n${(h.lines as unknown[]).map(str).join("\n")}`)
    .join("\n");

const created = (content: string): string => {
  const lines = content.replace(/\r?\n$/, "").split(/\r?\n/);
  return `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}`;
};

/** Было — стало без заголовков файла: путь лента пишет в строке шага. */
const between = (before: string | null, after: string): string => fileDiff({ path: "", before, after }).text.split("\n").slice(2).join("\n");

/**
 * Текст диффа из структурного ответа инструмента (tool_use_result в потоке, toolUseResult в транскрипте). Движки со своим
 * протоколом кладут туда же files: путь и готовый unified diff либо тексты «до» и «после». null — это не правка файла.
 */
export function resultPatch(result: unknown): string | null {
  const r = obj(result);
  if (!r) return null;
  if (Array.isArray(r.files)) {
    const parts = r.files.map(obj).flatMap((f) => {
      if (!f) return [];
      const text = typeof f.diff === "string" ? f.diff : typeof f.after === "string" ? sized(typeof f.before === "string" ? f.before : null, f.after) : "";
      // Новый и удалённый файл Codex отдаёт содержимым без «@@»: заголовок нужен счёту и виду
      const sign = f.kind === "delete" ? "-" : f.kind === "add" ? "+" : "";
      const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
      const body = !text || /^@@/m.test(text) ? text : `@@ @@\n${lines.map((l) => sign + l).join("\n")}`;
      return body ? [{ path: str(f.path), body }] : [];
    });
    return parts.length ? parts.map((p) => (parts.length > 1 ? `=== ${p.path}\n${p.body}` : p.body)).join("\n") : null;
  }
  const patch = hunks(r.structuredPatch);
  if (patch) return patch;
  return r.type === "create" && typeof r.content === "string" && r.content ? created(r.content) : null;
}

const count = (s: string) => s.split("\n").length;
const sized = (before: string | null, after: string): string => {
  if (before === null || before === "") return after ? created(after) : "";
  // Слишком большое построчно не сравнивается: видно, что убрано и что пришло
  if (count(before) + count(after) > LINES_MAX) return `@@ @@\n${before.split("\n").map((l) => `-${l}`).join("\n")}\n${after.split("\n").map((l) => `+${l}`).join("\n")}`;
  return between(before, after);
};

/**
 * Правка, которую просят разрешить: файла она ещё не коснулась. С файлом на диске видны номера строк и окружение; не
 * прочитался или фрагмента в нём нет — дифф по самому входу. closed — путь, который ядро не читает (секреты): диффа нет.
 */
export function proposedDiff(name: string, input: Raw, cwd: string, closed: (abs: string) => boolean): StepDiff | null {
  const file = str(input.file_path);
  if (!file || !/^(Edit|Write|MultiEdit)$/.test(name)) return null;
  const abs = path.resolve(cwd, file);
  if (closed(abs)) return null;
  let before: string | null = null;
  try {
    const st = fs.statSync(abs);
    if (st.isFile() && st.size <= FILE_MAX) before = fs.readFileSync(abs, "utf8").replaceAll("\r\n", "\n");
  } catch {
    // файла ещё нет или он не читается
  }
  const lf = (v: unknown) => str(v).replaceAll("\r\n", "\n");
  if (name === "Write") return stepDiff(sized(before, lf(input.content)));
  const edits = name === "MultiEdit" && Array.isArray(input.edits) ? input.edits.map(obj).filter((e): e is Raw => !!e) : [input];
  let after = before;
  for (const e of edits) {
    const old = lf(e.old_string);
    if (after === null || !old || !after.includes(old)) {
      after = null;
      break;
    }
    // Замена — функцией: «$&» в новом тексте иначе раскрылось бы как шаблон
    after = e.replace_all === true ? after.replaceAll(old, () => lf(e.new_string)) : after.replace(old, () => lf(e.new_string));
  }
  return stepDiff(after !== null ? sized(before, after) : edits.map((e) => sized(lf(e.old_string), lf(e.new_string))).filter(Boolean).join("\n"));
}
