// Одноразовая копия проекта без секретов. Её, а не живую папку, читает консультант — и когда отвечает на вопрос,
// и когда предлагает правки: файлов секретов в копии нет физически, а не по обещанию чужой программы.
//
// Что попадает в копию:
// - проект под git — рабочее состояние: отслеживаемые файлы вместе с незакоммиченными правками и новые файлы,
//   не закрытые .gitignore. Список даёт «git ls-files» в папке проекта владельца — команда только читает; копирует
//   файлы само ядро. В копии git не запускается никогда: ни индекса, ни рабочего дерева, ни хуков там нет;
// - проект не под git — обход папки.
// В обоих случаях мимо идут служебные и сборочные папки, файлы секретов по имени, ссылки и соединения (они могут
// вести наружу), файлы больше предела и файлы, в тексте которых нашлось значение из хранилища ключей.
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { AGENTS_NAMES } from "./paths.ts";
import { maskVault } from "./redact.ts";
import { secretName } from "./secrets.ts";

/**
 * Папки проекта, закрытые целиком: учётные данные, история git с адресами и токенами, служебное и сборочное.
 * AGENTS_NAMES — настройки, плагины и хуки агентов (в том числе самого agy): из копии программа консультанта могла бы
 * подхватить их как свои, а хук — это запуск кода.
 */
export const CLOSED_DIRS = new Set([
  ".git", ".ssh", ".aws", ".azure", ".gnupg", ".kube", ".docker", ".claude", ".gemini", ".codex", ...AGENTS_NAMES, ".jarvis-inbox",
  ".vercel", ".netlify", ".wrangler", ".terraform",
  "node_modules", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", ".venv", "venv", "__pycache__", ".gradle",
  "dist", "build", "out", "target", "coverage",
]);

const MB = 1024 * 1024;
export const SNAPSHOT = {
  /** Записей при обходе папки без git: дальше полного списка не построить. */
  entries: 40_000,
  /** Файлов в копии. Самый большой проект владельца под git — около 3300 файлов. */
  files: 20_000,
  /** Файл больше этого в копию не идёт: модель читает текст, а не сборки и наборы данных. */
  fileBytes: 2 * MB,
  /** Вся копия. */
  bytes: 300 * MB,
  gitMs: 30e3,
} as const;

export interface Snapshot {
  dir: string;
  /** Список файлов дал git (рабочее состояние без закрытого .gitignore) или обход папки. */
  git: boolean;
  files: number;
  /** Что осталось в проекте и в копию не попало. */
  skipped: { closed: number; secrets: number; links: number; big: number; vault: number };
}

/** Пути рабочего состояния от корня проекта через «/»: отслеживаемое и новое, не закрытое .gitignore. */
function gitList(src: string, env: Record<string, string>): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      // fsmonitor выключен: перечисление файлов не должно запускать ничего, кроме самого git
      ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: src, env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }, windowsHide: true, timeout: SNAPSHOT.gitMs, maxBuffer: 64 * MB, encoding: "buffer" },
      (err, stdout) => resolve(err ? null : [...new Set(stdout.toString("utf8").split("\0").filter(Boolean))]),
    );
  });
}

/** То же обходом папки, когда проект не под git. null — папка больше предела. */
function walkList(src: string, skipped: Snapshot["skipped"]): string[] | null {
  const out: string[] = [];
  const queue = [""];
  let seen = 0;
  for (let i = 0; i < queue.length; i++) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(src, queue[i]!), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > SNAPSHOT.entries) return null;
      const rel = queue[i] ? `${queue[i]}/${e.name}` : e.name;
      if (e.isSymbolicLink()) skipped.links++;
      else if (e.isDirectory()) CLOSED_DIRS.has(e.name.toLowerCase()) ? skipped.closed++ : queue.push(rel);
      else if (e.isFile()) out.push(rel);
    }
  }
  return out;
}

/**
 * Снять копию проекта src в папку dest (прежнее содержимое dest удаляется). Отказ — словами для Джарвиса
 * и владельца; при отказе dest пуст.
 */
export async function snapshot(src: string, dest: string, env: Record<string, string>, name = path.basename(src)): Promise<Snapshot | { problem: string }> {
  const skipped: Snapshot["skipped"] = { closed: 0, secrets: 0, links: 0, big: 0, vault: 0 };
  const git = fs.existsSync(path.join(src, ".git"));
  await fsp.rm(dest, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  const list = git ? await gitList(src, env) : walkList(src, skipped);
  if (!list)
    return {
      problem: git
        ? `Список файлов проекта «${name}» у git получить не удалось (git не найден в PATH ядра, не ответил за ${SNAPSHOT.gitMs / 1000} секунд или не признал папку своей). Без него в копию попали бы файлы, закрытые .gitignore: положи нужный код в context.`
        : `В проекте «${name}» больше ${SNAPSHOT.entries} файлов и папок вне сборочных, а git в нём нет: копию без секретов для такой папки не собрать. Положи нужный код в context.`,
    };
  // Ссылка или соединение в любом звене пути: git мог перечислить файлы под соединением, а оно ведёт наружу
  const links = new Map<string, boolean>();
  const underLink = (dir: string): boolean => {
    if (!dir) return false;
    const known = links.get(dir);
    if (known !== undefined) return known;
    let link = underLink(dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "");
    if (!link)
      try {
        link = fs.lstatSync(path.join(src, dir)).isSymbolicLink();
      } catch {
        link = true;
      }
    links.set(dir, link);
    return link;
  };
  const made = new Set<string>();
  let files = 0;
  let bytes = 0;
  const fail = async (problem: string) => {
    await fsp.rm(dest, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    return { problem };
  };
  await fsp.mkdir(dest, { recursive: true });
  for (const rel of list) {
    const parts = rel.split("/");
    const base = parts.at(-1)!;
    if (parts.some((p) => !p || p === "." || p === "..")) continue;
    if (parts.slice(0, -1).some((p) => CLOSED_DIRS.has(p.toLowerCase()))) {
      skipped.closed++;
      continue;
    }
    if (secretName(base)) {
      skipped.secrets++;
      continue;
    }
    const from = path.join(src, ...parts);
    let st: fs.Stats;
    try {
      if (underLink(parts.slice(0, -1).join("/"))) {
        skipped.links++;
        continue;
      }
      st = await fsp.lstat(from);
    } catch {
      continue; // файл удалён из рабочей папки, но ещё числится в индексе git
    }
    if (st.isSymbolicLink()) {
      skipped.links++;
      continue;
    }
    if (!st.isFile()) continue; // подмодуль git числится одной записью-папкой
    if (st.size > SNAPSHOT.fileBytes) {
      skipped.big++;
      continue;
    }
    let buf: Buffer;
    try {
      buf = await fsp.readFile(from);
    } catch {
      continue;
    }
    const text = buf.toString("utf8");
    if (maskVault(text) !== text) {
      skipped.vault++;
      continue;
    }
    if (++files > SNAPSHOT.files) return fail(`В проекте «${name}» больше ${SNAPSHOT.files} файлов: копию такого размера ядро не собирает. Положи нужный код в context.`);
    if ((bytes += buf.length) > SNAPSHOT.bytes) return fail(`Проект «${name}» больше ${SNAPSHOT.bytes / MB} МБ текста и мелких файлов: копию такого размера ядро не собирает. Положи нужный код в context.`);
    const to = path.join(dest, ...parts);
    const dir = path.dirname(to);
    if (!made.has(dir)) {
      await fsp.mkdir(dir, { recursive: true });
      made.add(dir);
    }
    await fsp.writeFile(to, buf);
  }
  return { dir: dest, git, files, skipped };
}
