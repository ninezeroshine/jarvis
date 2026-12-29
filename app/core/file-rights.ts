// Право открыть файл вне папок проектов: его даёт разговор. Реплика владельца, ответ и отчёт агента — полным путём в тексте;
// приложенный файл (show_files) и файл успешного шага — самим путём. Вывод команд и инструментов, отклонённый, упавший и
// незаконченный шаг права не дают. Можно ли показать файл вообще (ключи, служебные места), решает core/viewer.ts —
// право этого не отменяет. Правила словами — docs/boundaries/security.md, раздел «Просмотр файлов».
import path from "node:path";
import { toNativePath } from "./commands.ts";
import { insideDir, paths } from "./paths.ts";
import type { RunItem, ShownFile } from "./run-types.ts";

export interface FileRights {
  /** Дано ли право на этот полный путь. */
  allows(abs: string): boolean;
  /** Файл, приложенный к ответу по этому пути: последняя запись о нём. */
  shown(abs: string): ShownFile | undefined;
}

const lower = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
const flat = (s: string) => lower(s.replace(/[\\/]+/g, "/"));

/** «/c/…» и «~/…» посреди чужого пути — его часть, а «C:/…» начинается и сразу за чертой: file:///C:/… */
const AFTER_PATH = /[\p{L}\p{N}_.\-~:/]$/u;
const AFTER_WORD = /[\p{L}\p{N}]$/u;
const CLOSING: Record<string, string> = { '"': '"', "'": "'", "`": "`", "«": "»", "“": "”", "<": ">" };
/** Строка файла после пути: «:42», «:42-50», «#L42». */
const LINE = /^(?::\d{1,7}(?:[:–-]\d+)*|#l\d{1,7}(?:-l?\d+)?)/i;
/** Путь кончился: конец, пробел, кавычка или скобка, за знаком препинания — только они же или следующий путь. */
const ENDED = /^(?:$|[\s"'`»”<>|)\]}*]|[.,;:!?…]+(?:$|[\s"'`»”<>|)\]}*])|[,;](?=[a-z]:\/|~\/|\/))/i;

/**
 * Назван ли путь в тексте целиком. Кусок чужого имени не считается: «отчёт.pdf.bak» не называет «отчёт.pdf». Путь сразу
 * за открывающей кавычкой сверяется со всем, что в кавычках: пробел в имени там путь не кончает.
 */
function named(text: string, form: string, after: RegExp): boolean {
  for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + 1)) {
    if (after.test(text.slice(Math.max(0, at - 2), at))) continue;
    const rest = text.slice(at + form.length, at + form.length + 400);
    const tail = rest.replace(LINE, "");
    const close = CLOSING[text[at - 1] ?? ""];
    const line = tail.split("\n", 1)[0]!;
    if (close && line.includes(close)) {
      if (tail.startsWith(close)) return true;
    } else if (ENDED.test(tail)) return true;
  }
  return false;
}

/** «%20» в ссылках: текст с раскрытыми кодами; нечего раскрывать — null. */
function decoded(text: string): string | null {
  if (!/%[0-9a-f]{2}/i.test(text)) return null;
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
}

/** Права из ленты одного запуска; cwd — от неё шаги называют файлы коротко. */
export function fileRights(items: readonly RunItem[], cwd: string): FileRights {
  const texts: string[] = [];
  const exact = new Set<string>();
  const shown = new Map<string, ShownFile>();
  const say = (s: string) => {
    texts.push(flat(s));
    const d = decoded(s);
    if (d) texts.push(flat(d));
  };
  for (const it of items) {
    if (it.k === "user" || it.k === "text" || it.k === "report") say(it.text);
    else if (it.k === "plan") say(it.plan);
    else if (it.k === "tool" && it.status === "ok" && it.file) exact.add(lower(path.resolve(cwd, toNativePath(it.file))));
    if (it.k === "files" || it.k === "report") for (const f of it.files ?? []) shown.set(lower(f.path), f);
  }
  return {
    allows: (abs) => {
      const key = lower(abs);
      if (exact.has(key) || shown.has(key)) return true;
      const full = flat(abs);
      const short = [...(process.platform === "win32" ? [`/${full[0]}${full.slice(2)}`] : []), ...(insideDir(abs, paths.home) ? [`~/${flat(path.relative(paths.home, abs))}`] : [])];
      return texts.some((t) => named(t, full, AFTER_WORD) || short.some((f) => named(t, f, AFTER_PATH)));
    },
    shown: (abs) => shown.get(lower(abs)),
  };
}
