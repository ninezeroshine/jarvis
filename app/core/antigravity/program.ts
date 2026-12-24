// Программа Antigravity CLI (agy): как ядро её находит, запускает и снимает. Общее место для всех, кто с ней работает, —
// консультанта (core/consultants/neon) и движка исполнителя (core/engines/antigravity). Про вопросы, протоколы и
// проекты этот файл не знает: он получает готовую командную строку, рабочую папку и окружение.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { cliEnv, onPath } from "../env.ts";

/**
 * Имя программы, а не путь к файлу: что такое agy, решает PATH в момент вызова. Первым там может стоять обёртка
 * agy.cmd, поэтому запуск идёт через командный процессор — без него Node находит только .exe.
 */
export const PROGRAM = "agy";
/** Хвост stdout одноразового вызова, который держим в памяти: итог идёт последним. */
const MAX_OUT = 8 * 1024 * 1024;

export interface ProgramDeps {
  /** Подмены для проверок: настоящий agy из core/check.ts не запускается. */
  spawn?: (line: string, options: SpawnOptions) => ChildProcess;
  killTree?: (pid: number) => void;
  env?: () => Record<string, string>;
}

/**
 * Значение переменной окружения в командной строке. Так в неё попадает путь: сама строка остаётся из констант,
 * а путь командный процессор подставляет внутрь кавычек, где пробелы, скобки и & — обычные знаки.
 * Путь со знаком % или кавычкой так передать нельзя: вызывающий отказывает до запуска.
 */
export const envRef = (name: string) => (process.platform === "win32" ? `"%${name}%"` : `"$${name}"`);
export const badForEnvRef = (value: string) => /[%"]/.test(value);

/** Окружение программы: белый список. PYTHONIOENCODING — для обёртки на Python, если в PATH стоит она: её сообщения об ошибках приходят в UTF-8, а не в кодировке консоли. */
export function programEnv(d: ProgramDeps): Record<string, string> {
  return { ...(d.env ? d.env() : cliEnv()), PYTHONIOENCODING: "utf-8" };
}

/** Готова ли программа к вызову: её имя есть в PATH дочернего окружения. Процесс не запускается. */
export function programReady(d: ProgramDeps): { ok: true } | { ok: false; error: string } {
  if (onPath(PROGRAM, programEnv(d))) return { ok: true };
  return { ok: false, error: `Программа ${PROGRAM} (Antigravity CLI) не найдена в PATH ядра. Владельцу: установить её или, если она уже стоит, перезапустить ядро из окна, где команда ${PROGRAM} работает.` };
}

/**
 * Почему программа отказала — по её словам: нет входа, не обслуживается регион или план. null — причина незнакома.
 * Тексты на живой ошибке не сверены, поэтому рядом с причиной вызывающий всегда показывает сами слова программы.
 */
export function troubleOf(words: string): { code: "auth" | "region"; text: string } | null {
  if (/authentication required|not (?:logged|signed) in|unauthenticated/i.test(words))
    return { code: "auth", text: `Antigravity CLI не вошёл в аккаунт Google. Владельцу: запустить ${PROGRAM} в терминале и войти — ядро вход не выполняет.` };
  const no = "(?:not |n't |un)(?:currently )?(?:supported|available|eligible)";
  const place = "\\b(?:region|country|location)\\b";
  if (new RegExp(`${place}.{0,60}${no}|${no}.{0,60}${place}|ineligible|not eligible`, "i").test(words))
    return { code: "region", text: `Google отказал по региону или праву аккаунта на программу. Владельцу: проверить в терминале, что ${PROGRAM} отвечает на простой вопрос.` };
  return null;
}

/** Конец чужого текста одной строкой: слова программы рядом с причиной сбоя. */
export const lastWords = (s: string) => s.replace(/\s+/g, " ").trim().slice(-240);

/** Программа вышла, не доделав работу: известная причина или код выхода, и всегда — её слова. */
export function exitText(code: number | null, stderr: string): string {
  const said = lastWords(stderr);
  return `${troubleOf(stderr)?.text ?? `Программа ${PROGRAM} завершилась посреди работы (код выхода ${code ?? "нет"}).`}${said ? ` Её слова: ${said}` : ""}`;
}

/** Под командным процессором живёт сама программа (и её обёртка, если она есть): снимается всё дерево. */
export function killTree(d: ProgramDeps, pid: number) {
  if (d.killTree) return d.killTree(pid);
  if (process.platform !== "win32") {
    try {
      process.kill(pid);
    } catch {
      // процесс уже завершился
    }
    return;
  }
  nodeSpawn("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
}

/** Поднять программу через командный процессор. Бросает, если процесс не создать. */
export function start(d: ProgramDeps, line: string, cwd: string, env: Record<string, string>): ChildProcess {
  return (d.spawn ?? nodeSpawn)(line, { shell: true, windowsHide: true, cwd, env });
}

export interface Raw {
  code: number | null;
  out: string;
  err: string;
  timedOut: boolean;
}

/**
 * Служебная команда программы (список моделей, остаток лимита): без входа, модель не вызывается. Рабочая папка — одна
 * постоянная пустая папка во временной: папку на каждый вызов Windows не даёт удалить сразу после выхода процесса
 * (проба 2026-11-28: EBUSY), и такие папки копились бы.
 */
export function service(d: ProgramDeps, line: string, timeoutMs = 45e3): Promise<Raw> {
  const cwd = path.join(os.tmpdir(), "jarvis-agy");
  fs.mkdirSync(cwd, { recursive: true });
  return run(d, line, cwd, programEnv(d), "", timeoutMs);
}

/** Одноразовый вызов: stdin — текст на вход (пусто — программе на вход ничего не нужно), по таймауту снимается всё дерево. */
export function run(d: ProgramDeps, line: string, cwd: string, env: Record<string, string>, stdin: string, timeoutMs: number): Promise<Raw> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let timedOut = false;
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out, err, timedOut });
    };
    let child: ChildProcess;
    try {
      child = start(d, line, cwd, env);
    } catch {
      return finish(null);
    }
    const outText = new StringDecoder("utf8");
    const errText = new StringDecoder("utf8");
    child.stdout?.on("data", (b: Buffer) => {
      out += outText.write(b);
      if (out.length > MAX_OUT) out = out.slice(-MAX_OUT);
    });
    child.stderr?.on("data", (b: Buffer) => {
      if (err.length < 64 * 1024) err += errText.write(b);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
    timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(d, child.pid);
      // close после снятия обычно приходит сам; если нет — не ждём его вечно
      setTimeout(() => finish(null), 5000).unref();
    }, timeoutMs);
    // Программа могла завершиться, не дочитав вход: ошибка записи в закрытый stdin не должна ронять ядро
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(stdin, "utf8");
  });
}
