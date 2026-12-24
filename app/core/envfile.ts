// Одна строка «ИМЯ=значение» в .env проекта: поставить, прочитать, убрать. Чистые функции над текстом —
// BOM, переводы строк CRLF и чужие строки файла остаются как были. И проверка, что файл не уедет в git.
import fs from "node:fs";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { fail } from "./errors.ts";

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
/** Имя файла выдачи: только .env или .env.<что-то> в корне проекта, без путей. */
export const ENV_FILE = /^\.env(\.[A-Za-z0-9_-]+)*$/;
/** Значение без кавычек — только из этих символов, иначе в одинарных кавычках (без подстановок $ и \). */
const BARE = /^[A-Za-z0-9_\-.:/+=@,~]*$/;

/** Почему значение нельзя записать строкой .env; null — можно. Текст ошибки значение не содержит. */
export function badValue(v: string): string | null {
  if (!v) return "Пустое значение";
  if (v.length > 8192) return "Значение длиннее 8192 символов";
  if (/[\r\n\0]/.test(v)) return "Значение с переводом строки в .env не записывается";
  if (v.includes("'")) return "Значение с одинарной кавычкой в первой версии не поддерживается";
  // Next.js и Vite разворачивают $ИМЯ в .env (dotenv-expand) и в кавычках тоже; буквальный $ у них — только \$,
  // а \$ другие читатели .env (python-dotenv, docker) оставят с обратным слэшем. Честнее отказать.
  if (v.includes("$")) return "Значение со знаком $ не записываю: Next.js и Vite подставили бы вместо $… другую переменную, а экранирование \\$ испортило бы значение для других программ";
  return null;
}

/**
 * Текст .env или null, если файла нет. Файл не в UTF-8 (UTF-16, cp1251) прочитался бы с символами замены,
 * и запись испортила бы его целиком — тогда отказ с понятной причиной.
 */
export function readEnvText(abs: string): string | null {
  if (!fs.existsSync(abs)) return null;
  const text = fs.readFileSync(abs, "utf8");
  if (text.includes("�") || text.includes("\0"))
    throw fail(`Файл ${path.basename(abs)} не в кодировке UTF-8 (похоже на UTF-16 или cp1251) — не трогаю, чтобы не испортить. Пересохрани его в UTF-8.`, 409);
  return text;
}

const lineRe = (name: string) => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);

function split(text: string): { bom: string; eol: string; lines: string[]; endsWithEol: boolean } {
  const bom = text.startsWith("﻿") ? "﻿" : "";
  const body = bom ? text.slice(1) : text;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const endsWithEol = body.endsWith("\n");
  const lines = body === "" ? [] : body.replace(/\r?\n$/, "").split(/\r?\n/);
  return { bom, eol, lines, endsWithEol };
}

function join(s: { bom: string; eol: string; lines: string[] }, keepEol: boolean): string {
  if (!s.lines.length) return s.bom;
  return s.bom + s.lines.join(s.eol) + (keepEol ? s.eol : "");
}

export function formatLine(name: string, value: string): string {
  return `${name}=${BARE.test(value) ? value : `'${value}'`}`;
}

/** Значение из правой части строки: кавычки снимаются, у голого значения отрезается комментарий « #». */
function parseValue(raw: string): string {
  const s = raw.trimStart();
  if (s.startsWith("'")) {
    const end = s.indexOf("'", 1);
    return end === -1 ? s.slice(1) : s.slice(1, end);
  }
  if (s.startsWith('"')) {
    let out = "";
    for (let i = 1; i < s.length; i++) {
      const c = s[i]!;
      if (c === "\\" && i + 1 < s.length) {
        const nx = s[++i]!;
        out += nx === "n" ? "\n" : nx;
      } else if (c === '"') break;
      else out += c;
    }
    return out;
  }
  const hash = s.search(/\s#/);
  return (hash === -1 ? s : s.slice(0, hash)).trim();
}

/** Значение переменной в тексте .env (первая строка с этим именем) или null, если строки нет. */
export function getVar(text: string, name: string): string | null {
  const re = lineRe(name);
  for (const l of split(text).lines) if (re.test(l)) return parseValue(l.slice(l.indexOf("=") + 1));
  return null;
}

/**
 * Значение начато кавычкой и на своей строке не закрыто — оно продолжается на следующих. Построчная замена сменила бы
 * только первую строку и оставила хвост прежнего значения, поэтому такую переменную меняет владелец вручную.
 */
export function multilineVar(text: string, name: string): boolean {
  const re = lineRe(name);
  return split(text).lines.some((l) => re.test(l) && /^\s*(?:'[^']*|"(?:\\.|[^"\\])*\\?)$/.test(l.slice(l.indexOf("=") + 1)));
}

/** Поставить строку: первая строка с этим именем заменяется, её дубли убираются, иначе строка дописывается в конец. */
export function setVar(text: string, name: string, value: string): string {
  const s = split(text);
  const re = lineRe(name);
  const line = formatLine(name, value);
  const at = s.lines.findIndex((l) => re.test(l));
  if (at === -1) {
    s.lines.push(line);
    return join(s, true);
  }
  // at — первая такая строка, фильтр убирает только дубли после неё, поэтому её индекс не сдвигается
  s.lines = s.lines.filter((l, i) => i === at || !re.test(l));
  s.lines[at] = line;
  return join(s, s.endsWithEol);
}

/** Убрать все строки с этим именем. */
export function removeVar(text: string, name: string): { text: string; removed: number } {
  const s = split(text);
  const re = lineRe(name);
  const before = s.lines.length;
  s.lines = s.lines.filter((l) => !re.test(l));
  return { text: join(s, s.endsWithEol), removed: before - s.lines.length };
}

/** Файл выдачи по умолчанию: .env.local, если он есть в проекте, иначе .env. */
export function defaultEnvFile(dir: string): string {
  return fs.existsSync(path.join(dir, ".env.local")) ? ".env.local" : ".env";
}

function hasGitAbove(dir: string): boolean {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(d, ".git"))) return true;
    const up = path.dirname(d);
    if (up === d) return false;
    d = up;
  }
}

/**
 * Не уедет ли файл в git. null — можно писать; иначе причина отказа. Без репозитория выше папки писать можно.
 * Любой сбой git (нет git, dubious ownership, код 128) — тоже отказ: не уверены — не пишем.
 */
export function gitProblem(dir: string, file: string): string | null {
  if (!hasGitAbove(dir)) return null;
  const git = (args: string[]) => spawnSync("git", ["-C", dir, ...args, "--", file], { windowsHide: true, timeout: 10e3 }).status;
  const tracked = git(["ls-files", "--error-unmatch"]);
  return trackedVerdict(file, tracked) ?? ignoredVerdict(file, git(["check-ignore", "-q"]));
}

/** То же без блокировки ядра: статусы списка выдач проверяются параллельно, а не по очереди синхронно. */
export async function gitProblemAsync(dir: string, file: string): Promise<string | null> {
  if (!hasGitAbove(dir)) return null;
  const git = (args: string[]) =>
    new Promise<number | null>((resolve) =>
      execFile("git", ["-C", dir, ...args, "--", file], { windowsHide: true, timeout: 10e3 }, (e) => resolve(e ? (typeof e.code === "number" ? e.code : null) : 0)),
    );
  const tracked = await git(["ls-files", "--error-unmatch"]);
  return trackedVerdict(file, tracked) ?? ignoredVerdict(file, await git(["check-ignore", "-q"]));
}

/** Код выхода `git ls-files --error-unmatch`: 0 — в git, 1 — нет, прочее — сбой. undefined — дальше проверять игнор. */
function trackedVerdict(file: string, code: number | null): string | undefined {
  if (code === 0) return `Файл ${file} уже отслеживается git — ключ попал бы в историю. Убери его из git (git rm --cached) и добавь в .gitignore.`;
  if (code !== 1) return `git не ответил, отслеживается ли ${file} — не пишу ключ вслепую.`;
  return undefined;
}

/** Код выхода `git check-ignore -q`: 0 — закрыт, 1 — нет, прочее — сбой. */
function ignoredVerdict(file: string, code: number | null): string | null {
  if (code === 0) return null;
  if (code === 1) return `Файл ${file} не закрыт .gitignore — ключ уехал бы в git. Добавь ${file} в .gitignore проекта.`;
  return `git не ответил, игнорируется ли ${file} — не пишу ключ вслепую.`;
}
