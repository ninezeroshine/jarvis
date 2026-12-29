// Память ведущего на программе без своих правил проекта (traits.projectRules: false — Antigravity, Codex). Claude Code
// сам читает agent/CLAUDE.md с @-вставками и правит файл только после чтения; другой программе ядро кладёт те же правила
// в системную приписку (leadRules), а страницы памяти она меняет одним путём — инструментом memory со сверкой отпечатка
// страницы. Прямая запись такого ведущего в agent/ — отказ (memoryWrite в core/policy.ts).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { writeAtomic } from "../files.ts";
import { insideDir } from "../paths.ts";
import { isSecretPath } from "../policy.ts";
import { maskVault } from "../redact.ts";
import { defineTool, done, no, type JarvisTool, type LeadCtx, type Shape } from "./types.ts";

/** Сколько знаков страницы отдаёт read: длиннее — начало и слова, что страница обрезана (отпечаток — всей страницы). */
export const MEMORY_READ_MAX = 60_000;
/** Глубина @-вставок в правилах, как у Claude Code. */
const INCLUDE_DEPTH = 5;

/** Отпечаток страницы: по нему replace узнаёт, что страницу не меняли после чтения. */
export const pageMark = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * Правила ведущего: agent/CLAUDE.md, где строка «@файл» заменена текстом файла (путь — от файла со вставкой, глубина до
 * INCLUDE_DEPTH, файл вне папки памяти и секреты не вставляются). Нет файла — пустая строка.
 * ponytail: вставкой считается только строка целиком из «@путь» — так пишет agent/CLAUDE.md; @ посреди текста Claude Code
 * тоже раскрывает, понадобится — разбор по словам вне блоков кода.
 * used — каждый взятый файл и тот, что его вставил: этим «Что знает разговор» показывает набор ведущего.
 */
export function leadRules(agentDir: string, used?: (file: string, via: string | null) => void): string {
  const root = path.resolve(agentDir);
  const expand = (file: string, depth: number, seen: Set<string>, via: string | null = null): string => {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return "";
    }
    used?.(file, via);
    return text
      .split(/\r?\n/)
      .map((line) => {
        const m = /^@(\S+)\s*$/.exec(line.trim());
        if (!m || depth >= INCLUDE_DEPTH) return line;
        const inc = path.resolve(path.dirname(file), m[1]!);
        if (seen.has(inc) || !insideDir(inc, root) || isSecretPath(inc) || !fs.existsSync(inc)) return line;
        return expand(inc, depth + 1, new Set([...seen, inc]), file).trimEnd();
      })
      .join("\n");
  };
  const main = path.join(root, "CLAUDE.md");
  return maskVault(expand(main, 0, new Set([main])));
}

/** Приписка с правилами для программы без своих правил проекта: правила целиком и как с ними работать здесь. */
export function leadRulesNote(agentDir: string): string {
  const rules = leadRules(agentDir).trim();
  if (!rules) return "";
  return (
    "\n\n# Правила ведущего (agent/CLAUDE.md)\n" +
    "Ниже — правила из agent/CLAUDE.md с подставленными @-вставками, какими они были в начале разговора. Они действуют, как если бы ты прочитал файл сам. " +
    "Где они называют Write, Edit или Read для файлов памяти, используй инструмент memory ядра: прямая запись в agent/ на этой программе закрыта.\n\n" +
    rules
  );
}

/** Страница памяти по имени из вызова: путь внутри папки памяти, файл .md. Иначе — текст отказа. */
function pageOf(agentDir: string, raw: string): { file: string; rel: string } | string {
  const root = path.resolve(agentDir);
  const name = raw.trim().replace(/\\/g, "/").replace(/^\.?\/?agent\//, "");
  if (!name) return "Назови страницу: путь от папки памяти, например projects/jarvis.md.";
  const file = path.resolve(root, name);
  if (!insideDir(file, root) || file === root) return `Страница «${raw.slice(0, 120)}» — вне папки памяти agent/.`;
  if (!/\.md$/i.test(file)) return "Память — страницы Markdown (.md): другие файлы инструмент не меняет.";
  if (isSecretPath(file)) return "Этот файл содержит ключи или секреты — работать с ним нельзя.";
  return { file, rel: path.relative(root, file).replace(/\\/g, "/") };
}

/** Страницы, которые собирает ядро, а не ведущий: их правила памяти руками не правят. */
export const kernelPage = (rel: string) => /^INDEX\.md$/i.test(rel) || /^archive\//i.test(rel);

const read = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

const SHAPE = {
  op: z.enum(["read", "append", "replace"]).describe("read — страница и её отпечаток; append — дописать текст в конец (страницы нет — создать); replace — заменить фрагмент old на new"),
  page: z.string().min(1).max(300).describe("путь страницы от папки памяти agent/: TASKS.md, projects/<slug>.md, threads/<id>.md, journal/ГГГГ-ММ.md"),
  text: z.string().max(40_000).optional().describe("append: что дописать"),
  old: z.string().max(40_000).optional().describe("replace: фрагмент, который заменить, дословно; на странице он должен встречаться ровно один раз"),
  new: z.string().max(40_000).optional().describe("replace: чем заменить"),
  mark: z.string().max(64).optional().describe("отпечаток страницы из последнего read: обязателен для replace, для append — по желанию"),
};

/**
 * Инструмент memory. Запись атомарная; replace и append с отпечатком проверяют, что страницу не меняли после чтения:
 * устаревший отпечаток — отказ без записи. Секреты и пути вне agent/ — отказ, страницы ядра (INDEX.md, archive/) — только чтение.
 */
export const memoryTool = defineTool<typeof SHAPE, LeadCtx>({
  name: "memory",
  description:
    "Память Jarvis в agent/: прочитать страницу (read), дописать в конец (append) или заменить фрагмент (replace). read возвращает отпечаток страницы — его передай в mark при replace: если страницу кто-то изменил после твоего чтения, ядро откажет без записи, и ты перечитаешь. INDEX.md и archive/ собирает ядро — их только читай. Другого способа менять файлы agent/ у тебя нет.",
  shape: SHAPE,
  scope: "lead",
  morning: true,
  run: async (a, { host }) => {
    const dir = host.d.agentDir;
    if (!dir) return no("Папка памяти не задана: память недоступна.");
    if (!fs.existsSync(dir)) return no(`Папки памяти ${dir} нет на месте: её перенесли или отключили диск. Новую ядро не заводит — скажи об этом владельцу.`);
    const p = pageOf(dir, a.page);
    if (typeof p === "string") return no(p);
    const now = read(p.file);
    if (a.op === "read") {
      if (now === null) return done(`Страницы ${p.rel} нет. append создаст её.`);
      const cut = now.length > MEMORY_READ_MAX;
      return done(`Страница ${p.rel} · отпечаток ${pageMark(now)} · ${now.split("\n").length} строк${cut ? ` · показано ${MEMORY_READ_MAX} знаков из ${now.length}` : ""}\n\n${cut ? now.slice(0, MEMORY_READ_MAX) : now}`);
    }
    if (kernelPage(p.rel)) return no(`${p.rel} собирает ядро: эту страницу только читают. Пиши в свою страницу проекта, TASKS.md или нить разговора.`);
    // Модель шлёт \n, а страница на свежем клоне Windows бывает в CRLF: текст приводится к переводам строк самой страницы
    const eol = now?.includes("\r\n") ? "\r\n" : "\n";
    const lined = (text: string) => text.replace(/\r?\n/g, eol);
    const stale = (mark: string) => (now === null || pageMark(now) !== mark.trim() ? `Отпечаток ${mark.trim().slice(0, 20)} устарел: страницу ${p.rel} изменили после твоего чтения${now === null ? " (её больше нет)" : ""}. Ничего не записано — прочитай её заново (op: read) и повтори с новым отпечатком.` : null);
    if (a.op === "append") {
      // Значения хранилища в память не попадают (правило security): маскировка до записи
      const text = lined(maskVault(a.text ?? ""));
      if (!text.trim()) return no("Для append нужен текст в text.");
      if (a.mark) {
        const why = stale(a.mark);
        if (why) return no(why);
      }
      const base = now ?? "";
      const next = `${base}${base && !base.endsWith("\n") ? eol : ""}${text}${text.endsWith("\n") ? "" : eol}`;
      fs.mkdirSync(path.dirname(p.file), { recursive: true });
      writeAtomic(p.file, next);
      return done(`${now === null ? "Создана страница" : "Дописано в"} ${p.rel} · новый отпечаток ${pageMark(next)}`);
    }
    if (now === null) return no(`Страницы ${p.rel} нет: заменять нечего. append создаст её.`);
    if (!a.mark) return no("Для replace нужен отпечаток страницы из read в поле mark.");
    const why = stale(a.mark);
    if (why) return no(why);
    if (!a.old) return no("Для replace нужен фрагмент old — дословно, как на странице.");
    // Страница со смешанными переводами строк: фрагмент, который есть дословно, берётся как есть
    const old = now.includes(a.old) ? a.old : lined(a.old);
    const at = now.indexOf(old);
    if (at < 0) return no(`Фрагмента old на странице ${p.rel} нет: сверь его с текстом из read дословно.`);
    if (now.indexOf(old, at + 1) >= 0) return no(`Фрагмент old встречается на странице ${p.rel} больше одного раза: возьми его длиннее, чтобы он был единственным.`);
    const next = now.slice(0, at) + lined(maskVault(a.new ?? "")) + now.slice(at + old.length);
    writeAtomic(p.file, next);
    return done(`Заменено на странице ${p.rel} · новый отпечаток ${pageMark(next)}`);
  },
}) as unknown as JarvisTool<Shape, LeadCtx>;
