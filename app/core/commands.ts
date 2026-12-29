// Консервативный разбор команд Bash и PowerShell для автоодобрения у воркеров.
// Разрешает без клика только белый список чтения и локальных действий внутри папки проекта и временной папки.
// Всё неизвестное или неоднозначное — «спросить»: ложный отказ стоит клика, ложное «да» — данных.
// ponytail: это не полноценный парсер оболочки. Подстановки, скобки, перенаправления в файл, heredoc
// и переменные отвергаются целиком, а не разбираются (кроме сообщения коммита и переменных временной папки).
// Если таких команд станет много — расширять список осторожно, с самопроверкой в core/check.ts на каждое новое правило.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PORT, insideDir, paths, placeKey } from "./paths.ts";
import { CADDY_PORT, GATE_PORT, namesOutside } from "./remote/outside.ts";
import { commandTemp } from "./run-temp.ts";
import { gitRoot, repoRoots } from "./owned.ts";
import { secretGlob } from "./secrets.ts";

export type Shell = "bash" | "powershell";
export interface Verdict {
  safe: boolean;
  /** Для безопасной — короткая подпись («git status, head»), для опасной — причина. */
  reason: string;
}

/**
 * Слово команды называет файл секретов — именем или шаблоном (общий список, core/secrets.ts). В команде закрыто и любое имя
 * с «.credentials» или «.claude.json» внутри: это бывает и папка (`.credentials/token`), и копия токена.
 */
const secretWord = (v: string) => secretGlob(v) || /\.(?:credentials|claude\.json)/i.test(v);
/** Перенаправления, которые никуда не пишут. */
const HARMLESS_REDIRECT = /(^|\s)(?:[12]?>\s*\/dev\/null|2>&1|[12]?>\s*\$null)(?=\s|$|[;|&])/g;
/** То же для PowerShell: там `> /dev/null` — запись в файл `\dev\null` на текущем диске, а не в пустоту. */
const PS_HARMLESS_REDIRECT = /(^|\s)(?:2>&1|[12]?>\s*\$null)(?=\s|$|[;|&])/g;
const harmlessRedirect = (shell: Shell) => (shell === "powershell" ? PS_HARMLESS_REDIRECT : HARMLESS_REDIRECT);

/**
 * Знаки, которые PowerShell читает как обычные (Windows PowerShell 5.1): типографская кавычка
 * закрывает строку, открытую обычной, — `echo 'a‘; команда; ’b'` выполняет команду, хотя по обычным кавычкам это
 * один аргумент; типографское тире открывает параметр (`Remove-Item –Recurse`); неразрывный и другие пробелы Юникода
 * делят слова. Разбор их не толкует: команда с такой кавычкой не одобряется сама, и в ней ничего не вырезается.
 */
const PS_QUOTE = /[‘-‟]/;
const PS_DASH = /[–-―]/;

const ask = (reason: string): Verdict => ({ safe: false, reason });

interface Token {
  text: string;
  /** Токен целиком из одинарных кавычек: подстановки внутри невозможны. */
  quoted: boolean;
}

/**
 * Режет команду на части по && || ; | и переводам строки и каждую часть — на слова.
 * Возвращает строку-причину, если встретил синтаксис, который не берётся разбирать.
 * piped — по флагу на часть: стоит ли она после «|», то есть получает ли на вход вывод предыдущей.
 */
function split(cmd: string, shell: Shell, piped?: boolean[]): Token[][] | string {
  const parts: Token[][] = [];
  let words: Token[] = [];
  let cur = "";
  let has = false;
  let onlySingle = true;
  let afterPipe = false;
  const pushWord = () => {
    if (has) words.push({ text: cur, quoted: onlySingle });
    cur = "";
    has = false;
    onlySingle = true;
  };
  const pushPart = (pipe = false) => {
    pushWord();
    const had = words.length > 0;
    if (had) {
      parts.push(words);
      piped?.push(afterPipe);
    }
    words = [];
    // перевод строки сразу после «|» конвейер не рвёт: следующая часть всё ещё получает вывод
    afterPipe = pipe || (!had && afterPipe);
  };
  if (shell === "powershell" && PS_QUOTE.test(cmd)) return "типографская кавычка: PowerShell читает её как обычную";
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    const next = cmd[i + 1];
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end === -1) return "незакрытая кавычка";
      cur += cmd.slice(i + 1, end);
      has = true;
      i = end;
      continue;
    }
    if (c === '"') {
      onlySingle = false;
      has = true;
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        const d = cmd[j]!;
        if (d === "$" || d === "`") return "подстановка внутри кавычек";
        if (shell === "bash" && d === "\\" && j + 1 < cmd.length && '"\\$`\n'.includes(cmd[j + 1]!)) {
          cur += cmd[++j];
          continue;
        }
        cur += d;
      }
      if (j >= cmd.length) return "незакрытая кавычка";
      i = j;
      continue;
    }
    if (c === "\n" || c === "\r" || c === ";") {
      pushPart();
      continue;
    }
    if (c === "&") {
      if (next === "&") {
        i++;
        pushPart();
        continue;
      }
      return "фоновый запуск или оператор &";
    }
    if (c === "|") {
      if (next === "|") i++;
      pushPart(next !== "|");
      continue;
    }
    if (c === " " || c === "\t") {
      pushWord();
      continue;
    }
    if ("$`(){}<>".includes(c)) return `символ ${c} (подстановка, скобки или перенаправление)`;
    if (c === "#" && !has) return "комментарий в команде";
    if (shell === "powershell" && (c === "@" || c === "[") && !has) return `символ ${c} в PowerShell`;
    if (shell === "powershell" && PS_DASH.test(c) && !has) return "типографское тире в начале слова: PowerShell читает его как дефис параметра";
    if (shell === "powershell" && /\s/.test(c)) return "нестандартный пробел: PowerShell делит по нему слова";
    if (shell === "bash" && c === "\\") {
      if (i + 1 >= cmd.length) return "обратная косая в конце";
      cur += cmd[++i];
      has = true;
      onlySingle = false;
      continue;
    }
    cur += c;
    has = true;
    onlySingle = false;
  }
  pushPart();
  return parts;
}

/** Временная папка: сюда раскрываются $TEMP, $env:TEMP и /tmp в Git Bash. */
const TMP = path.resolve(os.tmpdir());
/**
 * Переменные временной папки — только те, что заданы у ядра (окружение исполнителя то же) и указывают в неё.
 * Незаданная переменная раскрылась бы в пустоту: "$TMPDIR/usr" — это /usr.
 */
const TEMP_NAMES = ["TEMP", "TMP", "TMPDIR"].filter((n) => process.env[n] && path.resolve(process.env[n]!) === TMP).join("|") || "(?!)";
/**
 * `${TEMP:?}` и `${TEMP:?текст}` — та же переменная, только оболочка сама остановит команду, если она пуста: строже,
 * чем `$TEMP`. Другие раскрытия (`${TEMP:-/}`, `${TEMP%x}`) подставляют своё значение и сюда не входят.
 */
const TEMP_VAR = `(?:\\$\\{(?:${TEMP_NAMES})(?::\\?[\\wа-яёА-ЯЁ .,!-]{0,80})?\\}|\\$(?:${TEMP_NAMES})\\b|\\$env:(?:${TEMP_NAMES})\\b|%(?:${TEMP_NAMES})%)`;
const TEMP_VAR_HEAD = new RegExp(`^${TEMP_VAR}(?=[\\\\/]|$)`, "i");
/** Команда сама меняет или снимает TEMP: тогда переменной верить нельзя. */
const TEMP_REASSIGNED = /(?:^|[\s;&|(])(?:export\s+|set\s+)?(?:TEMP|TMP|TMPDIR)=|\$env:(?:TEMP|TMP)\s*=|\bunset\s+(?:-\w+\s+)*(?:TEMP|TMP|TMPDIR)\b|(?<!\$)\bEnv:\\?(?:TEMP|TMP)\b/i;

/**
 * Путь внутри временной папки, названный буквально: /tmp/имя, $TEMP/имя, $env:TEMP\имя или полный путь.
 * Нужна своя подпапка или файл с именем (не сама временная папка и не «*»), без «..» и других переменных.
 */
export function isTempTarget(raw: string, tempVars = true): boolean {
  const p = tempVars ? raw.replace(TEMP_VAR_HEAD, () => (commandTemp.getStore() ?? TMP).replace(/\\/g, "/")) : raw;
  // Запятая в PowerShell — список путей (`"$env:TEMP\x",src` удаляет и папку проекта), нестандартный пробел делит слова:
  // одно «временное» слово оказалось бы двумя целями
  if (!p || /[$`%~,]|[^\S ]/.test(p) || /(^|[\\/])\.\.([\\/]|$)/.test(p)) return false;
  const native = toNativePath(p);
  if (!path.isAbsolute(native)) return false;
  const rel = path.relative(TMP, path.resolve(native));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return /[^*?[\]]{2,}/.test(rel.split(path.sep)[0]!);
}

/**
 * Путь Git Bash /c/Users/… → C:\Users\…, /tmp/… → временная папка; остальное как есть. /tmp — общая Temp, хотя $TEMP у
 * запуска своя: таблица монтирования одна на все живые процессы Git Bash, TEMP отдельного процесса её не меняет.
 */
export function toNativePath(p: string): string {
  if (process.platform === "win32" && /^\/tmp(\/|$)/.test(p)) return path.join(TMP, p.slice(4));
  const m = /^\/([a-zA-Z])(\/.*)?$/.exec(p);
  if (m && process.platform === "win32") return `${m[1]!.toUpperCase()}:${(m[2] ?? "/").replace(/\//g, "\\")}`;
  return p;
}

/** Счёт карточек ядра — файл этой же сборки, а не скрипт с тем же именем в чужом проекте. */
const CARDSTATS = path.join(import.meta.dirname, "cardstats.ts");
function sameFile(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a).toLowerCase() === fs.realpathSync(b).toLowerCase();
  } catch {
    return false;
  }
}

const looksLikePath = (s: string) => /^(\/|~|[a-zA-Z]:[\\/]|\\\\)/.test(s) || /(^|[\\/])\.\.([\\/]|$)/.test(s);

interface Ctx {
  projectRead?: (abs: string) => boolean;
  root: string;
  cwd: string;
  /** Путь вне проекта, который всё же можно читать (файлы включённых скиллов). Только у читающего поднабора команд. */
  reads?: (abs: string) => boolean;
}

/** Аргумент git: после «--» — всегда путь, до него — и ветка, и ревизия, и путь существующего файла. */
type GitArg = "word" | "path";

/** Аргумент называет файл секретов. У git в записи «ревизия:путь» (`HEAD:.env`) судится путь. */
function secretArg(word: string, ctx: Ctx, git?: GitArg): boolean {
  // `:!путь` и `:(exclude)путь` файл из вывода убирают, а не показывают
  const inRev = git ? /^(?!:(?:[!^]|\([^)]*exclude)).*:(?:\([^)]*\))?(.*)$/.exec(word)?.[1] : undefined;
  const v = inRev ?? word;
  if (!secretWord(v)) return false;
  // «credentials» без расширения — и файл учётных данных, и обычное имя папки, ветки, слова: решает диск
  if (!/(?:^|[\\/])credentials$/i.test(v)) return true;
  const abs = path.resolve(ctx.cwd, toNativePath(v));
  const st = insideDir(abs, ctx.root) || insideDir(abs, TMP) ? fs.statSync(abs, { throwIfNoEntry: false }) : undefined;
  if (st) return !st.isDirectory();
  // на диске такого нет: путь — секрет, ветка git и голое слово — нет
  return git ? inRev !== undefined || git === "path" : /[\\/]/.test(v);
}

/**
 * Проверка аргумента-пути: внутри проекта или временной папки и не секрет. ps — команда PowerShell: там путь от корня
 * диска пишется и с одной обратной косой (`\Users\…`), и без косой после буквы диска (`D:файл` — текущая папка диска D).
 */
function pathIssue(arg: string, ctx: Ctx, ps = false, git?: GitArg): string | null {
  const v = arg.includes("=") && arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg;
  if (!v) return null;
  if (secretArg(v, ctx, git)) return `файл с секретами (${path.basename(v)})`;
  if (v === "/dev/null") return null;
  if (!looksLikePath(v) && !(ps && /^(?:\\|[a-zA-Z]:)/.test(v))) return null;
  if (v.startsWith("~")) return "путь от домашней папки";
  const abs = path.resolve(ctx.cwd, toNativePath(v));
  if (ctx.projectRead) return ctx.projectRead(abs) ? null : `путь вне проекта или его рабочих копий (${v})`;
  return insideDir(abs, ctx.root) || insideDir(abs, TMP) || ctx.reads?.(abs) ? null : `путь вне проекта (${v})`;
}

/**
 * Аргумент командлета PowerShell (не git и не npm: у них свой разбор аргументов). Командлет читает его иначе, чем
 * программа читает слово: `-Path:значение` — то же, что `-Path значение`; запятая — список путей
 * (`a.txt,C:\чужое`); имя с двоеточием — диск или поставщик (`Env:`, `HKCU:\…`, `FileSystem::C:\…`), а не файл проекта.
 * Отказ от обратного: двоеточие дальше буквы диска небезопасно в любом виде, список поставщиков не ведётся.
 */
function psArgIssue(arg: string, ctx: Ctx): string | null {
  const v = /^-[A-Za-z]+:(.*)$/.exec(arg)?.[1] ?? arg;
  for (const item of v.split(",")) {
    if (item.replace(/^[a-zA-Z]:/, "").includes(":")) return `диск или поставщик PowerShell (${item})`;
    const issue = pathIssue(item, ctx, true);
    if (issue) return issue;
  }
  return null;
}

const READERS = new Set(["ls", "cat", "head", "tail", "wc", "pwd", "echo", "true", "stat", "du", "tree", "uniq", "cut", "basename", "dirname", "realpath", "file", "which", "diff", "cmp", "nl"]);
const PS_READERS = new Set(["ls", "cat", "pwd", "echo", "sort", "get-childitem", "gci", "dir", "get-content", "gc", "type", "select-string", "sls", "select-object", "select", "measure-object", "measure", "get-location", "test-path", "sort-object", "get-item", "resolve-path", "format-list", "format-table", "out-string", "write-output"]);
const GIT_READ = new Set(["status", "log", "diff", "show", "ls-files", "rev-parse", "rev-list", "for-each-ref", "blame", "shortlog", "describe", "grep", "merge-base", "cat-file", "ls-tree", "reflog", "whatchanged", "name-rev", "check-ignore"]);
/** Ключи `git branch`, которые только печатают список веток. */
const GIT_BRANCH_LIST = /^(?:-[arvl]+|--all|--remotes|--verbose|--list|--show-current|--no-color|--color(?:=\w+)?|--merged|--no-merged|--no-column|--abbrev(?:=\d+)?|--no-abbrev|--sort=[\w:*-]+|--format=.*)$/;
const NPM_SCRIPTS = new Set(["check", "test", "build", "lint", "typecheck", "type-check", "tsc", "format", "dev", "start", "preview"]);
/** Создание и перенос файлов: каждый путь в аргументах проверяется общим правилом (проект или временная папка, не секрет). */
const WRITERS = new Set(["mkdir", "touch", "cp", "mv"]);
/** Проверки, которые npx запускает из зависимостей проекта. */
const NPX_TOOLS = new Set(["tsc", "vitest", "jest", "eslint", "biome", "prettier", "playwright"]);
/** Переменные окружения перед командой, которые ничего не открывают. JARVIS_PORT и STAND_DIRS — отдельно, только для стенда на временных папках. */
const ENV_OK = new Set(["NODE_ENV", "CI", "FORCE_COLOR", "NO_COLOR", "TZ", "LANG", "LC_ALL", "PORT"]);
/**
 * Папки стенда — своего ядра, поднятого на проверку: данные и память. Обе названы в самой команде и лежат во временной папке.
 * Без JARVIS_MEMORY стенд берёт память по общему порядку, то есть настоящую (~/jarvis-memory или agent/ репозитория), и
 * правит её уже при старте. Условие одно и для белого списка (partVerdict), и для правила ядра (standSpans).
 */
const STAND_DIRS: readonly string[] = ["LOCALAPPDATA", "JARVIS_MEMORY"];
const DELETERS = new Set(["rm", "rimraf", "rmdir", "rd", "del", "erase", "remove-item", "ri"]);
/** Порты ядра, Vite-прокси панели и входа снаружи (слушатель и Caddy): к ним агент не обращается ни командой, ни браузером. */
export const CORE_PORTS: ReadonlySet<string> = new Set([PORT, 4781, GATE_PORT, CADDY_PORT].map(String));

/**
 * Удаление только своих временных файлов: каждая цель названа буквально и лежит во временной папке.
 * Параметры PowerShell со значением, кроме пути и -ErrorAction, — отказ: -Include и -Filter меняют, что удалится.
 */
function tempDeletion(args: string[], tempVars = false): boolean {
  const targets = deletionTargets(args);
  return !!targets?.length && targets.every((t) => isTempTarget(t, tempVars));
}

/**
 * Цели удаления: слова без ключей. Параметры PowerShell со значением, кроме пути и -ErrorAction, — null: -Include
 * и -Filter меняют, что удалится. -Path и -LiteralPath — значение следующим словом.
 */
function deletionTargets(args: string[]): string[] | null {
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (/^-(?:ErrorAction|EA)$/i.test(a)) i++;
    else if (/^-(?:Include|Exclude|Filter|Stream)/i.test(a)) return null;
    else if (/^-(?:Path|LiteralPath|PSPath|LP)$/i.test(a)) {
      const v = args[++i];
      if (v === undefined) return null;
      targets.push(v);
    } else if (!a.startsWith("-") && !/^\/[sqSQ]$/.test(a)) targets.push(a);
  }
  return targets;
}

/**
 * Что удаляет команда, сверяется с диском: проверка, что путь свой (политика строит её в core/owned.ts: временная папка
 * и рабочие копии того же репозитория, без ссылок наружу). Папка, в которой команда стартует, неизвестна: оболочка
 * Claude Code помнит cd из прошлых вызовов. Поэтому относительная цель своя, только когда раньше в той же команде стоит
 * cd на абсолютный путь (`cd "$TEMP/x" && rm -rf y`, `cd /c/…/рабочая-копия && rm -rf out`).
 */
export interface DeleteCtx {
  owns: (abs: string) => boolean;
  /** Есть ли папка: cd в несуществующую может не выполниться. Диск читает политика, разбор остаётся разбором текста. */
  exists: (abs: string) => boolean;
  /**
   * Что лежит в папке: шаблон имени в последнем шаге пути (`"$T"/tc90-*.log`) раскрывается по диску, и каждая
   * найденная цель проверяется отдельно. Нет поля — шаблон проверяется по папке, в которой лежит.
   */
  list?: (dir: string) => string[];
  /** Папка запуска: в ней ищутся кэши инструментов, названные относительным именем без cd. */
  cwd?: string;
}

/**
 * Папки владельца из окружения ядра (оно то же у исполнителя): в цели удаления они раскрываются в настоящий путь, чтобы
 * предохранитель ссылок видел, что удаляется (`Remove-Item -Recurse "$env:LOCALAPPDATA\Google\Chrome-Agent"`).
 * Команда, которая сама меняет такую переменную, её не раскрывает.
 */
const ENV_DIRS = ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOME", "PROGRAMDATA"].filter((n) => process.env[n] && path.isAbsolute(process.env[n]!));
const envReassigned = (cmd: string, name: string) => new RegExp(`(?:^|[\\s;&|(])(?:export\\s+|set\\s+)?${name}=|\\$env:${name}\\s*=|\\bunset\\s+(?:-\\w+\\s+)*${name}\\b`, "i").test(cmd);
function envDirs(s: string, cmd: string): string {
  let out = s;
  for (const n of ENV_DIRS) {
    if (envReassigned(cmd, n)) continue;
    const v = process.env[n]!.replace(/\\/g, "/");
    out = out.replace(new RegExp(`\\$env:${n}\\b|%${n}%|\\$\\{${n}\\}|\\$${n}\\b`, "gi"), () => v);
  }
  return out;
}

/** Шаблон имени (`*`, `?`, `[…]`) как выражение для имён в одной папке, без учёта регистра. */
function globName(pat: string): RegExp {
  let re = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]!;
    if (c === "*") re += "[^/\\\\]*";
    else if (c === "?") re += "[^/\\\\]";
    else if (c === "[") {
      const end = pat.indexOf("]", i + 1);
      if (end === -1) re += "\\[";
      else {
        re += `[${pat.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

/**
 * Состояние разбора по ходу команды: где она сейчас (null — неизвестно), простые переменные и alt — где она окажется,
 * если cd в папку, которой ещё нет, не выполнится. Пока команды связаны «&&», после неудачного cd дальше ничего не идёт
 * (`mkdir -p X && cd X && rm -rf y`); первый другой оператор возвращает и прежнюю папку в варианты.
 */
interface Walk {
  dirs: string[] | null;
  /** Простые переменные. У PowerShell имена без учёта регистра: ключ — в нижнем. */
  vars: Map<string, string>;
  alt?: string[] | null;
  ps: boolean;
}

const joinDirs = (a: string[] | null, b: string[] | null) => (a && b ? [...new Set([...a, ...b])] : null);

/**
 * Слово с переменными временной папки, HOME и заданными раньше в этой же команде (`T="$TEMP/x"; rm -rf "$T"`), или null,
 * если в нём осталась подстановка. Слово в одинарных кавычках — буква, а не переменная: оно не раскрывается и не берётся.
 */
function expandWord(w: Word, cmd: string, walk: Walk, tempVars: boolean): string | null {
  if (w.dyn) return null;
  if (cmd.slice(w.start, w.end).includes("'")) return /[$`%]/.test(w.text) ? null : w.text;
  const home = os.homedir().replace(/\\/g, "/");
  const vars = (s: string) => {
    let out = tempVars ? s.replace(new RegExp(TEMP_VAR, "gi"), () => (commandTemp.getStore() ?? TMP).replace(/\\/g, "/")) : s;
    out = envDirs(out, cmd);
    // в PowerShell `$d.FullName` и `$d[0]` — свойство и элемент, `$env:X` — другая переменная: там имя не раскрывается
    out = out.replace(walk.ps ? /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)(?![\w:.[(])/g : /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (all, a?: string, b?: string) => {
      const name = (a ?? b)!;
      return walk.vars.get(walk.ps ? name.toLowerCase() : name) ?? (name === "HOME" ? home : all);
    });
    return out;
  };
  // $(cygpath -w путь) только меняет запись пути: подставляется сам путь, если он раскрылся без остатка
  let s = w.text.replace(CYGPATH, (all, q?: string, bare?: string) => {
    const inner = vars(q ?? bare ?? "");
    return /[$`%]/.test(inner) ? all : inner;
  });
  s = vars(s);
  if (/[$`%]/.test(s)) return null;
  // переменную без кавычек bash делит по пробелам: `rm -rf $T` с «C:/a b» удалит «C:/a» и «b»
  if (!walk.ps && /\s/.test(s) && cmd.slice(w.start, w.end).replace(/"[^"]*"/g, "").includes("$")) return null;
  return /^~(?=[\\/]|$)/.test(s) ? home + s.slice(1) : s;
}

const CD = new Set(["cd", "set-location", "sl", "chdir", "pushd", "popd", "push-location", "pop-location"]);
/** Команды bash, которые меняют переменные, названные в их аргументах: такая переменная дальше неизвестна. */
const SETS_VARS = new Set(["for", "select", "read", "mapfile", "readarray", "unset", "declare", "typeset", "local", "readonly", "let", "printf", "getopts"]);

/** Служебные слова bash, после которых в той же части стоит команда: `then rm -rf x`, `if cd x`, `do T=y`. */
const BEFORE_COMMAND = /^(?:then|do|else|elif|if|while|until|!)$/;
const OPENS = /^(?:if|while|until|for|select|case)$/;
const CLOSES = /^(?:fi|done|esac)$/;

/** Слова простой команды без перенаправлений: служебные слова bash перед ней (keys) и она сама (ws). */
function shellWords(seg: Seg): { keys: string[]; ws: Word[] } {
  const ws = seg.words.filter((x) => !x.redir);
  let k = 0;
  // слово в кавычках длиннее своего текста: "then" в кавычках — имя программы
  while (k < ws.length && BEFORE_COMMAND.test(ws[k]!.text) && ws[k]!.end - ws[k]!.start === ws[k]!.text.length) k++;
  return { keys: ws.slice(0, k).map((x) => x.text), ws: ws.slice(k) };
}

/** Что простая команда меняет в состоянии разбора: имена переменных и текущую папку. */
function changes(ws: Word[]): { names: string[]; dir: boolean } {
  const assigned = ws.map((x) => /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=/.exec(x.text)?.[1]);
  const prog = ws[0]?.text ?? "";
  if (assigned.every((x) => x)) return { names: assigned as string[], dir: false };
  if (prog === "export" || SETS_VARS.has(prog)) return { names: ws.slice(1).flatMap((x) => (prog === "export" && !x.text.includes("=") ? [] : (/^[A-Za-z_]\w*/.exec(x.text)?.[0] ?? []))), dir: false };
  return { names: [], dir: CD.has(prog.toLowerCase()) };
}

function forget(walk: Walk, c: { names: Iterable<string>; dir: boolean }): void {
  for (const n of c.names) walk.vars.delete(n);
  if (!c.dir) return;
  walk.dirs = null;
  walk.alt = undefined;
}

/** Блок if, цикла или case: что в нём меняется. */
interface Block {
  names: Set<string>;
  dir: boolean;
  /** Цикл: тело повторяется, и присваивание в его конце действует в начале следующего круга. */
  loop: boolean;
  /** case: ветки разбору не видны, поэтому изменённое в них неизвестно сразу. */
  cases: boolean;
}

/** Блоки bash в порядке открытия. У PowerShell блоки — фигурные скобки, их содержимое — отдельная область (fed). */
function blocksOf(segs: Seg[]): Block[] {
  const all: Block[] = [];
  const stack: Block[] = [];
  for (const seg of segs) {
    const { keys, ws } = shellWords(seg);
    const words = [...keys, ws[0]?.text ?? ""];
    for (const w of words) {
      if (!OPENS.test(w)) continue;
      const b: Block = { names: new Set(), dir: false, loop: w !== "if" && w !== "case", cases: w === "case" };
      all.push(b);
      stack.push(b);
    }
    const c = changes(ws);
    for (const b of stack) {
      for (const n of c.names) b.names.add(n);
      b.dir ||= c.dir;
    }
    if (CLOSES.test(words.at(-1)!)) stack.pop();
  }
  return all;
}

/**
 * Проход по простым командам по порядку: step(k) приводит состояние к моменту, когда выполняется команда k. Присваивание и
 * cd внутри if, цикла и case могут не выполниться или повториться: на входе в цикл, у else и после конца блока всё, что
 * блок меняет, считается неизвестным. Иначе `cd /a; if …; then cd /live; fi; rm -rf out` проверялась бы не в той папке.
 */
function walker(segs: Seg[], cmd: string, shell: Shell, tempVars: boolean, exists: (abs: string) => boolean): { walk: Walk; step: (k: number) => void } {
  const walk: Walk = { dirs: null, vars: new Map(), ps: shell === "powershell" };
  const next = walk.ps ? [] : blocksOf(segs);
  const stack: Block[] = [];
  const step = (k: number) => {
    const seg = segs[k]!;
    if (walk.alt !== undefined && seg.op !== "&&") {
      walk.dirs = joinDirs(walk.dirs, walk.alt);
      walk.alt = undefined;
    }
    if (walk.ps) return walkStep(seg, seg.words.filter((x) => !x.redir), cmd, walk, tempVars, exists);
    const { keys, ws } = shellWords(seg);
    for (const w of [...keys, ws[0]?.text ?? ""]) {
      if (OPENS.test(w)) {
        const b = next.shift()!;
        stack.push(b);
        if (b.loop || b.cases) forget(walk, b);
      } else if (w === "else" || w === "elif") stack.at(-1) && forget(walk, stack.at(-1)!);
      else if (CLOSES.test(w)) {
        const b = stack.pop();
        if (b) forget(walk, b);
      }
    }
    walkStep(seg, ws, cmd, walk, tempVars, exists);
    if (stack.some((b) => b.cases)) forget(walk, changes(ws));
  };
  return { walk, step };
}

/** Присваивание PowerShell целиком: `$имя = "значение"`. Без кавычек справа стоит команда или выражение. */
const PS_ASSIGN = /^\$([A-Za-z_]\w*)\s*=\s*("[^"`]*"|'[^']*')$/;

/**
 * Переменной PowerShell можно верить, только если команда присваивает её один раз: блоки, циклы foreach и функции
 * разбор не прослеживает, а второе присваивание могло бы оказаться в любом из них.
 */
function psSetOnce(cmd: string, name: string): boolean {
  const v = String.raw`\$(?:\w+:)?${name}\b`;
  const sets = cmd.match(new RegExp(`${v}\\s*(?:,\\s*\\$\\w+\\s*)*(?:\\?\\?|[-+*/%])?=`, "gi")) ?? [];
  return sets.length === 1 && !new RegExp(`${v}\\s+in\\b|\\b(?:(?:Set|New|Clear|Remove)-Variable|sv|nv|clv|rv)\\b|-(?:Out|PipelineV|ErrorV)\\w*|\\[ref\\]`, "i").test(cmd);
}

/** Шаг по простой команде (ws — её слова): cd меняет папку, присваивание запоминает переменную. Что не разобрать — забывается. */
function walkStep(seg: Seg, ws: Word[], cmd: string, walk: Walk, tempVars: boolean, exists: (abs: string) => boolean): void {
  if (walk.ps) {
    const m = ws.length ? PS_ASSIGN.exec(cmd.slice(ws[0]!.start, ws.at(-1)!.end)) : null;
    if (m) {
      const end = ws.at(-1)!.end;
      const value = seg.fed || !psSetOnce(cmd, m[1]!) ? null : expandWord({ text: m[2]!.slice(1, -1), start: end - m[2]!.length, end }, cmd, walk, tempVars);
      if (value) walk.vars.set(m[1]!.toLowerCase(), value);
      return;
    }
  }
  // одни присваивания: «T=…» (в том числе «export T=…»); в скобках и конвейере — своя оболочка, значение не доживёт
  const assigns = ws[0]?.text === "export" ? ws.slice(1) : ws;
  if (assigns.length && assigns.every((x) => /^[A-Za-z_]\w*=/.test(x.text))) {
    for (const x of assigns) {
      const name = x.text.slice(0, x.text.indexOf("="));
      const value = seg.fed || seg.cut ? null : expandWord({ ...x, text: x.text.slice(name.length + 1) }, cmd, walk, tempVars);
      // пустое значение — это и `T=(…)`, и "T=`…`": что в переменной, неизвестно. После && и || присваивание могло не
      // выполниться: прежнее значение тогда ещё в силе
      if (!value || ((seg.op === "&&" || seg.op === "||") && (walk.vars.get(name) ?? value) !== value)) walk.vars.delete(name);
      else walk.vars.set(name, value);
    }
    return;
  }
  const { prog, args } = progOf({ ...seg, words: ws });
  if (!CD.has(prog)) {
    if (!walk.ps) forget(walk, changes(ws));
    return;
  }
  const unknown = seg.cut || prog === "popd" || prog === "pop-location" || (!walk.ps && prog === "push-location");
  const target = unknown ? null : args.length === 1 && !args[0]!.text.startsWith("-") ? expandWord(args[0]!, cmd, walk, tempVars) : args.length === 0 && prog === "cd" ? os.homedir() : null;
  const native = target === null ? null : toNativePath(target);
  // относительный cd от неизвестной папки и cd в скобках или конвейере (своя оболочка) — папка дальше неизвестна
  if (seg.fed || native === null || (!path.isAbsolute(native) && !walk.dirs)) {
    walk.dirs = null;
    return;
  }
  const next = path.isAbsolute(native) ? [path.resolve(native)] : walk.dirs!.map((d) => path.resolve(d, native));
  // папки ещё нет — cd может не выполниться, и после первого оператора, кроме «&&», команда пойдёт в прежней папке
  if (!next.every(exists)) walk.alt = walk.alt === undefined ? walk.dirs : joinDirs(walk.alt, walk.dirs);
  walk.dirs = next;
}

/**
 * Удаление своих путей: каждая цель раскрыта (папка по ходу команды, переменные) и своя по проверке политики при любом
 * варианте текущей папки. Шаблон имени — только в последнем шаге пути и только внутри своей папки (`out/*`, а не `./*`).
 * Перенаправление — только в пустоту.
 */
function ownDeletion(seg: Seg, args: Word[], cmd: string, walk: Walk, del: DeleteCtx, tempVars: boolean): boolean {
  if (seg.cut || seg.words.some((x) => x.redir && !/^(?:\/dev\/null|\$null|nul)$/i.test(x.text))) return false;
  const texts = deletionTargets(args.map((x) => x.text));
  if (!texts?.length) return false;
  const owned = (target: string): boolean => {
    const native = toNativePath(target.replace(/[\\/]+$/, "") || target);
    const glob = /[*?[\]]/.test(native);
    if (glob && /[*?[\]]/.test(path.dirname(native))) return false;
    // Кэш инструмента относительным именем (`rm -rf __pycache__ .pytest_cache`): папка неизвестна — берётся папка запуска
    const dirs = walk.dirs ?? (!glob && !path.isAbsolute(native) && CACHE_NAME.test(native) && del.cwd ? [del.cwd] : null);
    const base = glob ? path.dirname(native) : native;
    const at = path.isAbsolute(base) ? [path.resolve(base)] : dirs?.map((d) => path.resolve(d, base));
    if (!at?.length) return false;
    // Шаблон раскрывается по диску (как это сделает оболочка): своей должна быть каждая найденная цель; не нашлось — удалять нечего
    const abs = glob && del.list ? at.flatMap((d) => del.list!(d).filter((n) => globName(path.basename(native)).test(n)).map((n) => path.join(d, n))) : at;
    return abs.every(del.owns);
  };
  return texts.every((t) => {
    const w = args.find((x) => x.text === t)!;
    const raw = expandWord(w, cmd, walk, tempVars);
    if (raw === null) return false;
    // запятая вне кавычек в PowerShell — список целей (`"C:\a","C:\b"`), а не имя с запятой: каждая проверяется отдельно
    const list = walk.ps && cmd.slice(w.start, w.end).replace(/"[^"]*"|'[^']*'/g, "").includes(",");
    return (list ? raw.split(",").filter(Boolean) : [raw]).every(owned);
  });
}

/** Имя кэша инструмента одним словом (core/owned.ts, CACHE_DIRS). */
const CACHE_NAME = /^(?:__pycache__|\.pytest_cache|\.ruff_cache|\.mypy_cache)$/i;

/** Браузер без окна на своём профиле во временной папке, открывает только локальный стенд не на порту ядра. */
function headlessOnTemp(args: string[]): boolean {
  let headless = false;
  let profile = false;
  for (const a of args) {
    const url = /^https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)(?:[/?#].*)?$/i.exec(a);
    if (a === "--headless" || a === "--headless=new") headless = true;
    else if (a.startsWith("--user-data-dir=")) {
      if (!isTempTarget(a.slice(16), false)) return false;
      profile = true;
    } else if (url) {
      if (CORE_PORTS.has(url[1]!)) return false;
    } else if (a !== "about:blank" && !/^--(?:remote-debugging-port=\d+|no-first-run|hide-scrollbars|disable-gpu|window-size=\d+,\d+|virtual-time-budget=\d+|screenshot(?:=.+)?|dump-dom)$/.test(a)) return false;
  }
  return headless && profile;
}
const FIND_BAD = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);

/** Позиционные аргументы после флагов (флаг-значения из takes пропускаются). */
function positionals(args: string[], takes: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) {
      if (takes.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function gitVerdict(args: string[], ctx: Ctx): string | null {
  // Глобальные опции до подкоманды: только -C <путь внутри проекта> и безобидные флаги.
  let i = 0;
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    const a = args[i]!;
    if (a === "-C") {
      const dir = args[++i];
      if (!dir) return "git -C без пути";
      // Файлы скиллов — только чтение самим инструментом: git в чужой папке исполняет её настройки
      const issue = pathIssue(dir, { root: ctx.root, cwd: ctx.cwd });
      if (issue) return issue;
      continue;
    }
    if (a === "--no-pager" || a === "--no-optional-locks" || a === "-P") continue;
    return `глобальная опция git ${a}`;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (!sub) return null; // просто «git» печатает справку
  // -O у git grep открывает найденные файлы названной программой, и имя пишется слитно: -Onode
  if (rest.some((a) => a.startsWith("--output") || a === "-o" || a.startsWith("--exec") || a === "--ext-diff" || a.startsWith("-O") || a.startsWith("--open-files-in-pager") || a.startsWith("--upload-pack") || a.startsWith("--receive-pack")))
    return `git ${sub}: флаг, который пишет файл или запускает программу`;
  // reflog expire и delete стирают записи, по которым возвращают потерянные коммиты: это не чтение
  if (sub === "reflog" && (rest[0] === "expire" || rest[0] === "delete")) return `git reflog ${rest[0]} стирает историю ссылок`;
  if (GIT_READ.has(sub)) return null;
  switch (sub) {
    case "add":
      return rest.some((a) => a === "-i" || a === "-p" || a === "--interactive" || a === "--patch" || a === "-e" || a === "--edit") ? "интерактивный git add" : null;
    case "commit": {
      for (let k = 0; k < rest.length; k++) {
        const a = rest[k]!;
        if (a === "-m" || a === "-F" || a === "--message" || a === "--file" || a === "-c" || a === "-C" || a === "--author" || a === "--date") {
          k++;
          continue;
        }
        if (a.startsWith("--no-verify")) return "git commit --no-verify";
        if (/^-[a-zA-Z]+$/.test(a)) {
          const flags = a.slice(1);
          // в связке флагов -m/-F забирают значение: всё после них — не флаги
          const cut = flags.search(/[mFcC]/);
          const own = cut === -1 ? flags : flags.slice(0, cut + 1);
          if (own.includes("n")) return "git commit -n (это --no-verify)";
          if (own.includes("e") || own.includes("p")) return "интерактивный git commit";
          if (cut !== -1 && cut === flags.length - 1) k++;
        }
      }
      return null;
    }
    case "branch":
      // -d удаляет только уже влитую ветку: потерять коммиты так нельзя
      return rest.some((a) => /^-[a-zA-Z]*[DmMfcC]/.test(a) || ["--force", "--move", "--copy", "--set-upstream-to", "--unset-upstream", "--edit-description"].some((f) => a.startsWith(f)))
        ? "git branch с принудительным удалением, переименованием или --force"
        : null;
    case "fetch":
      // «+ветка» и --force переписывают локальную ветку без проверки, --prune удаляет ссылки
      return rest.some((a) => a.startsWith("+") || a.includes(":+") || a.startsWith("--force") || a.startsWith("--prune") || a === "--mirror" || /^-[a-zA-Z]*[fp]/.test(a)) ? "git fetch с --force или --prune" : null;
    case "merge":
      return rest.some((a) => a.startsWith("--no-verify") || a === "-s" || a.startsWith("--strategy") || a === "-X" || a === "-e" || a === "--edit") ? "git merge с особой стратегией или без проверок" : null;
    case "stash":
      return rest[0] === "list" || rest[0] === "show" ? null : "git stash меняет рабочее дерево";
    case "remote":
      return rest.length === 0 || (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")) ? null : "git remote меняет настройки";
    case "tag":
      // только список: «git tag» или «git tag -l [шаблон]»
      return rest.length === 0 || ((rest[0] === "-l" || rest[0] === "--list") && rest.slice(1).every((a) => !a.startsWith("-"))) ? null : "git tag создаёт или удаляет метки";
    case "worktree":
      return rest[0] === "list" ? null : "git worktree меняет рабочие деревья";
    case "switch":
      if (rest.some((a) => ["-f", "--force", "--discard-changes", "-C", "--force-create", "--orphan"].includes(a) || a.startsWith("--merge") || a === "-m")) return "git switch с потерей правок";
      return null;
    case "checkout": {
      // Только создание новой ветки: «checkout -b имя [от-чего]». Любой другой checkout может затереть правки.
      if (rest[0] === "-b" && rest.length >= 2 && rest.length <= 3 && !rest.slice(1).some((a) => a.startsWith("-") || a.includes(":"))) return null;
      return "git checkout может затереть локальные правки";
    }
    default:
      return `git ${sub}`;
  }
}

/**
 * Роль только на чтение (разведка и план у программы без своего слоя одобрения): из белого списка остаётся то, что
 * не пишет, не удаляет и не запускает код проекта. Сборка, тесты и npm run выполняют скрипты проекта — их нет.
 * git — только чтение истории и рабочего дерева и списки (stash, remote, tag, worktree, branch без имени ветки).
 */
function readOnlyIssue(prog: string, args: string[]): string | null {
  if (prog === "git") {
    const at = args.findIndex((a, k) => !a.startsWith("-") && args[k - 1] !== "-C");
    const sub = at === -1 ? undefined : args[at];
    const rest = at === -1 ? [] : args.slice(at + 1);
    if (!sub || GIT_READ.has(sub)) return null;
    if ((sub === "stash" && (rest[0] === "list" || rest[0] === "show")) || (sub === "worktree" && rest[0] === "list") || sub === "remote" || sub === "tag") return null;
    // branch — только ключи списка: любой другой ключ может писать (-u<ветка> слитно меняет настройки репозитория)
    if (sub === "branch" && rest.every((a) => GIT_BRANCH_LIST.test(a))) return null;
    return `git ${sub} меняет репозиторий`;
  }
  if (READERS.has(prog) || PS_READERS.has(prog) || ["grep", "egrep", "fgrep", "rg", "find", "sort", "sed", "cd", "set-location"].includes(prog)) return null;
  if ((prog === "node" || prog === "python" || prog === "python3" || prog === "py") && args.length === 1 && /^(-v|-V|--version)$/.test(args[0]!)) return null;
  return `${prog} — не чтение: пишет, удаляет или запускает код`;
}

const SLS_SWITCHES = ["simplematch", "casesensitive", "quiet", "list", "notmatch", "allmatches", "raw", "noemphasis"];
const SLS_VALUED = ["pattern", "path", "literalpath", "include", "exclude", "encoding", "context", "culture", "inputobject"];

/**
 * Номер слова-шаблона у Select-String или -1. Шаблон — значение -Pattern (имя параметра PowerShell принимает в любом
 * регистре и сокращённым), иначе первое слово без имени. Слово после параметра со значением (-Path, -Context) — его
 * значение, а не шаблон: `Select-String -Path C:\чужое .` ищет «.» в чужом файле. При незнакомом параметре шаблон не
 * называется вовсе (-1): `Select-String -Verbose . C:\чужое` — переключатель, шаблон и путь.
 * Шаблон, приклеенный двоеточием (`-Pattern:x`), не пропускается: остальные слова тогда — пути.
 */
function slsPattern(args: string[]): number {
  let first = -1;
  let named: number | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-")) {
      if (first === -1) first = i;
      continue;
    }
    const name = a.slice(1).split(":")[0]!.toLowerCase();
    const pattern = name.length >= 4 && "pattern".startsWith(name);
    if (a.includes(":")) {
      if (pattern) named ??= -1;
      continue;
    }
    const flag = name !== "" && SLS_SWITCHES.some((s) => s.startsWith(name));
    const valued = name !== "" && SLS_VALUED.some((s) => s.startsWith(name));
    // Незнакомый параметр (-Verbose, псевдоним, общий параметр): берёт ли он значение, неизвестно — шаблон не называется
    if (flag === valued) return -1;
    if (flag) continue;
    i++;
    if (pattern) named ??= i;
  }
  return named ?? first;
}

function partVerdict(words: Token[], ctx: Ctx, shell: Shell, o: { readOnly?: boolean; feeds?: boolean } = {}): { issue: string | null; label: string } {
  const readOnly = o.readOnly === true;
  const all = words.map((w) => w.text);
  // Переменные перед командой: только безвредные и набор стенда (данные и память во временной папке, порт не ядра).
  const env = new Map<string, string>();
  let lead = 0;
  for (; lead < all.length; lead++) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(all[lead]!);
    if (!m) break;
    env.set(m[1]!, m[2]!);
  }
  const argv = all.slice(lead);
  const prog = argv[0] ?? "";
  const progLc = path.basename(prog.replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/, "");
  const args = argv.slice(1);
  const fail = (issue: string) => ({ issue, label: progLc });
  if (!prog) return fail("переменные окружения без команды");
  const stand = STAND_DIRS.every((n) => isTempTarget(env.get(n) ?? "", false));
  for (const [name, value] of env) {
    const bad =
      STAND_DIRS.includes(name) ? !stand
      : name === "JARVIS_PORT" ? !stand || !/^\d+$/.test(value) || CORE_PORTS.has(value)
      : !ENV_OK.has(name) || !/^[\w.:-]*$/.test(value) || CORE_PORTS.has(value);
    if (bad) return fail(`переменная окружения ${name} перед командой`);
  }

  // Роль только на чтение: программа названа именем, а не путём — `.\ls` запустил бы файл проекта с именем читающей команды
  if (readOnly && /[\\/]/.test(prog)) return fail(`программа по пути (${prog})`);

  // Путь в любом аргументе проверяется всегда (кроме шаблонов поиска и сообщений коммита — ниже).
  // Шаблон поиска пропускается, только когда его можно назвать точно: иначе за шаблон сошёл бы путь к файлу
  // (`grep -e. /чужое`, `Select-String -Path C:\чужое .`) — тогда проверяется каждое слово.
  const ps = shell === "powershell";
  const skip = new Set<number>();
  if (progLc === "grep" || progLc === "egrep" || progLc === "fgrep" || progLc === "rg")
    for (const w of grepPatterns(args.map((text, k) => ({ text, start: k, end: k })), progLc === "rg" ? "rg" : "grep")) skip.add(w.start);
  if (progLc === "select-string" || progLc === "sls") skip.add(slsPattern(args));
  if (progLc === "git") args.forEach((a, k) => (a === "-m" || a === "--message" || a === "--grep" || a === "--author") && skip.add(k + 1));
  // Слова echo — текст, пока он никуда не уходит. В конвейере (feeds) строка становится путём:
  // `echo C:\чужое | Get-Item | Get-Content` читает чужой файл
  if ((progLc === "echo" || progLc === "write-output") && !o.feeds) args.forEach((_, k) => skip.add(k));
  // У git и npm аргументы разбирает сама программа; остальное в PowerShell — командлеты со своей записью путей
  const cmdlet = ps && progLc !== "git" && progLc !== "npm";
  const paths = args.indexOf("--");
  for (let k = 0; k < args.length; k++) {
    if (skip.has(k)) continue;
    const git = progLc !== "git" ? undefined : paths !== -1 && k > paths ? "path" : "word";
    const issue = cmdlet ? psArgIssue(args[k]!, ctx) : pathIssue(args[k]!, ctx, ps, git);
    if (issue) return fail(issue);
  }

  if (progLc === "cd" || progLc === "set-location") {
    const target = args.find((a) => !a.startsWith("-"));
    if (!target) return fail("cd в домашнюю папку");
    const abs = path.resolve(ctx.cwd, toNativePath(target));
    if (!insideDir(abs, ctx.root) && !insideDir(abs, TMP)) return fail("переход вне проекта");
    ctx.cwd = abs;
    return { issue: null, label: "cd" };
  }

  if (readOnly) {
    const why = readOnlyIssue(progLc, args);
    if (why) return fail(why);
  }

  if (DELETERS.has(progLc)) return tempDeletion(args) ? { issue: null, label: `${progLc} во временной папке` } : fail(`команда ${prog}`);

  if (shell === "powershell") {
    if (PS_READERS.has(progLc)) return { issue: null, label: prog };
    // Остальное в PowerShell — только git и npm run по тем же правилам, что и в Bash.
    if (progLc !== "git" && progLc !== "npm") return fail(`команда PowerShell ${prog}`);
  }

  if (WRITERS.has(progLc)) return { issue: null, label: progLc };
  if ((progLc === "chrome" || progLc === "msedge" || progLc === "chromium") && headlessOnTemp(args)) return { issue: null, label: `${progLc} --headless` };
  if (READERS.has(progLc)) {
    if (progLc === "tail" && args.some((a) => a === "-f" || a === "-F" || a === "--follow")) return fail("tail -f не завершается");
    if (progLc === "uniq" && positionals(args, new Set(["-f", "-s", "-w"])).length > 1) return fail("uniq со вторым файлом пишет в него");
    return { issue: null, label: progLc };
  }
  switch (progLc) {
    case "git": {
      const issue = gitVerdict(args, ctx);
      const sub = args.find((a, k) => !a.startsWith("-") && args[k - 1] !== "-C");
      return { issue, label: `git ${sub ?? ""}`.trim() };
    }
    case "grep":
    case "egrep":
    case "fgrep":
      return { issue: null, label: "grep" };
    case "rg":
      return args.some((a) => a.startsWith("--pre") || a === "-z" || a === "--search-zip") ? fail("rg --pre запускает программу") : { issue: null, label: "rg" };
    case "find":
      return args.some((a) => FIND_BAD.has(a)) ? fail("find с -delete/-exec/-fprint") : { issue: null, label: "find" };
    case "sort":
      return args.some((a) => a === "-o" || a.startsWith("--output") || /^-[a-zA-Z]*o/.test(a)) ? fail("sort -o пишет файл") : { issue: null, label: "sort" };
    case "sed": {
      // Только печать диапазона строк: sed -n '10,40p' файл. Скрипты sed умеют писать (w) и исполнять (e).
      const pos = positionals(args, new Set());
      const flagsOk = args.filter((a) => a.startsWith("-")).every((a) => a === "-n");
      return flagsOk && pos.length >= 1 && /^(\d+|\$)(,(\d+|\$))?p$/.test(pos[0]!) ? { issue: null, label: "sed -n" } : fail("sed со скриптом правки");
    }
    case "npm":
    case "pnpm":
    case "yarn": {
      // «--prefix папка» перед скриптом и аргументы скрипта после «--»: пути в них уже проверены общим правилом
      const cut = args.indexOf("--");
      const own = cut === -1 ? args : args.slice(0, cut);
      const a = own[0] === "--prefix" || own[0] === "-C" || own[0] === "--dir" ? own.slice(2) : own;
      if (a.length === 1 && (a[0] === "test" || a[0] === "t" || a[0] === "--version" || a[0] === "-v" || a[0] === "ls")) return { issue: null, label: `${progLc} ${a[0]}` };
      // pnpm и yarn запускают скрипт и без run; npm без run знает только test и start
      const script = a[0] === "run" ? a[1] : progLc !== "npm" || a[0] === "test" || a[0] === "start" ? a[0] : undefined;
      const tail = a.slice(a[0] === "run" ? 2 : 1);
      if (script && (NPM_SCRIPTS.has(script) || /^(?:dev|test|lint|check|build):[\w:-]+$/.test(script)) && tail.every((x) => x === "--silent" || x === "-s"))
        return { issue: null, label: `${progLc} run ${script}` };
      // outdated и view ходят в реестр — это сеть, их не берём.
      return fail(`${progLc} ${args.join(" ")}`.slice(0, 80));
    }
    case "npx": {
      const a = args[0] === "--no-install" || args[0] === "--no" ? args.slice(1) : args;
      if (!a[0] || !NPX_TOOLS.has(a[0])) return fail(`npx ${a[0] ?? ""}`.trim());
      if (a[0] === "tsc" && !a.includes("--noEmit")) return fail("tsc пишет файлы");
      return { issue: null, label: `npx ${a[0]}` };
    }
    case "node":
      if (args.length === 1 && (args[0] === "-v" || args[0] === "--version")) return { issue: null, label: "node --version" };
      // Счёт карточек ядра (core/cardstats.ts этой же сборки, без аргументов): читает журналы и печатает только числа
      if (args.length === 1 && sameFile(path.resolve(ctx.cwd, toNativePath(args[0]!)), CARDSTATS)) return { issue: null, label: "счёт карточек Jarvis" };
      return fail("node со скриптом — нельзя проверить, что он только читает");
    case "python":
    case "python3":
    case "py": {
      if (args.length === 1 && (args[0] === "--version" || args[0] === "-V")) return { issue: null, label: "python --version" };
      if (args[0] === "-m" && (args[1] === "pytest" || args[1] === "unittest" || args[1] === "py_compile")) return { issue: null, label: `python -m ${args[1]}` };
      return fail("python-скрипт — нельзя проверить, что он только читает");
    }
    case "pytest":
      return { issue: null, label: "pytest" };
    case "tsc":
      return args.includes("--noEmit") ? { issue: null, label: "tsc --noEmit" } : fail("tsc пишет файлы");
    default:
      return fail(`команда ${prog}`);
  }
}

/**
 * Можно ли выполнить команду без клика владельца. Безопасна, только если каждая часть составной
 * команды безопасна. root — папка проекта воркера (она же стартовый cwd). readOnly — роль только на чтение:
 * из белого списка остаются команды, которые ничего не пишут и не запускают код проекта (readOnlyIssue).
 */
export function classifyCommand(command: string, root: string, shell: Shell = "bash", o: { readOnly?: boolean; reads?: (abs: string) => boolean; projectRead?: Ctx["projectRead"] } = {}): Verdict {
  // Сообщение коммита (в том числе через heredoc) — текст, а не команда: в разборе его заменяет одно слово.
  let cmd = withoutMessages(command.trim(), shell);
  if (!cmd) return ask("пустая команда");
  if (cmd.length > 2000) return ask("слишком длинная команда");
  if (/<<|<\(|>\(/.test(cmd)) return ask("heredoc или подстановка процесса");
  // $TEMP, $env:TEMP и %TEMP% раскрываются в путь временной папки, если команда сама их не меняет.
  if (!TEMP_REASSIGNED.test(cmd)) cmd = cmd.replace(new RegExp(TEMP_VAR, "gi"), () => (commandTemp.getStore() ?? TMP).replace(/\\/g, "/"));
  if (shell === "powershell") cmd = cmd.replace(/(-Confirm):\$(?:false|true)\b/gi, "$1");
  const cleaned = cmd.replace(harmlessRedirect(shell), " ");
  const piped: boolean[] = [];
  const parts = split(cleaned, shell, piped);
  if (typeof parts === "string") return ask(parts);
  if (!parts.length) return ask("пустая команда");
  const ctx: Ctx = { root: path.resolve(root), cwd: path.resolve(root), ...(o.readOnly ? { reads: o.reads, projectRead: o.projectRead } : {}) };
  const labels: string[] = [];
  for (const [k, words] of parts.entries()) {
    const v = partVerdict(words, ctx, shell, { readOnly: o.readOnly === true, feeds: piped[k + 1] === true });
    if (v.issue) return ask(v.issue);
    if (!labels.includes(v.label)) labels.push(v.label);
  }
  return { safe: true, reason: labels.join(", ") };
}

/** У команд Codex в ролях чтения даже TEMP за границей проекта закрыта.
 * Чужая рабочая копия должна быть зарегистрирована в обе стороны, включая реальный путь. */
export function projectCommand(command: string, cwd: string, dir: string): Verdict {
  const root = placeKey(cwd);
  const allowed = (abs: string) => {
    const real = placeKey(abs);
    if (path.relative(abs, real)) return false;
    if (insideDir(real, root)) return true;
    const a = gitRoot(root), b = gitRoot(real);
    return !!a && !!b && a !== b && repoRoots(a).some(r => !path.relative(r, b)) &&
      repoRoots(b).some(r => !path.relative(r, a));
  };
  if (!path.isAbsolute(dir) || !allowed(dir)) return ask("рабочая папка вне проекта и его рабочих копий либо путь проходит через ссылку");
  return classifyCommand(command, dir, "powershell", { readOnly: true, projectRead: allowed });
}

// ---------- Текст, который команда хранит или ищет, а не выполняет ----------
// Жёсткий список ищет слова по тексту команды. Сообщение коммита, шаблон поиска и текст замены в файле
// слов не выполняют: упоминание «git push» или адреса ядра в них — не действие. Такие куски перед поиском
// заменяются пробелами. Так же вырезаются текст, который cat через heredoc пишет в файл-заметку (.md, .txt, .log),
// и имя файла у «node --check»: он его разбирает, а не запускает. Всё, что команда печатает или выполняет (echo, интерпретаторы, подстановки),
// остаётся под правилами. Разбор не удался или встретил вложенную подстановку — ничего не вырезается.

interface Word {
  text: string;
  start: number;
  end: number;
  /** Цель перенаправления или here-string: не аргумент команды. */
  redir?: boolean;
  /** Слово целиком — "$(cat <<'EOF' … EOF)": текст сообщения, а не подстановка. */
  doc?: boolean;
  /** В слове подстановка "$(…)", которая выполняется (кроме cygpath — та только меняет запись пути): его не вырезать и не раскрывать. */
  dyn?: boolean;
}
interface Doc {
  /** Оператор «<<» вместе с разделителем. */
  opStart: number;
  opEnd: number;
  /** Тело без строки-разделителя. */
  start: number;
  end: number;
  /** Конец строки-разделителя. */
  closeEnd: number;
  /** Разделитель в кавычках: подстановок в теле нет. */
  quoted: boolean;
}
interface Seg {
  words: Word[];
  docs: Doc[];
  /** Вывод внутри скобок, подстановки или с перенаправлением не подтверждает чтение агентом. */
  captured?: boolean;
  /** Вывод команды уходит дальше: в конвейер, в подстановку или в скобки. Что она печатает, может быть выполнено. */
  fed: boolean;
  /** Среди аргументов стоит подстановка или скобка отдельным словом: слова после неё разбор относит к другой команде. */
  cut?: boolean;
  /** Оператор перед этой простой командой: «&&» — она выполнится, только если предыдущая удалась. У первой — «;». */
  op?: ";" | "&&" | "||" | "|" | "bg";
}
type Span = [number, number];

/** Обычная запись сообщения коммита у Claude Code: -m "$(cat <<'EOF' … EOF)". Разделитель в кавычках — тело буквальное. */
const CAT_DOC = /^"\$\(cat\s+<<-?\s*(['"])(\w+)\1[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\2[ \t]*\r?\n?[ \t]*\)"/;
/** $(cygpath -w путь): только перевод записи пути (Git Bash ↔ Windows), путь — в кавычках без подстановок или одним словом. */
const CYGPATH = /\$\(cygpath\s+-[wum]\s+(?:"([^"`]*)"|([^\s"'`()]+))\s*\)/g;

/**
 * Конец подстановки "$(…)" внутри двойных кавычек: индекс закрывающей скобки или -1, если её не найти уверенно
 * (обратные кавычки, heredoc, незакрытое). i — первый знак после «$(». Внутри свои кавычки и вложенные $(…).
 */
function substEnd(cmd: string, i: number): number {
  let depth = 1;
  for (; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (c === "\\") i++;
    else if (c === "'") {
      i = cmd.indexOf("'", i + 1);
      if (i === -1) return -1;
    } else if (c === '"') {
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        if (cmd[i] === "\\") i++;
        else if (cmd[i] === "$" && cmd[i + 1] === "(") {
          i = substEnd(cmd, i + 2);
          if (i === -1) return -1;
        } else if (cmd[i] === "`") return -1;
      }
      if (i >= cmd.length) return -1;
    } else if (c === "`" || (c === "<" && cmd[i + 1] === "<")) return -1;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/**
 * Терпимый разбор на простые команды и слова с позициями в исходном тексте. null — текст разобрать нельзя
 * (незакрытая кавычка, подстановка внутри двойных кавычек, here-string PowerShell): тогда ничего не вырезается.
 * comments — сюда складываются комментарии («#…» до конца строки).
 */
function lex(cmd: string, shell: Shell, comments: Span[] = []): Seg[] | null {
  const bash = shell === "bash";
  // границы строк с типографской кавычкой у PowerShell другие (PS_QUOTE): «текст» мог бы оказаться командой
  if (!bash && PS_QUOTE.test(cmd)) return null;
  const segs: Seg[] = [];
  let seg: Seg = { words: [], docs: [], fed: false };
  // слово собирается через open/endWord: поле объекта, а не переменная, чтобы тип не сужался до null после замыканий
  const cur: { w: Word | null } = { w: null };
  let redirNext = false;
  let depth = 0;
  let tick = false;
  const waiting: { seg: Seg; delim: string; quoted: boolean; strip: boolean; opStart: number; opEnd: number }[] = [];
  const open = (i: number): Word => (cur.w ??= { text: "", start: i, end: i });
  const endWord = (i: number) => {
    const w = cur.w;
    if (!w) return;
    w.end = i;
    if (redirNext) w.redir = true;
    redirNext = false;
    seg.words.push(w);
    cur.w = null;
  };
  // оператор перед следующей простой командой; скобки его не меняют: в `a && (b)` перед b стоит &&
  let op: Seg["op"] = ";";
  const endSeg = (i: number, piped = false, next: Seg["op"] | null = ";") => {
    endWord(i);
    if (piped) seg.fed = true;
    if (seg.words.length) {
      if (depth || tick) seg.captured = true;
      seg.op = op;
      segs.push(seg);
      if (next) op = next;
    } else if (next && next !== ";") op = op === "&&" && next === "&&" ? "&&" : next;
    seg = { words: [], docs: [], fed: depth > 0 || tick };
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    const next = cmd[i + 1];
    if (c === "'") {
      const cw = open(i);
      let from = i + 1;
      for (;;) {
        const e = cmd.indexOf("'", from);
        if (e === -1) return null;
        cw.text += cmd.slice(from, e);
        // в PowerShell две одинарные кавычки подряд — кавычка внутри строки
        if (!bash && cmd[e + 1] === "'") {
          cw.text += "'";
          from = e + 2;
          continue;
        }
        i = e;
        break;
      }
      continue;
    }
    if (bash && c === "$" && next === "'") {
      const cw = open(i);
      let j = i + 2;
      for (; j < cmd.length && cmd[j] !== "'"; j++) {
        if (cmd[j] === "\\") j++;
        cw.text += cmd[j] ?? "";
      }
      if (j >= cmd.length) return null;
      i = j;
      continue;
    }
    if (c === '"') {
      const cw = open(i);
      const doc = bash ? CAT_DOC.exec(cmd.slice(i)) : null;
      if (doc) {
        cw.text += doc[3];
        cw.doc = true;
        i += doc[0].length - 1;
        continue;
      }
      let j = i + 1;
      for (; j < cmd.length; j++) {
        const d = cmd[j]!;
        // подстановка внутри кавычек открывает свои кавычки: в bash её конец ищется (substEnd), и она остаётся частью
        // слова с пометкой dyn; не нашёлся конец, обратные кавычки и PowerShell — границы слов дальше ненадёжны
        if (bash && d === "$" && cmd[j + 1] === "(") {
          const end = substEnd(cmd, j + 2);
          if (end === -1) return null;
          const sub = cmd.slice(j, end + 1);
          if (sub.replace(CYGPATH, "") !== "") cw.dyn = true;
          cw.text += sub;
          j = end;
          continue;
        }
        if ((d === "$" && cmd[j + 1] === "(") || (bash && d === "`")) return null;
        if ((bash ? d === "\\" : d === "`") && j + 1 < cmd.length) {
          // В двойных кавычках Bash сохраняет обратную косую перед обычной буквой, в том числе в путях Windows.
          if (bash && cmd[j + 1] === "\n") { j++; continue; }
          if (bash && !/[$\x60"\\]/.test(cmd[j + 1]!)) { cw.text += d; continue; }
          cw.text += cmd[++j];
          continue;
        }
        if (d === '"') {
          if (!bash && cmd[j + 1] === '"') {
            cw.text += '"';
            j++;
            continue;
          }
          break;
        }
        cw.text += d;
      }
      if (j >= cmd.length) return null;
      i = j;
      continue;
    }
    if ((bash && c === "\\") || (!bash && c === "`")) {
      // экранирование; перевод строки после него — продолжение той же команды: слова он не начинает
      const eol = next === "\n" ? 1 : !bash && next === "\r" && cmd[i + 2] === "\n" ? 2 : 0;
      if (!eol) open(i).text += next ?? "";
      i += eol || 1;
      continue;
    }
    if (!bash && c === "@" && (next === "'" || next === '"')) return null;
    if (bash && c === "<" && next === "<" && cmd[i + 2] !== "<") {
      let j = i + 2;
      const strip = cmd[j] === "-";
      if (strip) j++;
      while (cmd[j] === " " || cmd[j] === "\t") j++;
      let delim: string;
      let quoted = false;
      const q = cmd[j];
      if (q === "'" || q === '"') {
        const e = cmd.indexOf(q, j + 1);
        if (e === -1) return null;
        delim = cmd.slice(j + 1, e);
        quoted = true;
        j = e + 1;
      } else {
        if (q === "\\") {
          quoted = true;
          j++;
        }
        const m = /^[\w.-]+/.exec(cmd.slice(j));
        if (!m) return null;
        delim = m[0];
        j += delim.length;
      }
      endWord(i);
      waiting.push({ seg, delim, quoted, strip, opStart: i, opEnd: j });
      i = j - 1;
      continue;
    }
    // «&>» — перенаправление обоих потоков, а не конец команды
    if (bash && c === "&" && next === ">") {
      seg.captured = true;
      endWord(i);
      while (cmd[i + 1] === ">") i++;
      redirNext = true;
      continue;
    }
    if (c === "<" || c === ">") {
      if (c === ">") seg.captured = true;
      // блочный комментарий PowerShell «<# … #>» может кончиться посреди строки
      if (!bash && c === "<" && next === "#") return null;
      // номер потока перед «>» — не слово команды
      if (cur.w && /^\d*$/.test(cur.w.text) && cur.w.start + cur.w.text.length === i) cur.w = null;
      else endWord(i);
      while (cmd[i + 1] === ">" || cmd[i + 1] === "<") i++;
      if (cmd[i + 1] === "&") {
        i++;
        while (/[\d-]/.test(cmd[i + 1] ?? "")) i++;
      } else redirNext = true;
      continue;
    }
    if (c === "\n" && waiting.length) {
      endSeg(i);
      let pos = i + 1;
      for (const h of waiting) {
        let line = pos;
        for (;;) {
          let eol = cmd.indexOf("\n", line);
          if (eol === -1) eol = cmd.length;
          const text = cmd.slice(line, eol).replace(/\r$/, "");
          if ((h.strip ? text.replace(/^\t+/, "") : text) === h.delim) {
            h.seg.docs.push({ opStart: h.opStart, opEnd: h.opEnd, start: pos, end: line, closeEnd: eol, quoted: h.quoted });
            pos = Math.min(cmd.length, eol + 1);
            break;
          }
          if (eol >= cmd.length) return null;
          line = eol + 1;
        }
      }
      waiting.length = 0;
      i = pos - 1;
      continue;
    }
    // Комментарий: оболочка его пропускает, команда продолжается со следующей строки. В bash «#» начинает его только с
    // начала слова: `$(date)#1` и `>&2#x` — одно слово, строка после него выполняется, а внутри обратных кавычек
    // комментарий кончается вместе с ними. Конец слова за подстановкой разбор не ведёт — судит весь текст
    if (c === "#" && !cur.w) {
      if (bash && (tick || (i > 0 && !" \t\n;|&(".includes(cmd[i - 1]!)))) return null;
      const from = i;
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++;
      comments.push([from, i + 1]);
      continue;
    }
    if (bash && (c === "{" || c === "}")) {
      // Скобка как часть слова: ${ИМЯ}, {}, stash@{0}, src/{a,b}. Раскрытие ({a,b}, {1..3}) — несколько слов вместо одного:
      // такое слово не литерал. Блок команд «{ …; }», раскрытие на месте программы и вложенное — разбор расходится с оболочкой
      const m = /^\{[^\s{}"'`$;|&<>()\\]*\}/.exec(cmd.slice(i)) ?? (cmd[i - 1] === "$" && cur.w ? /^\{[A-Za-z_!#][^{}"'`$\n\\]*\}/.exec(cmd.slice(i)) : null);
      if (!m || (!cur.w && !seg.words.length)) return null;
      const cw = open(i);
      cw.text += m[0];
      if (cmd[i - 1] !== "$" && /,|\.\./.test(m[0])) cw.dyn = true;
      i += m[0].length - 1;
      continue;
    }
    // одиночный \r — не перевод строки: здесь разбор тоже разошёлся бы с оболочкой
    if (c === "\r" && next !== "\n") return null;
    if (";|&\n\r(){}".includes(c) || (bash && c === "`")) {
      // «|» и «|&» отдают вывод следующей команде; «||» — нет
      const and = c === "&" && (next === "&" || cmd[i - 1] === "&");
      const pipe = c === "|" && next !== "|" && cmd[i - 1] !== "|";
      if (c === "(" || (c === "`" && !tick)) {
        // подстановка посреди слова — его часть; отдельным словом — ещё один аргумент, за которым могут стоять другие
        if (cur.w) cur.w.dyn = true;
        else if (seg.words.length) seg.cut = true;
      }
      endSeg(i, pipe, and ? "&&" : c === "&" ? "bg" : c === "|" ? (pipe ? "|" : "||") : "(){}`".includes(c) ? null : ";");
      if (c === "(" || c === "{") depth++;
      else if (c === ")" || c === "}") depth = Math.max(0, depth - 1);
      else if (c === "`") tick = !tick;
      seg.fed = depth > 0 || tick;
      continue;
    }
    if (c === " " || c === "\t") {
      endWord(i);
      continue;
    }
    open(i).text += c;
  }
  if (waiting.length) return null;
  endSeg(cmd.length);
  return segs;
}

/** Имя программы простой команды и её аргументы: без переменных окружения перед ней и целей перенаправления. */
function progOf(seg: Seg): { prog: string; args: Word[] } {
  const ws = seg.words.filter((x) => !x.redir);
  let k = 0;
  while (k < ws.length && /^[A-Za-z_]\w*=/.test(ws[k]!.text)) k++;
  const prog = path.basename((ws[k]?.text ?? "").replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/, "");
  return { prog, args: ws.slice(k + 1) };
}

/** Общие ключи git, у которых значение стоит следующим словом. Те же — в GIT, который ищет подкоманду по тексту. */
const GIT_VALUED = String.raw`-[Cc]|--(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source)`;
const GIT_VALUED_WORD = new RegExp(`^(?:${GIT_VALUED})$`);

const RIMRAF = /^rimraf(?:@\S+)?$/;

/**
 * Программа простой команды для поиска удаления: без служебных слов оболочки (`then rm …`), обёрток (`time`, `timeout 60`,
 * `command`, `sudo`) и запуска пакета (`npx --yes rimraf@5 dist`). Ключ обёртки, которого разбор не знает, — программой
 * остаётся сама обёртка: удаление под ней ищет регулярка, а цель остаётся нераскрытой.
 */
function deleterOf(seg: Seg): { prog: string; args: Word[] } {
  const at = (ws: Word[]) => progOf({ ...seg, words: ws });
  let cur = at(shellWords(seg).ws);
  for (;;) {
    const { prog, args } = cur;
    let k = 0;
    if (prog === "time") k = args[0]?.text === "-p" ? 1 : 0;
    else if (prog === "timeout") {
      while (/^-/.test(args[k]?.text ?? "")) k += /^-[ks]$/.test(args[k]!.text) ? 2 : 1;
      if (!/^\d+(?:\.\d+)?[smhd]?$/.test(args[k++]?.text ?? "")) return cur;
    } else if (/^(?:npx|bunx|pnpm|yarn)$/.test(prog)) {
      if (prog === "pnpm" || prog === "yarn") if (args[k++]?.text !== "dlx") return cur;
      while (/^(?:-y|--yes)$/.test(args[k]?.text ?? "")) k++;
      return RIMRAF.test(args[k]?.text ?? "") ? { prog: "rimraf", args: args.slice(k + 1) } : cur;
    } else if (prog !== "command" && prog !== "sudo") return cur;
    if (!args[k] || args[k]!.text.startsWith("-")) return cur;
    cur = at(args.slice(k));
  }
}

/** Подкоманда git после общих ключей и её аргументы. */
function gitSub(args: Word[]): { sub: string; rest: Word[] } {
  let a = 0;
  while (a < args.length && args[a]!.text.startsWith("-")) a += GIT_VALUED_WORD.test(args[a]!.text) ? 2 : 1;
  return { sub: args[a]?.text ?? "", rest: args.slice(a + 1) };
}

/**
 * Сообщение коммита или слияния: значение -m и тело heredoc у «git commit -F -». Git печатает заголовок коммита,
 * поэтому сообщение — текст, только пока вывод команды никуда не уходит: не в конвейер, не в подстановку, не в файл.
 */
function messageSpans(seg: Seg, cmd: string): Span[] {
  const { prog, args } = progOf(seg);
  if (prog !== "git" || seg.fed || seg.words.some((x) => x.redir)) return [];
  const { sub, rest } = gitSub(args);
  if (sub !== "commit" && sub !== "merge") return [];
  const out: Span[] = [];
  let fromStdin = false;
  for (let r = 0; r < rest.length; r++) {
    const t = rest[r]!.text;
    if (/^-[a-zA-Z]*m$/.test(t) || t === "--message") {
      const v = rest[++r];
      if (v) out.push([v.start, v.end]);
    } else if (t.startsWith("--message=")) out.push([rest[r]!.start, rest[r]!.end]);
    else if (((t === "-F" || t === "--file") && rest[r + 1]?.text === "-") || t === "--file=-" || t === "-F-") fromStdin = true;
  }
  // тело без кавычек у разделителя раскрывает $( ) и обратные кавычки: это уже не текст
  if (sub === "commit" && fromStdin) for (const d of seg.docs) if (d.quoted || !/[$`]/.test(cmd.slice(d.start, d.end))) out.push([d.start, d.end]);
  return out;
}

const GREP_BOOL: Record<string, RegExp> = { grep: /^-[rRnHhilLcwxvoEFPqsIzaUbT0-9]+$/, rg: /^-[nNHiSsFwxvlcouUPLp.0-9]+$/ };
const GREP_LONG = /^--(?:color|colour|line-number|recursive|ignore-case|no-messages|with-filename|no-filename|count|files-with-matches|files-without-match|only-matching|fixed-strings|extended-regexp|perl-regexp|word-regexp|line-regexp|invert-match|text|null|hidden|no-ignore|no-heading|heading|smart-case|case-sensitive|multiline|include|exclude|exclude-dir|glob|type|max-count|context|after-context|before-context)(?:=.*)?$/;

/**
 * Слова-шаблоны поиска у grep и rg. Шаблон определяется только при знакомых ключах: при любом незнакомом —
 * пусто, и команда проверяется целиком. Иначе за шаблон можно выдать путь к файлу (grep -f список ФАЙЛ).
 */
function grepPatterns(args: Word[], flavor: "grep" | "rg"): Word[] {
  const byFlag: Word[] = [];
  let first: Word | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!.text;
    if (a === "--") {
      first ??= args[i + 1] ?? null;
      break;
    }
    if (a === "-e" || a === "--regexp") {
      const v = args[++i];
      if (!v) return [];
      byFlag.push(v);
    } else if (a.startsWith("--regexp=")) byFlag.push(args[i]!);
    else if (/^-[ABCm]$/.test(a)) {
      if (!/^\d+$/.test(args[++i]?.text ?? "")) return [];
    } else if (flavor === "rg" && /^-[gtT]$/.test(a)) i++;
    else if (a.startsWith("-") && a !== "-") {
      if (!GREP_BOOL[flavor]!.test(a) && !GREP_LONG.test(a)) return [];
    } else first ??= args[i]!;
  }
  return byFlag.length ? byFlag : first ? [first] : [];
}

/**
 * Скрипт sed или perl — только замены s/…/…/ без выполнения кода. У sed это ключи замены e и w, у perl — ключ e,
 * обратные кавычки, блоки кода в шаблоне и любые переменные, кроме номеров групп ($1): индекс $h{…} — уже выражение.
 */
function pureSubst(script: string, kind: "sed" | "perl"): boolean {
  let s = script.trim();
  if (!s) return false;
  while (s) {
    const head = /^(?:(?:\d+|\$)(?:,(?:\d+|\$))?)?s([^\w\s\\([{<])/.exec(s);
    if (!head) return false;
    const d = head[1]!;
    let i = head[0].length;
    for (let part = 0; part < 2; part++) {
      const from = i;
      while (i < s.length && s[i] !== d) i += s[i] === "\\" ? 2 : 1;
      if (i >= s.length) return false;
      const body = s.slice(from, i);
      if (kind === "perl" && (/`|@[\w{[$:]|\(\?\??\{/.test(body) || /\$(?![0-9)|]|$)/.test(body))) return false;
      i++;
    }
    const flags = /^[a-zA-Z0-9]*/.exec(s.slice(i))![0];
    if (!(kind === "sed" ? /^[gIiMmp0-9]*$/ : /^[gimsx]*$/).test(flags)) return false;
    s = s.slice(i + flags.length).trimStart();
    if (!s) break;
    if (s[0] !== ";") return false;
    s = s.slice(1).trimStart();
  }
  return true;
}

/** Текст замены в файле на месте (sed -i, perl -pi -e): он записывается в файл, как правка Edit, и не печатается. */
function substSpans(prog: string, args: Word[]): Span[] {
  const scripts: Word[] = [];
  let inPlace = false;
  if (prog === "sed") {
    let first: Word | null = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!.text;
      if (a === "-e" || a === "--expression") {
        const v = args[++i];
        if (!v) return [];
        scripts.push(v);
      } else if (/^-[nErsi]+$/.test(a) || a === "--in-place") inPlace ||= a === "--in-place" || a.includes("i");
      else if (a.startsWith("-")) return [];
      else first ??= args[i]!;
    }
    if (!scripts.length && first) scripts.push(first);
    return inPlace && scripts.length && scripts.every((x) => pureSubst(x.text, "sed")) ? scripts.map((x): Span => [x.start, x.end]) : [];
  }
  // perl: только ключи -p, -i, -l, -0… и один -e со скриптом
  let print = false;
  for (let i = 0; i < args.length; i++) {
    const m = /^-(?:0[0-7]*)?([pil]*)(e?)$/.exec(args[i]!.text);
    if (!m) {
      if (args[i]!.text.startsWith("-")) return [];
      continue;
    }
    print ||= m[1]!.includes("p");
    inPlace ||= m[1]!.includes("i");
    if (m[2]) {
      const v = args[++i];
      if (!v || scripts.length) return [];
      scripts.push(v);
    }
  }
  return print && inPlace && scripts.length === 1 && pureSubst(scripts[0]!.text, "perl") ? [[scripts[0]!.start, scripts[0]!.end]] : [];
}

/** Файл-заметка: текст в нём лежит, сам по себе он не выполняется (в отличие от скрипта, package.json или настроек CI). */
const NOTE_FILE = /\.(?:md|txt|log)$/i;

/**
 * Тело heredoc у «cat > заметка.md <<'EOF'» и «cat >> …»: текст записывается в файл, как правка Write, и не печатается.
 * Только когда весь вывод cat уходит в один файл-заметку, тело буквальное (разделитель в кавычках или в теле нет
 * подстановок) и этот файл в команде больше нигде не назван: записать и тут же выполнить его той же командой нельзя.
 */
function noteDocSpans(seg: Seg, args: Word[], cmd: string, tempVars: boolean): Span[] {
  if (seg.fed || args.length || seg.docs.length !== 1) return [];
  const redirs = seg.words.filter((x) => x.redir);
  const target = redirs[0];
  // одно перенаправление, и это вывод самого cat: «>» или «>>» без номера потока и без «&»
  if (redirs.length !== 1 || !target || !/(?:^|[^\d&>|])>{1,2}[ \t]*$/.test(cmd.slice(0, target.start))) return [];
  const name = path.basename(target.text.replace(/\\/g, "/")).toLowerCase();
  // Заметка в любой папке или любой файл во временной папке (скрипт, который исполнитель запустит отдельной командой:
  // тогда эта команда и проверяется). Скрипт, записанный в файл, правила не видят — остаточный риск в security.md
  if (!NOTE_FILE.test(name) && !isTempTarget(target.text, tempVars)) return [];
  const d = seg.docs[0]!;
  if (!d.quoted && /[$`]/.test(cmd.slice(d.start, d.end))) return [];
  const rest = (cmd.slice(0, d.start) + cmd.slice(d.closeEnd)).toLowerCase();
  return rest.split(name).length === 2 ? [[d.start, d.end]] : [];
}

/**
 * «node --check файл» только разбирает синтаксис и файл не запускает: слово deploy в его имени — не деплой.
 * Ровно один ключ и один файл: любой другой ключ (--import, --require, -e) уже что-то выполняет.
 */
/** Код запускает процесс: тогда удаление и сервер в нём — действие, а не текст. */
const SPAWNS = /child_process|\bexec(?:Sync|File|FileSync)?\s*\(|\bspawn(?:Sync)?\s*\(|\bfork\s*\(|\bexeca\b|\bsubprocess\b|\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*)\b|\bPopen\b|\bshell_exec\b|\bDeno\s*\.\s*(?:run|Command)\b|\bBun\s*\.\s*(?:spawn|\$)|\bzx\b|\$`/;
// Интерпретатор может снять обратные косые внутри строк уже после разбора оболочкой.
const spawnsProcess = (code: string) => SPAWNS.test(code) || SPAWNS.test(code.replaceAll("\\", ""));
const INTERPRETERS = new Set(["node", "nodejs", "deno", "bun", "python", "python3", "py"]);

/**
 * Код интерпретатора в самой команде: `node -e "…"`, `python -c "…"`, тело heredoc у `python3 - <<'EOF'` и `node <<'EOF'`.
 * Если в коде нет запуска процесса (SPAWNS), правила удаления и сервера его не читают: `rm -rf` и `ssh` там — строки
 * (примеры в тестах, текст отчёта). Правила ядра читают его всегда.
 */
function codeSpans(seg: Seg, prog: string, args: Word[], cmd: string): Span[] {
  if (!INTERPRETERS.has(prog)) return [];
  const out: Span[] = [];
  const python = prog.startsWith("py");
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!.text;
    const code = python ? a === "-c" : a === "-e" || a === "--eval" || a === "-p" || a === "--print" || (prog === "deno" && a === "eval");
    if (code && args[i + 1]) {
      const w = args[i + 1]!;
      if (!w.dyn && !spawnsProcess(w.text)) out.push([w.start, w.end]);
      break;
    }
  }
  // Скрипт со стандартного входа: без аргументов или «-»; тело буквальное
  if (!out.length && seg.docs.length === 1 && args.every((x) => x.text === "-")) {
    const d = seg.docs[0]!;
    const body = cmd.slice(d.start, d.end);
    if ((d.quoted || !/[$`]/.test(body)) && !spawnsProcess(body)) out.push([d.start, d.end]);
  }
  return out;
}

function syntaxCheckSpans(args: Word[]): Span[] {
  if (args.length !== 2 || !/^(?:--check|-c)$/.test(args[0]!.text)) return [];
  const file = args[1]!;
  return /^[\w./\\:-]+\.(?:[mc]?js|[mc]?ts)$/i.test(file.text) ? [[file.start, file.end]] : [];
}

/**
 * Стенд ядра на временных данных: обе папки стенда (STAND_DIRS) указывают во временную, JARVIS_PORT — не порт ядра.
 * Настоящих хранилища, настроек и памяти такой запуск не видит, поэтому его JARVIS_PORT под правило ядра не попадает.
 * Присваивание без export действует только в своей простой команде. Значение раскрывается, как цель удаления
 * (expandWord): переменная из этой же команды (`S="$TEMP/st"; LOCALAPPDATA="$S"`), `$TEMP`, `$(cygpath -w …)`.
 */
function standSpans(segs: Seg[], tempVars: boolean, cmd: string, shell: Shell): Span[] {
  const out: Span[] = [];
  const shared = new Set<string>(); // папки стенда, заданные до конца команды: export и $env:
  const { walk, step } = walker(segs, cmd, shell, tempVars, () => true);
  for (const [k, seg] of segs.entries()) {
    const ws = seg.words;
    const own = new Set(shared);
    const keep = ws[0]?.text === "export" || ws.some((x) => /^\$env:/i.test(x.text));
    const ports: Span[] = [];
    for (let i = 0; i < ws.length; i++) {
      // «ИМЯ=значение» одним словом или «$env:ИМЯ = значение» тремя
      const one = /^(?:\$env:)?(LOCALAPPDATA|JARVIS_MEMORY|JARVIS_PORT)=(.*)$/i.exec(ws[i]!.text);
      const spaced = !one && ws[i + 1]?.text === "=" && ws[i + 2] ? /^\$env:(LOCALAPPDATA|JARVIS_MEMORY|JARVIS_PORT)$/i.exec(ws[i]!.text) : null;
      if (!one && !spaced) continue;
      const name = (one ?? spaced)![1]!.toUpperCase();
      const value = one ? one[2]! : ws[i + 2]!.text;
      const end = one ? ws[i]!.end : ws[i + 2]!.end;
      if (STAND_DIRS.includes(name)) {
        const w = one ? { ...ws[i]!, text: value, start: ws[i]!.start + ws[i]!.text.length - value.length } : ws[i + 2]!;
        const dir = expandWord(w, cmd, walk, tempVars);
        const temp = dir !== null && isTempTarget(dir, false);
        for (const set of keep ? [own, shared] : [own]) temp ? set.add(name) : set.delete(name);
      } else if (/^\d+$/.test(value) && !CORE_PORTS.has(value)) ports.push([ws[i]!.start, end]);
      if (spaced) i += 2;
    }
    if (STAND_DIRS.every((n) => own.has(n))) out.push(...ports);
    step(k);
  }
  return out;
}

interface Inert {
  segs: Seg[];
  spans: Span[];
  messages: Span[];
  code: Span[];
  remote: Span[];
  names: Span[];
}

/**
 * Куски команды, которые хранятся или ищутся, комментарии и команды удаления своих временных файлов. del — удаление сверяется
 * с диском: своё (временная папка, рабочие копии репозитория запуска, без ссылок наружу) тоже не действие для жёсткого списка.
 */
function inertSpans(cmd: string, shell: Shell, del?: DeleteCtx): Inert | null {
  const comments: Span[] = [];
  const segs = lex(cmd, shell, comments);
  if (!segs) return null;
  const tempVars = !TEMP_REASSIGNED.test(cmd);
  const spans: Span[] = [...comments, ...standSpans(segs, tempVars, cmd, shell)];
  const messages: Span[] = [];
  const code: Span[] = [];
  const remote: Span[] = [];
  const names: Span[] = [];
  const { walk, step } = walker(segs, cmd, shell, tempVars, del?.exists ?? (() => true));
  for (const [k, seg] of segs.entries()) {
    const { prog, args } = progOf(seg);
    if (del) step(k);
    messages.push(...messageSpans(seg, cmd));
    code.push(...codeSpans(seg, prog, args, cmd));
    remote.push(...remoteSpans(seg, prog, args, cmd));
    names.push(...nameSpans(prog, args));
    if (prog === "grep" || prog === "egrep" || prog === "fgrep") spans.push(...grepPatterns(args, "grep").map((x): Span => [x.start, x.end]));
    else if (prog === "rg") spans.push(...grepPatterns(args, "rg").map((x): Span => [x.start, x.end]));
    else if (prog === "git" && gitSub(args).sub === "grep") spans.push(...grepPatterns(gitSub(args).rest, "grep").map((x): Span => [x.start, x.end]));
    else if (prog === "select-string" || prog === "sls") {
      const p = args.findIndex((x) => /^-Pattern$/i.test(x.text));
      if (p !== -1 && args[p + 1]) spans.push([args[p + 1]!.start, args[p + 1]!.end]);
    } else if (prog === "sed" || prog === "perl") spans.push(...substSpans(prog, args));
    else if (prog === "cat") spans.push(...noteDocSpans(seg, args, cmd, tempVars));
    else if (prog === "node") spans.push(...syntaxCheckSpans(args));
    else {
      // Без проверки диска — удаление своих временных файлов по буквальному пути; с ней (решение политики) — любая своя
      // цель, и временная тоже только без ссылок внутри: rm -rf стенда с junction на живую папку чистит ту папку
      const d = deleterOf(seg);
      const purge = del && purgeTarget(prog, args);
      const own = purge
        ? ownDeletion(seg, [purge], cmd, walk, del, tempVars)
        : DELETERS.has(d.prog) && d.args.length > 0 && (del ? ownDeletion(seg, d.args, cmd, walk, del, tempVars) : !seg.cut && seg.words.every((x) => !x.redir) && tempDeletion(d.args.map((x) => x.text), tempVars));
      if (own) spans.push([seg.words[0]!.start, seg.words.at(-1)!.end]);
    }
  }
  spans.push(...messages);
  // Подстановка выполняется: кусок, который её задевает, не вырезается (сообщение коммита с $(…), шаблон grep с $(…))
  const dyn = segs.flatMap((s) => s.words.filter((w) => w.dyn)).map((w): Span => [w.start, w.end]);
  const live = ([a, b]: Span) => !dyn.some(([s, e]) => s < b && a < e);
  return { segs, spans: spans.filter(live), messages: messages.filter(live), code: code.filter(live), remote: remote.filter(live), names: names.filter(live) };
}

/** Программы, у которых аргументы — имена файлов и папок, а не команда. */
const NAME_READERS = new Set(["cat", "ls", "head", "tail", "wc", "stat", "diff", "tree", "cd", "which", "mkdir", "get-content", "gc", "type", "get-childitem", "gci", "dir", "test-path", "set-location", "sl"]);
const GIT_NAMES = new Set(["add", "switch", "checkout", "diff", "log", "show", "branch"]);
/** Файл теста: слово deploy в его имени называет то, что проверяют. */
const TEST_FILE = /^(?:[\w.@:-]*[\\/])*(?:test_[\w-]+\.py|[\w.-]+\.(?:test|spec)\.[mc]?[jt]sx?)$/i;

/**
 * Имена, которые не запускаются: аргументы читающих программ (`cat docs/netlify-deploy.md`, `which ssh`), ветки и пути у
 * git (`git switch feature/netlify-deploy`), пакеты у `npm install`, файлы тестов. Их не читают только правила деплоя и
 * сервера; остальные правила и правила ядра видят их как раньше.
 */
function nameSpans(prog: string, args: Word[]): Span[] {
  const all = (ws: Word[]) => ws.map((w): Span => [w.start, w.end]);
  if (NAME_READERS.has(prog)) return all(args);
  if (prog === "git") {
    const { sub, rest } = gitSub(args);
    return GIT_NAMES.has(sub) ? all(rest) : [];
  }
  if (/^(?:npm|pnpm|yarn|bun)$/.test(prog) && /^(?:install|i|add|ci|uninstall|remove)$/.test(args.find((x) => !x.text.startsWith("-"))?.text ?? "")) return all(args);
  return all(args.filter((w) => TEST_FILE.test(w.text)));
}

/** Ключи ssh со значением (следующим словом или слитно: -p22) и ключи без значения, которые можно склеивать (-tt). */
const SSH_VALUED = "BbcDEeFIiJLlmOoPpQRSWw";
const SSH_FLAGS = /^-[46AaCfGgKkMNnqsTtVvXxYy]+$/;

/**
 * Удалённая команда ssh к чужому узлу: слова после узла и тело heredoc, которое уходит на сервер. Её выполняет сервер,
 * поэтому правило удаления её не ищет (`ssh srv 'rm -rf /root/x'` — действие на сервере, а не удаление на этой машине);
 * остальные правила и правила ядра видят её как раньше. Узел этой машины (localhost, 127.*, своё имя), незнакомый ключ
 * ssh и узел-переменная — не вырезается: удаление остаётся локальным.
 * ponytail: псевдоним из ~/.ssh/config, ведущий на эту же машину, отсюда не виден — как и у sshReadOnly.
 */
function remoteSpans(seg: Seg, prog: string, args: Word[], cmd: string): Span[] {
  if (prog !== "ssh") return [];
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i]!.text;
    if (a === "--") {
      i++;
      break;
    }
    if (!a.startsWith("-")) break;
    if (a.length === 2 && SSH_VALUED.includes(a[1]!)) i++;
    else if (!(a.length > 2 && SSH_VALUED.includes(a[1]!)) && !SSH_FLAGS.test(a)) return [];
  }
  const host = args[i];
  if (!host || host.dyn || !SSH_HOST.test(host.text) || localHost(host.text)) return [];
  const out: Span[] = args.slice(i + 1).map((w): Span => [w.start, w.end]);
  // Скрипт серверу со стандартного входа: тело буквальное, иначе подстановки в нём выполнит эта машина
  for (const d of seg.docs) if (d.quoted || !/[$`]/.test(cmd.slice(d.start, d.end))) out.push([d.start, d.end]);
  return out;
}

/** Удаление рекурсивное: ключ рекурсии у rm, Remove-Item и его сокращений, /s у rmdir и del (//s из Git Bash), rimraf. */
function recursiveDelete(prog: string, args: Word[]): boolean {
  if (prog === "rimraf") return true;
  return args.some((x) => (prog === "rm" && /^-\w*[rR]/.test(x.text)) || x.text === "--recursive" || /^-r(?:ec(?:u(?:r(?:se?)?)?)?)?$/i.test(x.text) || /^\/{1,2}s$/i.test(x.text));
}

/** `robocopy откуда куда /MIR` и `/PURGE` удаляют в папке назначения всё, чего нет в источнике: цель — папка назначения. */
function purgeTarget(prog: string, args: Word[]): Word | null {
  if (prog !== "robocopy" || !args.some((x) => /^\/{1,2}(?:MIR|PURGE)$/i.test(x.text))) return null;
  return args.filter((x) => !x.text.startsWith("/"))[1] ?? null;
}

/**
 * Пути аргументов git в полном виде: от папки команды с учётом `git -C папка`. null — хотя бы один не раскрыт (подстановка,
 * относительный без cd, --git-dir и --work-tree). spec — это pathspec: шаблон и `:(…)` git раскрывает по всему дереву сам.
 */
function gitPaths(args: Word[], cmd: string, walk: Walk, tempVars: boolean): (words: Word[], spec?: boolean) => string[] | null {
  const from = (dirs: string[] | null, w: Word): string[] | null => {
    const raw = expandWord(w, cmd, walk, tempVars);
    const native = raw === null ? null : toNativePath(raw);
    return native === null ? null : path.isAbsolute(native) ? [path.resolve(native)] : (dirs?.map((d) => path.resolve(d, native)) ?? null);
  };
  let dirs = walk.dirs;
  let known = true;
  for (let k = 0; args[k]?.text.startsWith("-"); k += GIT_VALUED_WORD.test(args[k]!.text) ? 2 : 1) {
    if (args[k]!.text === "-C") dirs = args[k + 1] ? from(dirs, args[k + 1]!) : null;
    else if (/^--(?:git-dir|work-tree)/.test(args[k]!.text)) known = false;
  }
  return (words, spec = false) => {
    const all = words.map((w) => (spec && (!known || /^:|[*?[]/.test(w.text)) ? null : from(dirs, w)));
    return all.every((x) => x !== null) ? all.flat() : null;
  };
}

/** Явные входные файлы с видимым выводом. partial получает пути, показанные только фрагментами. */
export function readTargetsOf(command: string, shell: Shell, cwd = process.cwd(), partial = new Set<string>()): string[] {
  const segs = lex(command, shell);
  if (!segs) return [];
  const targets = new Set<string>();
  const temp = !TEMP_REASSIGNED.test(command);
  const stack: (string[] | null)[] = [];
  const { walk, step } = walker(segs, command, shell, temp, (p) => {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  });
  walk.dirs = [cwd];
  const resolveName = (s: string, raw: string, literal: boolean) => {
    const single = /^'(?:[^']|'')*'$/.test(raw);
    if (!literal && (walk.ps || !single) && /[*?\[\]]/.test(s)) return null;
    if (single) return s;
    if (walk.ps && temp) s = s.replace(/^\$env:TEMP(?=[\\/])/i, () => commandTemp.getStore() ?? TMP);
    if (!/\bHOME\s*=/.test(command)) s = s.replace(/^\$HOME(?=[\\/])/, () => os.homedir());
    if (walk.ps || raw.startsWith("~")) s = s.replace(/^~(?=[\\/])/, () => os.homedir());
    return /[$%{}\x60]/.test(s) || s.startsWith("@") ? null : s;
  };
  // Конвейер должен показывать строки до самого конца. Любой фильтр оставляет только частичное чтение.
  const visible = (k: number) => {
    for (let i = k; ; i++) {
      const seg = segs[i]!;
      if (seg.captured || seg.op === "||" || seg.cut) return false;
      if (i > k) {
        const { prog, args } = progOf(seg);
        if (walk.ps && (prog === "select-object" || prog === "select")) {
          if (!args.every(w => /^-(?:first|last|skip|skiplast|index|unique)$|^\d+(?:,\d+)*$/i.test(w.text))) return false;
        } else if ((prog !== "head" && prog !== "tail") ||
          !/^(?:-[nc] ?[+-]?\d+|-\d+|--(?:lines|bytes)(?:=| )[+-]?\d+)?$/.test(args.map(w => w.text).join(" "))) return false;
      }
      const next = segs[i + 1];
      if (next?.op === "|") continue;
      // Успех последней команды после «;» не доказывает, что правая часть && выполнялась.
      if (next && segs[k]!.op === "&&" && (!k || !CD.has(progOf(segs[k - 1]!).prog))) return false;
      return !seg.fed && next?.op !== "||" && next?.op !== "bg";
    }
  };
  for (const [k, seg] of segs.entries()) {
    const { prog, args } = progOf(seg);
    if (CD.has(prog)) {
      if (prog === "popd" || prog === "pop-location") {
        walk.dirs = stack.pop() ?? null;
        if (args.length || seg.fed || seg.op === "||") walk.dirs = null;
        walk.alt = undefined;
        continue;
      }
      if (prog === "pushd" || prog === "push-location") stack.push(walk.dirs);
      if (!args.length || seg.op === "||" || args.some(w => w.dyn || w.doc || !resolveName(w.text, command.slice(w.start, w.end), false))) {
        walk.dirs = null;
        walk.alt = undefined;
        continue;
      }
      if (walk.ps && args.length === 2 && /^-(?:literalpath|path)$/i.test(args[0]!.text))
        seg.words = seg.words.filter(w => w !== args[0]);
    }
    step(k);
    const content = walk.ps && /^(get-content|gc|cat|type)$/.test(prog);
    const count = prog === "head" || prog === "tail";
    if (!content && !count && prog !== "cat" && prog !== "sed") continue;
    if (!visible(k)) continue;
    // У sed без -e первое слово — программа, у head/tail за -n идёт число. Незнакомый ключ
    // может забирать следующее слово, поэтому не угадываем его назначение.
    const files: Word[] = [];
    let options = true, quiet = false, script = false, known = true, literal = false;
    let part = count || prog === "sed" || seg.fed;
    for (let i = 0; i < args.length; i++) {
      const w = args[i]!;
      const s = w.text;
      if (options && s.startsWith("-") && s !== "-") {
        if (s === "--") { options = false; continue; }
        if (content) {
          if (/^-(?:literalpath|pspath|lp)$/i.test(s)) { literal = true; continue; }
          if (/^-(?:path|raw|force|wait|asbytestream|encoding:[\w-]+)$/i.test(s)) continue;
          if (/^-(?:totalcount|first|head|tail|last)$/i.test(s)) { part = true; i++; continue; }
          if (/^-(?:encoding|readcount|delimiter|erroraction|ea|warningaction)$/i.test(s)) { i++; continue; }
        } else if (count) {
          if (/^(?:-[nc]|--lines|--bytes)$/.test(s)) { i++; continue; }
          if (/^(?:-[nc]?[+-]?\d+\w*|-[qvfF]+|--(?:lines|bytes)=.+|--quiet|--verbose)$/.test(s)) continue;
        } else if (prog === "sed") {
          if (/^(?:-n|--quiet|--silent)$/.test(s)) { quiet = true; continue; }
          if (/^(?:-e|--expression)$/.test(s)) { script = true; i++; continue; }
          if (/^(?:-E|-r)$/.test(s)) continue;
        } else if (/^-[AbBenstTuv]+$/.test(s)) continue;
        known = false;
        break;
      }
      if (prog === "sed" && !script) { script = true; continue; }
      if (s && s !== "-" && !w.doc && !w.dyn) files.push(w);
    }
    if (!known || (prog === "sed" && !quiet)) continue;
    for (const w of files) {
      // PowerShell принимает массив -Path a,b. В кавычках запятая принадлежит имени.
      const raw = command.slice(w.start, w.end);
      if (raw.startsWith("$'")) continue;
      const names = content && raw.includes(",")
        ? Array.from(raw.matchAll(/(?:^|,)("([^"]*)"|'([^']*)'|[^,'"]+)(?=,|$)/g), m => resolveName(m[2] ?? m[3] ?? m[1]!, m[1]!, literal))
        : [resolveName(w.text, raw, literal)];
      for (const name of names) {
        if (!name) continue;
        const file = walk.ps ? name : toNativePath(name);
        if (!path.isAbsolute(file) && walk.dirs?.length !== 1) continue;
        const abs = path.resolve(walk.dirs?.[0] ?? cwd, file);
        if (!part) partial.delete(abs);
        else if (!targets.has(abs)) partial.add(abs);
        targets.add(abs);
      }
    }
  }
  return [...targets];
}

/**
 * Что удаляет команда, для предохранителя ссылок (core/owned.ts): targets — цели рекурсивного удаления и папки
 * `git worktree remove`, tracked — пути `git rm` (он трогает только файлы под учётом: trackedLinks), раскрытые по ходу команды (cd, переменные, $TEMP, %LOCALAPPDATA%, шаблон имени — по диску).
 * unresolved — рекурсивное удаление есть, но хотя бы одна цель не раскрыта (цикл, find -delete, $(…), относительный
 * путь без cd): ссылки в ней предохранитель не увидит. null — удаления нет.
 */
export function deletionTargetsOf(command: string, shell: Shell, exists: (abs: string) => boolean, list?: (dir: string) => string[]): { targets: string[]; tracked: string[]; unresolved: boolean } | null {
  const targets: string[] = [];
  const tracked: string[] = [];
  const record: DeleteCtx = { owns: (abs) => (targets.push(abs), true), exists, ...(list ? { list } : {}) };
  const segs = lex(command, shell);
  let worktree = false;
  let rest = command;
  if (segs) {
    const tempVars = !TEMP_REASSIGNED.test(command);
    const { walk, step } = walker(segs, command, shell, tempVars, exists);
    for (const [k, seg] of segs.entries()) {
      step(k);
      const { prog, args } = deleterOf(seg);
      if (prog === "git") {
        const { sub, rest: words } = gitSub(args);
        const at = gitPaths(args, command, walk, tempVars);
        if (sub === "rm") {
          // git rm удаляет файлы под учётом git, но сквозь папку-ссылку на их месте идёт, как rm: раскрытые пути проверяет
          // предохранитель. Нераскрытый путь с -r — нераскрытое удаление; без -r удаляются только названные файлы, и
          // решает правило жёсткого списка. --cached и --dry-run диска не касаются
          const cut = words.findIndex((x) => x.text === "--");
          const before = cut === -1 ? words : words.slice(0, cut);
          const key = (re: RegExp) => before.some((x) => re.test(x.text));
          const names = [...before.filter((x) => !x.text.startsWith("-")), ...(cut === -1 ? [] : words.slice(cut + 1))];
          const own = key(/^(?:--cached|--dry-run|-[a-z]*n[a-z]*)$/) ? [] : key(/^--pathspec-from-file/) ? null : at(names, true);
          if (seg.cut || seg.words.some((x) => x.dyn) || (!own && key(/^-\w*r/))) continue;
          tracked.push(...(own ?? []));
          const [from, to] = [seg.words[0]!.start, seg.words.at(-1)!.end];
          rest = rest.slice(0, from) + " ".repeat(to - from) + rest.slice(to);
        }
        if (sub !== "worktree" || words[0]?.text !== "remove") continue;
        worktree = true;
        const abs = at(words.slice(1).filter((x) => !x.text.startsWith("-")).slice(0, 1));
        if (seg.cut || !abs?.length) return { targets, tracked, unresolved: true };
        targets.push(...abs);
      } else if (DELETERS.has(prog) && args.length && recursiveDelete(prog, args)) ownDeletion(seg, args, command, walk, record, tempVars);
      else if (purgeTarget(prog, args)) ownDeletion(seg, [purgeTarget(prog, args)!], command, walk, record, tempVars);
    }
  }
  // Что осталось под правилом удаления, когда каждая раскрытая цель считается своей, — нераскрытое
  const unresolved = ownerReasons(rest, shell, { owns: () => true, exists, ...(list ? { list } : {}) }).includes(DELETE_RULE);
  if (!targets.length && !tracked.length && !unresolved && !worktree) return null;
  return { targets: [...new Set(targets.map((t) => path.resolve(t)))], tracked: [...new Set(tracked)], unresolved };
}

/**
 * Команда для жёсткого списка: хранимый и искомый текст заменён пробелами той же длины. code — ещё и код интерпретатора
 * без запуска процессов, remote — ещё и удалённая команда ssh (remoteSpans), names — ещё и имена, которые не запускаются
 * (nameSpans). Сбой разбора — команда как есть.
 */
function scrub(command: string, shell: Shell, del?: DeleteCtx, extra: { code?: boolean; remote?: boolean; names?: boolean } = {}): string {
  try {
    const found = inertSpans(command, shell, del);
    const spans = found ? [...found.spans, ...(extra.code ? found.code : []), ...(extra.remote ? found.remote : []), ...(extra.names ? found.names : [])] : [];
    if (!spans.length) return command;
    const chars = command.split("");
    for (const [a, b] of spans) for (let i = a; i < b; i++) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    return chars.join("");
  } catch {
    return command;
  }
}

/** Команда для автоодобрения: сообщение коммита заменено словом, оператор heredoc убран. Остальное — как есть. */
function withoutMessages(command: string, shell: Shell): string {
  try {
    const found = inertSpans(command, shell);
    if (!found?.messages.length) return command;
    const cuts: [number, number, string][] = found.messages.map(([a, b]) => [a, b, "m"]);
    for (const seg of found.segs)
      for (const d of seg.docs) {
        const i = cuts.findIndex(([a, b]) => a === d.start && b === d.end);
        if (i === -1) continue;
        // тело и строка-разделитель уходят целиком, от оператора «<<» остаётся пробел
        cuts[i] = [d.start, d.closeEnd, ""];
        cuts.push([d.opStart, d.opEnd, " "]);
      }
    let out = command;
    for (const [a, b, put] of cuts.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + put + out.slice(b);
    return out;
  } catch {
    return command;
  }
}

/** Значение ключа одним словом оболочки: кавычки могут стоять и внутри (`user.name="A B"`). */
const WORD = String.raw`(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\])+`;
/** git и его общие ключи перед подкомандой: `git -C "мой путь" -c core.sshCommand="ssh -i key" --no-pager push`. */
const GIT = String.raw`\bgit(?:\.exe)?(?:\s+(?:(?:${GIT_VALUED})\s+${WORD}|-[pP]|--[\w-]+(?:=${WORD})?))*\s+`;
/**
 * Начало простой команды или вызов интерпретатора: то, что запускает файл, а не читает его. Имя интерпретатора — целым
 * словом: «edge_chaos.py tools/deploy_edge.py» в списке файлов grep — не запуск («py» там хвост имени файла).
 */
const RUNS = String.raw`(?:^|[;&|(\n]\s*|(?<![\w.-])(?:node|bun|deno|python3?|py|bash|sh|zsh|pwsh|powershell|tsx|ts-node|npx)\s+(?:-\S+\s+)*)`;
/** Остаток той же простой команды: до ; | & и перевода строки. */
const REST = String.raw`[^;|&\n]*`;
/** Как читать кавычки: esc — «\» внутри двойных экранирует (в bash; в PowerShell "C:\a\" — путь), lines — строка в них может переноситься. */
interface Quoting {
  esc: boolean;
  lines?: boolean;
}

/**
 * Чтение аргументов простой команды с места at до ; | & или конца строки: эти знаки внутри кавычек и подстановок и в
 * перенаправлении (`2>&1`, `&>`) её не кончают. raw — аргументы как написаны; flat — для поиска ключа: подстановка и строка
 * с пробелами — одно слово «_», остальные кавычки сняты. Кавычка или скобка без пары — обычный знак. seen — места, уже
 * прочитанные как аргументы: чтение оттуда дало бы хвост прежнего. Разбор синхронный, поэтому концы кусков запоминаются.
 */
function argsReader(t: string, q: Quoting): { read: (at: number) => { raw: string; flat: string }; seen: Uint8Array } {
  const seen = new Uint8Array(t.length + 1);
  const ends = new Map<number, number>();
  /** Конец куска с открывающим знаком на месте i: кавычки, (…) вместе с $(…), обратные кавычки. -1 — пары нет. */
  const groupEnd = (i: number, depth = 0): number => {
    const known = ends.get(i);
    if (known !== undefined) return known;
    const find = (): number => {
      const c = t[i]!;
      if (depth > 40) return -1;
      for (let j = i + 1; j < t.length; j++) {
        const d = t[j]!;
        if (d === (c === "(" ? ")" : c)) return j;
        if (c !== "(" && d === "\n" && !q.lines) return -1;
        if (d === "\\" && (c === "(" || (c !== "'" && q.esc))) j++;
        else if (c === "(" ? "'\"(`".includes(d) : c === '"' && d === "(" && t[j - 1] === "$") {
          j = groupEnd(j, depth + 1);
          if (j === -1) return -1;
        }
      }
      return -1;
    };
    const end = find();
    ends.set(i, end);
    return end;
  };
  const read = (at: number) => {
    let flat = "";
    let i = at;
    for (; i < t.length; i++) {
      const c = t[i]!;
      seen[i] = 1;
      const end = "'\"(`".includes(c) ? groupEnd(i) : -1;
      if (end !== -1) {
        const inner = t.slice(i + 1, end);
        flat += c === "(" || c === "`" || /[\s`]|\$\(/.test(inner) ? "_" : inner;
        i = end;
        continue;
      }
      if (c === ";" || c === "\n") break;
      if ((c === "|" || c === "&") && !/[<>]/.test(t[i - 1] ?? "") && !(c === "&" && t[i + 1] === ">")) break;
      flat += c;
      if (c === "\\" && t[i + 1] !== "\n") flat += t[++i] ?? "";
    }
    return { raw: t.slice(at, i), flat };
  };
  return { read, seen };
}

/** Правило «команда с ключом»: ключ ищется среди аргументов этой простой команды, а не дальше по тексту. */
function withKey(head: string, key: RegExp, flags = ""): { test(text: string): boolean } {
  const heads = new RegExp(head, `g${flags}`);
  const rest = new RegExp(REST, "y");
  return {
    test: (t) => {
      const readers: ReturnType<typeof argsReader>[] = [];
      let restEnd = 0;
      for (const m of t.matchAll(heads)) {
        const at = m.index + m[0].length;
        if (!readers.length) readers.push(argsReader(t, { esc: true }), argsReader(t, { esc: false }));
        if (at >= restEnd) {
          rest.lastIndex = at;
          if (key.test(rest.exec(t)![0])) return true;
          restEnd = rest.lastIndex;
        }
        if (readers.some((r) => !r.seen[at] && key.test(r.read(at).flat))) return true;
      }
      return false;
    },
  };
}
/** Перенос строки внутри команды: `\\` в bash, обратная кавычка в PowerShell. Два знака `\\\\` подряд — буква, а не перенос. */
const LINE_JOIN = { bash: /(?<!\\)((?:\\\\)*)\\\n/g, powershell: /()`\r?\n/g };
/** Ключ менеджера пакетов перед именем скрипта: `npm --prefix app run deploy`, `pnpm -F web deploy`, `yarn workspace web deploy`. */
const PKG_OPT = String.raw`\s+(?:(?:--prefix|--cwd|--dir|--filter|--workspace|-C|-F|-w)(?:=|\s+)\S+|workspace\s+\S+|-{1,2}[\w-]+)`;

/** Правило деплоя и публикации: единственное, на которое владелец может дать разрешение до конца запуска (runGrantTools). */
export const DEPLOY_RULE = "деплой или публикация";
/** Правило удалённого сервера. Команда ssh, которая только читает (sshReadOnly), идёт по нему без карточки. */
export const SSH_RULE = "действие на удалённом сервере";
export const PUSH_RULE = "публикация наружу (git push)";
export const HISTORY_RULE = "сброс или переписывание истории git";
export const DELETE_RULE = "рекурсивное удаление";
export const GITHUB_RULE = "действие в GitHub от твоего имени";
export const DB_RULE = "разрушительная операция с базой данных";
export const CORE_RULE = "обращение к ядру Jarvis";
export const VAULT_RULE = "файлы хранилища ключей Jarvis";
export const DATA_RULE = "папка данных Jarvis";
export const DPAPI_RULE = "расшифровка через DPAPI";
export const TOKEN_RULE = "токен подписки Claude";
/** ~/.jarvis/mcp.json: в env и заголовках серверов лежат ключи. */
export const MCP_KEYS_RULE = "ключи серверов MCP Jarvis";
/** Команды Tailscale, которые меняют связь: одна из них открыла бы в интернет панель, где дома входа нет. */
export const TAILSCALE_RULE = "связь Tailscale";

/** Команда с папками владельца из окружения, раскрытыми в путь (%LOCALAPPDATA%, $env:LOCALAPPDATA, $HOME…). */
export function expandEnvDirs(command: string): string {
  return envDirs(command, command);
}

/** Ключ репозитория у gh: стоит и до подкоманды, и после неё. */
const GH_REPO = String.raw`(?:\s+(?:-R|--repo)(?:=|\s+)\S+)`;
const GH = String.raw`\bgh(?:\.exe)?${GH_REPO}*\s+`;
/** Что у gh пишет: раздел → глаголы. Чтение, `repo clone`, `run download`, `pr checkout`, `auth status` сюда не входят. */
const GH_WRITES: [string, string][] = [
  ["pr|issue|release|repo|gist", "create|new|merge|comment|close|delete|delete-asset|edit|review|ready|reopen|lock|unlock|pin|unpin|develop|rename|archive|unarchive|sync|upload|transfer|update-branch|revert|fork"],
  ["repo\\s+(?:deploy-key|autolink)", "add|create|delete"],
  ["workflow", "run|enable|disable"],
  ["run", "rerun|cancel|delete"],
  ["secret|variable", "set|delete|remove"],
  ["label|cache|ssh-key|gpg-key", "create|clone|add|edit|delete"],
  ["project", "close|copy|create|delete|edit|field-create|field-delete|item-add|item-archive|item-create|item-delete|item-edit|link|unlink|mark-template"],
  ["codespace|cs|agent-task", "create|delete|edit|rebuild|stop"],
];

/**
 * `gh api` меняет что-то в GitHub: метод записи назван (или вместо него переменная), или есть поля запроса (с ними gh сам
 * шлёт POST) без явного GET. У graphql поля есть и у чтения: запись — слово mutation или запрос, которого в команде не видно.
 */
function ghApiWrites(text: string): boolean {
  const readers = [true, false].map((esc) => argsReader(text, { esc, lines: true }));
  for (const m of text.matchAll(GH_API))
    for (const r of readers) {
      const { raw, flat } = r.read(m.index + m[0].length);
      const method = /\s(?:-X|--method)(?:=|\s*)[\\"']*([A-Za-z]*)/.exec(flat)?.[1]?.toUpperCase();
      if (method !== undefined && !/^(?:GET|HEAD|POST)$/.test(method)) return true;
      if (/\sgraphql\b/.test(flat) ? /\bmutation\b/i.test(text) || /\s--input\b/.test(flat) || hiddenQuery(raw) : method === "POST" || (!method && /\s(?:-[fF]|--(?:raw-)?field\b|--input\b)/.test(flat))) return true;
    }
  return false;
}
const GH_API = new RegExp(`${GH}api\\b`, "gi");

/** Запроса graphql в команде не видно: поля query нет, он из файла (`@`), из подстановки или из переменной. */
function hiddenQuery(args: string): boolean {
  if (!/\bquery=/.test(args) || /\bquery=["']?[@(]/.test(args)) return true;
  // в одинарных кавычках и после «\» знак $ — буква: так пишут переменные самого graphql (`query($id: ID!)`)
  const live = args.replace(/"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]/g, (s) => (s[0] === '"' ? s.replace(/\\[\s\S]/g, "_") : "_"));
  return (live.match(/"query=[^"]*|\bquery=(?:"[^"]*"?|[^\s"])*/g) ?? []).some((v) => /`|\$[\w{(@*]/.test(v));
}

/**
 * Жёсткий список: команды, которые в рабочей сессии ждут клика владельца в любом режиме разрешений —
 * и в auto, где остальное решает классификатор Claude Code. Это правила владельца «только после да»:
 * публикация наружу, деплой, удаление, сброс истории, чужой сервер, боевые данные, GitHub от его имени.
 * Ищем по всему тексту команды, включая части составной и кавычки. Не считается только текст, который команда
 * хранит или ищет (сообщение коммита, шаблон grep, замена sed -i, heredoc у cat в файл-заметку), файл, который
 * «node --check» только разбирает, и удаление своих временных файлов.
 * ponytail: это список по словам, а не разбор оболочки. Скрипт, который делает push внутри себя, он не
 * увидит: второй слой — классификатор режима auto. Каждое новое правило добавлять с примером в core/check.ts.
 */
const DEPLOY_RULES = [
  new RegExp(`\\b(?:npm|pnpm|yarn|bun)(?:${PKG_OPT})*\\s+(?:run(?:-script)?\\s+)?[\\w:.-]*(?:deploy|publish|release)[\\w:.-]*`, "i"),
  /\b(?:netlify|wrangler|firebase|flyctl|fly|supabase|convex|surge)\b[^;|&\n]*\b(?:deploy|publish|push)\b|(?:^|[\s;&|(])vercel(?:@\S+)?(?:\s|$)|\brailway\s+up\b|\bdocker\s+push\b|\bcargo\s+publish\b|\btwine\s+upload\b/i,
  new RegExp(`${RUNS}[\\w./\\\\:-]*deploy[\\w.-]*\\.(?:sh|ps1|cmd|bat|mjs|cjs|js|ts|py)\\b`, "i"),
];

/**
 * Tailscale с командой, которая меняет связь: словами оболочки или списком аргументов — `@('funnel','4780')`,
 * `['tailscale', 'funnel']`, `execFile("tailscale", ["up"])`, в том числе по аргументу на строке. Состояние (`funnel status`) смотреть можно.
 */
const TAILSCALE = String.raw`(?<![\w-])tailscale(?:\.exe)?["']?(?=[\s,]|$)`;
const TAILSCALE_VERB = String.raw`[\s,(\[]["']?(?:(?:funnel|serve)(?!["']?[\s,]+["']?status\b)|up|down|set|cert|login|logout|switch|web|drive)(?![\w.-])`;
const ARGS = String.raw`(?:[^;|&\n]|(?<=[,(\[]\s*)\n)*`;

const OWNER_ONLY: [{ test(text: string): boolean }, string][] = [
  [new RegExp(`${GIT}(?:(?:subtree|lfs)\\s+)?push\\b`, "i"), PUSH_RULE],
  [withKey(`${GIT}reset\\b`, /--hard/i, "i"), HISTORY_RULE],
  [withKey(`${GIT}clean\\b`, /\s(?:-\w*f|--force)/i, "i"), HISTORY_RULE],
  [new RegExp(`${GIT}(?:filter-branch|filter-repo)\\b`, "i"), HISTORY_RULE],
  // -D с учётом регистра: -d удаляет только уже влитую ветку и клика не стоит
  [withKey(`${GIT}branch\\b`, /\s-D\b/), HISTORY_RULE],
  // rm — отдельным словом (не `docker run --rm`) и в пределах одной простой команды: `rm -f a && grep -rn b` — не рекурсивное
  // git rm — не rm: удаляет только файлы под git, без -f отказывается от изменённых, и всё возвращается из истории;
  // с -f/--force — удаление несохранённого
  [withKey(`(?<!${GIT})(?<![\\w-])rm(?=\\s)`, /\s(?:-\w*[rR]\w*|--recursive)(?![\w-])/), DELETE_RULE],
  [withKey(`${GIT}rm\\b`, /\s(?:-\w*f\w*|--force)(?![\w-])/), DELETE_RULE],
  // PowerShell принимает сокращения параметра: -Recurse, -Recu, -Rec, -r
  [withKey(`(?<!${GIT})(?<![\\w-])(?:Remove-Item|rm|ri|del|erase|rd|rmdir)(?=\\s)`, /\s-r(?:ec(?:u(?:r(?:se?)?)?)?)?\b/i, "i"), DELETE_RULE],
  // в пределах одной простой команды: `rmdir x && dir /AL /S` — не рекурсивное удаление
  // `cmd //c rmdir //s` из Git Bash: MSYS превращает «//s» в «/s»
  [new RegExp(String.raw`\b(?:rmdir|rd|del)\b${REST}\s\/{1,2}s\b`, "i"), DELETE_RULE],
  // robocopy /MIR и /PURGE стирают в папке назначения всё, чего нет в источнике
  [new RegExp(String.raw`\brobocopy(?:\.exe)?\b${REST}\s\/{1,2}(?:MIR|PURGE)\b`, "i"), DELETE_RULE],
  [/(?:^|[\s;&|(])(?:rimraf|del-cli)(?:@\S+)?\s/i, DELETE_RULE],
  [withKey(String.raw`\bfind\b`, /\s-delete\b/i, "i"), DELETE_RULE],
  ...DEPLOY_RULES.map((re): [RegExp, string] => [re, DEPLOY_RULE]),
  [new RegExp(`${GH}(?:${GH_WRITES.map(([what, verbs]) => `(?:${what})${GH_REPO}*\\s+(?:${verbs})`).join("|")})(?![\\w-])`, "i"), GITHUB_RULE],
  [{ test: ghApiWrites }, GITHUB_RULE],
  // scp и rsync — только с адресом на сервере (узел:путь, rsync://): локальная копия папки в папку — не сервер. Буква
  // диска с косой после двоеточия (C:/…, D:\…) узлом не считается
  // ssh — с аргументом: «which ssh && …» и «ssh» последним словом строки сервера не трогают
  [/(?:^|[\s;&|(])(?:ssh|sftp)[^\S\n]+(?=[^\s;&|)])(?!-V(?:\s|$))|(?:^|[\s;&|(])(?:scp|rsync)(?:\.exe)?\s[^;|&\n]*?(?:[\s"'=])(?:[\w.-]+@)?(?![A-Za-z]:[\\/])[A-Za-z0-9][\w.-]*:|\brsync:\/\//i, SSH_RULE],
  [/\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b|\bprisma\s+migrate\s+(?:deploy|reset)\b|\bdrizzle-kit\s+push\b|\bsupabase\b[^;|&\n]*\bdb\s+reset\b/i, DB_RULE],
  [new RegExp(String.raw`\bprisma\s+db\s+push\b${REST}\s--(?:accept-data-loss|force-reset)\b`, "i"), DB_RULE],
  // TRUNCATE без слова TABLE — рядом с клиентом базы; у программы truncate (размер файла) первым стоит ключ
  [/^(?=[\s\S]*\b(?:psql|mysql|mariadb|sqlcmd|cockroach|clickhouse-client)\b)[\s\S]*\btruncate\s+(?!-)[\w"`[]/i, DB_RULE],
  // Ключи до глагола любые: `tailscale --socket x funnel 80`. `funnel status` и `serve status` только читают
  [new RegExp(String.raw`${TAILSCALE}${ARGS}${TAILSCALE_VERB}`, "i"), TAILSCALE_RULE],
  // У Start-Process программа бывает и после своих аргументов
  [new RegExp(String.raw`\b(?:start-process|saps)\b(?=${ARGS}${TAILSCALE})${ARGS}${TAILSCALE_VERB}`, "i"), TAILSCALE_RULE],
];

const LOCAL_HOST = String.raw`(?:localhost|127(?:\.\d{1,3}){1,3}|\[?::1\]?|0\.0\.0\.0)`;
const CORE_PORT = String.raw`\b(?:${[...CORE_PORTS].join("|")})\b`;

/**
 * Папка данных Jarvis в тексте: обычное место (AppData/Local/Jarvis, в том числе через переменную) и настоящее полным
 * путём — LOCALAPPDATA бывает и на другом диске. Косые любые и двойные, диск — «D:», «/d» (Git Bash) или «\\ИМЯ\D$» (сеть).
 */
export const DATA_PATH = ((): RegExp => {
  const [disk, ...rest] = paths.data.split(/[\\/]+/);
  const letter = disk!.match(/^([a-z]):$/i)?.[1];
  const real = [letter ? `(?:\\b${letter}:|[\\\\/]${letter}\\$?)` : "",...rest.map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))].join("[\\\\/]+");
  return new RegExp(`(?:LOCALAPPDATA[%}]?|AppData[\\\\/]+Local)[\\\\/]+Jarvis\\b|${real}(?![\\w-])`, "i");
})();
// Имя папки данных шаблоном: `cat "$LOCALAPPDATA"/J*/r*/v*` раскроется во вход издалека или в хранилище
const LOCAL_GLOB = /(?:LOCALAPPDATA[%}]?|AppData[\\/]+Local)[\\/]+([^\s;|&<>()]*[*?[][^\s;|&<>()]*)/gi;
const globsVault = (text: string) =>
  [...text.matchAll(LOCAL_GLOB)].some(([, tail]) => {
    const [top, sub, ...rest] = tail!.split(/[\\/]+/).filter(Boolean);
    const hits = (pat: string | undefined, name: string) => {
      try {
        return pat !== undefined && globName(pat).test(name);
      } catch {
        return true; // шаблон не разобран — судим строже
      }
    };
    return hits(top, "Jarvis") && (rest.length ? hits(sub, "remote") : hits(sub, "vault.json"));
  });

/**
 * Правила ядра Jarvis: оттуда исполнитель мог бы мимо карточек выдать себе ключ, сделать экспорт со своим
 * паролем или «нажать» любую карточку (POST /api/runs/<id>/decide). Применяются и к командам, и ко всем
 * строкам входа любого не файлового инструмента (WebFetch, MCP владельца).
 * ponytail: это поиск по тексту. Скрипт, записанный в файл и запущенный по имени, его не увидит —
 * остаточный риск назван в docs/boundaries/security.md.
 */
const CORE_RULES: [RegExp, string][] = [
  // Адрес и порт ядра или Vite-прокси: слитно (127.0.0.1:4780), раздельно в любом порядке
  // (HTTPConnection('127.0.0.1', 4780), { host: 'localhost', port: 4781 }, PORT=4780; curl localhost:$PORT)
  [new RegExp(`${LOCAL_HOST}[\\s\\S]{0,80}?${CORE_PORT}|${CORE_PORT}[\\s\\S]{0,80}?${LOCAL_HOST}`, "i"), "обращение к ядру Jarvis"],
  // Переменная с портом ядра: запуск второго ядра или адрес, собранный из неё
  [/\bJARVIS_PORT\b/i, "обращение к ядру Jarvis"],
  // Хранилище ключей и его резервные копии
  [/\bvault[\w.-]*\.json\b|\bjarvis-keys-[\w.-]*\.json\b/i, VAULT_RULE],
  // Папка данных Jarvis (журналы запусков, настройки, профили помощников): что с ней можно, решает политика (dataUse)
  [DATA_PATH, DATA_RULE],
  // Токен подписки и учётка Claude Code — именем файла в пути
  [/(?:^|[\\/\s"'=])\.credentials\.json\b|(?:^|[\\/\s"'=~])\.claude\.json\b/i, TOKEN_RULE],
  // Серверы MCP Jarvis — путём целиком или по частям в одной команде (`cd ~/.jarvis && cat mcp.json`). Проектный .mcp.json — нет
  [/\.jarvis\b[\s\S]*?(?:^|[\\/\s"'=(,])mcp\.json\b/i, MCP_KEYS_RULE],
];
/**
 * Папка данных, собранная по частям в одной команде: `Join-Path $env:LOCALAPPDATA 'Jarvis'`, `cd "$LOCALAPPDATA" && cat
 * Jarvis/leads.json`. Присваивание стенда (`LOCALAPPDATA=…`, `$env:LOCALAPPDATA = …`) ссылкой на папку не считается;
 * «Jarvis» — отдельным словом пути (не Jarvis-wt-…, не JARVIS_PORT).
 */
const DATA_PARTS = /(?:LOCALAPPDATA|LocalApplicationData)(?![%}]?\s*=)[\s\S]*?(?:^|[\\/\s"'`=(,])Jarvis(?![\w-])|(?:^|[\\/\s"'`=(,])Jarvis(?![\w-])[\s\S]*?(?:LOCALAPPDATA|LocalApplicationData)(?![%}]?\s*=)/i;
/**
 * Полный путь в тексте. Репозиторий самого Jarvis называется так же, как папка данных: полный путь к нему — не часть
 * собранного пути. Путь через AppData, с «..», переменной или коротким именем (APPDAT~1) остаётся под проверкой.
 */
const FULL_PATH = /(?<![\w%$}.\\/])(?:[A-Za-z]:[\\/]|\/[A-Za-z]\/|~[\\/])[^\s"'`;|&<>(),=]*/g;
const dataParts = (text: string) => DATA_PARTS.test(text.replace(FULL_PATH, (p) => (/AppData|\.\.|[$%]|~\d/i.test(p) ? p : " ")));
/**
 * Папка входа издалека внутри папки данных: ключи связи и сертификата, секрет кодов, журнал входов. Целым путём или по
 * частям (`cd "$LOCALAPPDATA/Jarvis" && cat remote/…`): наравне с хранилищем ключей, прочесть её — уже правило хранилища.
 */
const REMOTE_PART = /(?<!\bgit\s+)(?<=^|[\\/\s"'`=(,{])remote(?=$|[\\/\s"'`;|&),}*])/i;
const remoteDir = (text: string) => REMOTE_PART.test(text) && (DATA_PATH.test(text) || dataParts(text));
/** Признаки API ядра без адреса: заголовок, маршруты ключей, решений и доступа издалека. */
const CORE_API = /\bx-jarvis\b|\/api\/(?:keys|remote)\b|\/api\/runs\/[^\s/'"]+\/decide\b/i;
/** DPAPI: им завёрнут мастер-ключ хранилища. */
const DPAPI = /\b(?:ProtectedData|CryptUnprotectData|CryptProtectData|DataProtectionScope)\b/i;
const LOCAL_URL = new RegExp(`${LOCAL_HOST}:(\\d{2,5})\\b`, "gi");

/**
 * Запрос адресован своему стенду: в тексте есть локальный адрес с портом, и ни один порт — не порт ядра.
 * Пока исполнитель жив, живо и ядро, а второе ядро настоящее хранилище не открывает (vault.lock).
 */
function ownPortOnly(text: string): boolean {
  if (new RegExp(CORE_PORT).test(text)) return false;
  const ports = [...text.matchAll(LOCAL_URL)].map((m) => m[1]!);
  return ports.length > 0 && ports.every((p) => !CORE_PORTS.has(p));
}

/** Денежные режимы недоступны агенту даже на Турбо. Внешний файл --settings может включать fastMode,
 * а проверить содержимое на момент запуска нельзя. Настройки прямо в аргументе проверяем по тексту. */
export function paidMode(command: string, shell: Shell, depth = 0): string | null {
  const text = command.replace(LINE_JOIN[shell], "$1");
  const segments = lex(text, shell);
  const claude = "Платный режим Claude закрыт для агентов.";
  const codex = "Быстрые тарифы Codex включает только владелец в панели.";
  const agy = "Расход кредитов Google закрыт для агентов.";
  if (!segments) return /\b(?:claude|codex|agy)\b/i.test(text) && /ultrareview|code-review\s+ultra|fast[_-]?mode|service[_-]?tier|--profile|--settings|--(?:ultra)?fast|credits/i.test(text)
    ? "Не удалось проверить тариф в команде. Запусти программу отдельной командой." : null;
  for (const seg of segments) {
    const words = shellWords(seg).ws.map((w) => w.text.toLowerCase());
    const first = words.findIndex((w) => !/^\w+=/.test(w));
    const assignments = words.slice(0, first < 0 ? words.length : first);
    if (/^(?:export|set|env|set-item|setx)$/.test(words[0] ?? "")) assignments.push(...words.slice(1));
    if (words[0]?.startsWith("$env:")) assignments.push(words[0]);
    for (const key of assignments) {
      if (/^(?:\$?env:)?claude_(?:code_)?(?:enable_|use_)?fast_mode(?:=|$)/.test(key)) return claude;
      if (/^(?:\$?env:)?codex_(?:service_tier|fast_mode|ultrafast_mode)(?:=|$)/.test(key)) return codex;
      if (/^(?:\$?env:)?agy_use_(?:ai|g1)_credits(?:=|$)/.test(key)) return agy;
    }
    const call = deleterOf(seg);
    let prog = call.prog.replace(/\.(?:cmd|ps1)$/, "");
    const args = call.args.map((w) => w.text.toLowerCase());
    if (/^(?:env|npx|bunx|start-process|start)$/.test(prog)) {
      while (/^(?:\w+=|-y$|--yes$|-filepath$)/.test(args[0] ?? "")) args.shift();
      prog = (args.shift() ?? "").replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|ps1)$/, "");
      if (prog === "claude-code") prog = "claude";
    }
    if (/^(?:pwsh|powershell|bash|sh|cmd)$/.test(prog)) {
      const i = args.findIndex((w) => /^(?:-command|-[a-z]*c|\/c)$/.test(w));
      if (i !== -1) {
        const nested = depth < 4 ? paidMode(args.slice(i + 1).join(" "), /sh$/.test(prog) && prog !== "pwsh" ? "bash" : "powershell", depth + 1) : "Слишком много вложенных оболочек для проверки тарифа.";
        if (nested) return nested;
      }
    }
    if (prog === "claude") {
      if (assignments.some((key) => /^fast_mode=/.test(key)) ||
          args.some((arg) => /^(?:ultrareview|--fast(?:-mode)?|\/fast)\b/.test(arg)) ||
          /\/code-review\s+ultra\b/.test(args.join(" "))) return claude;
      for (const [i, arg] of args.entries()) {
        if (!/^--settings(?:=|$)/.test(arg)) continue;
        const settings = arg === "--settings" ? args[i + 1] ?? "" : arg.slice(11);
        if (!settings.trimStart().startsWith("{") || /fast[_-]?mode/.test(settings)) return claude;
      }
    }
    if (prog === "codex" && args.some((arg) => /^-p|^(?:--profile|--service-tier|--priority|--(?:ultra-?)?fast(?:-mode)?|\/(?:ultra)?fast)\b|(?:^-c|^|[.=\s])(?:service_tier|(?:ultra_?)?fast_mode)\b/.test(arg))) return codex;
    if ((prog === "agy" || prog === "antigravity") && args.some((arg) => /credits\b|^\/?boost\b/.test(arg))) return agy;
  }
  return null;
}

/**
 * Причина по правилам ядра Jarvis или null. dpapi: false — для адреса страницы: там имя функции DPAPI —
 * это документация, а не расшифровка. api — текст, в котором искать признаки API ядра (по умолчанию весь): браузер
 * убирает из него адреса чужих узлов, у которых свои маршруты /api/keys.
 */
export function coreOnly(text: string, opts: { dpapi?: boolean; api?: string } = {}): string | null {
  // Кавычки оболочка снимает сама: «"$LOCALAPPDATA"/Jarvis» — тот же путь, что и без них
  const bare = text.replace(/["']/g, "");
  const hit = (test: (t: string) => boolean) => test(text) || (bare !== text && test(bare));
  if (hit(namesOutside)) return CORE_RULE;
  if (hit(remoteDir) || globsVault(bare)) return VAULT_RULE;
  // У адреса страницы имя файла токена — документация, как и имя функции DPAPI
  for (const [re, why] of CORE_RULES) if (hit((t) => re.test(t)) && !(why === TOKEN_RULE && opts.dpapi === false)) return why;
  if (hit(dataParts)) return DATA_RULE;
  const api = opts.api ?? text;
  if ((CORE_API.test(api) || CORE_API.test(api.replace(/["']/g, ""))) && !ownPortOnly(api)) return CORE_RULE;
  if (opts.dpapi !== false && DPAPI.test(text)) return DPAPI_RULE;
  return null;
}

/**
 * Все причины, по которым команда ждёт клика владельца: в составной команде правил может сработать несколько.
 * Правила ищут по тексту без сообщения коммита, шаблона поиска, текста замены в файле и без удаления
 * своих временных файлов (см. inertSpans): упоминание — не действие. del — ещё и без удаления своих путей, сверенного
 * с диском (DeleteCtx): так `cd рабочая-копия && rm -rf out` не ложится карточкой.
 */
export function ownerReasons(command: string, shell: Shell = "bash", del?: DeleteCtx): string[] {
  // типографское тире PowerShell читает как дефис параметра (PS_DASH): `Remove-Item –Recurse` — то же рекурсивное удаление
  const text = (extra?: Parameters<typeof scrub>[3]) => {
    const t = scrub(command, shell, del, extra);
    return shell === "powershell" ? t.replace(new RegExp(PS_DASH, "g"), "-") : t;
  };
  const all = text();
  // Удаление и сервер ищутся без кода интерпретатора, который не запускает процессов (codeSpans): `node -e "…rm -rf…"`
  // в строке теста — упоминание. Удаление — ещё и без удалённой команды ssh (remoteSpans): её выполняет сервер, это
  // правило сервера. Деплой и сервер — без имён, которые не запускаются (nameSpans). Остальное и правила ядра — по всему тексту
  const own: Record<string, string> = { [DELETE_RULE]: text({ code: true, remote: true }), [SSH_RULE]: text({ code: true, names: true }), [DEPLOY_RULE]: text({ names: true }) };
  const out: string[] = [];
  for (const [rule, why] of OWNER_ONLY) {
    const t = own[why] ?? all;
    // команда, перенесённая на следующую строку, для правила — одна строка; без склейки — на случай, если перенос только похож
    if (!out.includes(why) && (rule.test(t) || rule.test(t.replace(LINE_JOIN[shell], "$1 ")))) out.push(why);
  }
  const core = coreOnly(all);
  if (core && !out.includes(core)) out.push(core);
  return out;
}

/** Первая причина, по которой команда ждёт клика владельца, или null, если она не из жёсткого списка. */
export function ownerOnly(command: string, shell: Shell = "bash"): string | null {
  return ownerReasons(command, shell)[0] ?? null;
}

/**
 * Что может стоять перед командой деплоя: предел времени и запуск пакета без установки (`timeout 280 npx --yes netlify-cli deploy`).
 * Ключ со значением (`-p пакет`) не разбирается — такая команда идёт на карточку.
 */
const RUNNER_PREFIX = /^(?:timeout\s+\d+\s+)?(?:(?:npx|bunx|(?:pnpm|yarn)\s+dlx)\s+(?:(?:-y|--yes)\s+)*)?/i;
/** Глагол выкладки у утилиты хостинга. Первым словом после программы: `wrangler delete my-deploy-worker` — не выкладка. */
const DEPLOY_VERB = /^(?:deploy|publish|push|up|upload)$/;
/** Вывод команды в файл: `> файл`, `2> файл`, `>> файл`. Кавычки без подстановок. */
const FILE_REDIRECT = /(^|\s)[12]?>>?\s*(?:"([^"$`]*)"|'([^']*)'|([^\s;|&<>"'$`]+))(?=\s|$|[;|&])/g;

/** Программы, у которых «что выкладывается» решает не программа, а названный скрипт: менеджеры пакетов и интерпретаторы. */
const SCRIPT_HOST = /^(?:npm|pnpm|yarn|bun|node|deno|python3?|py|bash|sh|zsh|pwsh|powershell|tsx|ts-node)$/;

/**
 * Программа деплоя, если простая команда — сама команда деплоя, иначе null. Правило должно совпасть с первого
 * слова: `bash -c "netlify deploy; …"` и `xargs netlify deploy` — не команды деплоя, а запуск чего-то ещё.
 * Переменная перед командой и путь вне проекта или к секретам — на карточку: выложить можно и чужую папку.
 * У своей утилиты (netlify, vercel, wrangler) программа — её имя; у менеджера пакетов и скрипта — вызов целиком
 * («npm run deploy», «node scripts/deploy.mjs»): разрешение на `npm run deploy` не покрывает `npm publish`.
 * У утилиты глагол выкладки стоит первым словом после программы (или после `pages`, `functions`): правило жёсткого
 * списка ищет слово где угодно и ловит `vercel remove сайт`, `wrangler delete my-deploy-worker`, `supabase db push` —
 * это удаление и база, под разрешение на выкладку они не попадают.
 */
function deployTool(words: string[], ctx: Ctx): string | null {
  if (!words.length || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) return null;
  const text = words.join(" ").replace(RUNNER_PREFIX, "");
  const m = DEPLOY_RULES.map((re) => re.exec(text)).find((x) => x?.index === 0);
  if (!m || words.some((w) => pathIssue(w, ctx))) return null;
  const [first, ...rest] = text.split(" ");
  // netlify-cli@latest, netlify.cmd и netlify — одна программа
  const prog = path.basename(first!.replace(/\\/g, "/")).toLowerCase().replace(/@.*$/, "").replace(/\.(?:exe|cmd)$/, "").replace(/-cli$/, "");
  if (SCRIPT_HOST.test(prog) || prog.includes("deploy")) return m[0].trim().toLowerCase().replace(/\s+/g, " ");
  const args = rest.filter((w) => !w.startsWith("-"));
  // голый vercel и vercel --prod — выкладка; остальные его подкоманды (remove, env rm, domains) — нет
  const deploys = prog === "vercel" ? !args.length || args[0] === "deploy" : DEPLOY_VERB.test(args[0] ?? "") || (/^(?:pages|functions)$/.test(args[0] ?? "") && args[1] === "deploy");
  return deploys && prog ? prog : null;
}

/**
 * Программы деплоя в команде, которую разрешение владельца «до конца запуска» может покрыть целиком, или null.
 * Покрыть можно только команду, где сработало одно правило — деплой и публикация: `netlify deploy && git push`,
 * `… && ssh host`, `…; curl 127.0.0.1:4780/api/keys` несут второе правило и идут на карточку. Каждая простая
 * команда составной — либо сама команда деплоя, либо из белого списка автоодобрения (`cd site && npm run build &&
 * netlify deploy --prod | tail -5`): иначе вместе с деплоем без карточки и без классификатора режима auto проехало бы
 * всё, что стоит рядом. Вывод в файл — только во временную папку с буквальным путём (`--json > "$TEMP/d1.json"`).
 * Чего разбор не берёт (подстановки, запись в файл проекта, heredoc) — на карточку.
 * ponytail: что делает сам скрипт (`npm run deploy`, `node deploy.mjs`), отсюда не видно — как и на карточке.
 */
export function runGrantTools(command: string, root: string, shell: Shell = "bash", del?: DeleteCtx): string[] | null {
  const reasons = ownerReasons(command, shell, del);
  if (reasons.length !== 1 || reasons[0] !== DEPLOY_RULE) return null;
  let cmd = command.trim();
  if (cmd.length > 2000 || /<<|<\(|>\(/.test(cmd)) return null;
  if (!TEMP_REASSIGNED.test(cmd)) cmd = cmd.replace(new RegExp(TEMP_VAR, "gi"), () => (commandTemp.getStore() ?? TMP).replace(/\\/g, "/"));
  cmd = cmd.replace(harmlessRedirect(shell), " ").replace(FILE_REDIRECT, (all: string, lead: string, a?: string, b?: string, c?: string) => (isTempTarget(a ?? b ?? c ?? "", false) ? lead : all));
  const piped: boolean[] = [];
  const parts = split(cmd, shell, piped);
  if (typeof parts === "string") return null;
  const ctx: Ctx = { root: path.resolve(root), cwd: path.resolve(root) };
  const tools: string[] = [];
  for (const [k, words] of parts.entries()) {
    const tool = deployTool(words.map((w) => w.text), ctx);
    if (tool) {
      if (!tools.includes(tool)) tools.push(tool);
    } else if (partVerdict(words, ctx, shell, { feeds: piped[k + 1] === true }).issue) return null;
  }
  return tools.length ? tools : null;
}

// ---------- ssh только на чтение ----------
// Команда ssh, которая только читает сервер (логи, статус), идёт без карточки: такие проверки идут десятками в неделю,
// и карточка на каждую приучает нажимать не глядя. Разбор идёт от белого списка: что не узнано — карточка.
// Удалённую команду оболочка сервера разбирает заново, поэтому она проверяется дважды: слова после узла склеиваются
// пробелом, как это делает сам ssh, и склейка проходит тот же строгий разбор — подстановки, переменные, скобки и
// запись в файл в ней отвергаются. Каждая часть — программа из REMOTE со своими ключами.
// ponytail: «только чтение» определяется по тексту команды. Секрет в файле с обычным именем и в журнале сервера
// уйдёт модели; что делает программа с тем же именем на чужом сервере, отсюда не видно. Потолок назван в CLAUDE.md.

/** Перенаправления bash, которые никуда не пишут. */
const BASH_HARMLESS = /(^|\s)(?:[12]?>\s*\/dev\/null|2>&1)(?=\s|$|[;|&])/g;
/** Ключи самого ssh: только предел ожидания и запрет вопросов. Проброс портов, -t, -J, -F, ProxyCommand — карточка. */
const SSH_OPTION = /^(?:ConnectTimeout=\d{1,3}|BatchMode=yes)$/;
const SSH_HOST = /^(?:[a-z_][\w.-]*@)?[a-z0-9][\w.-]*$/i;
/** Файл с секретами на сервере — по имени, как у локального автоодобрения, плюс обычные места Linux. */
const REMOTE_SECRET =
  /(?:^|\/)\.?env(?:\.[\w.-]+)?$|(?:^|\/)(?:shadow|gshadow|sudoers|authorized_keys|known_hosts)$|(?:^|\/)\.ssh(?:\/|$)|\/environ$|credential|secret|token|passw|\.(?:pem|key|p12|pfx|kdbx|ovpn)$|(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)|(?:^|\/)\.(?:npmrc|netrc|pgpass|git-credentials)$|_history$|htpasswd/i;

/** Узел — эта же машина: через ssh к себе исполнитель прочитал бы то, что локальные правила закрывают. */
function localHost(host: string): boolean {
  const h = host.replace(/^.*@/, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || /^127\.|^0\.0\.0\.0$|^\d+$|^0x/.test(h) || h === os.hostname().toLowerCase();
}

interface Opts {
  /** Номера позиционных аргументов. */
  pos: number[];
  /** Ключ со значением и номер аргумента, в котором значение лежит. */
  vals: [string, number][];
}

/** Ключи программы по белому списку: bool — без значения, valued — со значением следующим словом или через «=». Незнакомый ключ — null. */
function readOpts(args: string[], bool: RegExp, valued: RegExp): Opts | null {
  const out: Opts = { pos: [], vals: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-") || a === "-") {
      out.pos.push(i);
      continue;
    }
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = eq === -1 ? a : a.slice(0, eq);
    if (valued.test(name)) {
      if (eq === -1 && ++i >= args.length) return null;
      out.vals.push([name, i]);
    } else if (eq !== -1 || !bool.test(a)) return null;
  }
  return out;
}

const optValue = (args: string[], [name, i]: [string, number]) => (args[i]!.startsWith(`${name}=`) ? args[i]!.slice(name.length + 1) : args[i]!);

/** Функции и слова SQL, которые могут стоять перед скобкой в запросе на чтение. writefile, edit, load_extension сюда не входят. */
const SQL_WORDS = new Set(
  ("count max min sum avg total coalesce ifnull nullif length lower upper substr substring trim ltrim rtrim replace round abs date time datetime julianday strftime unixepoch " +
    "group_concat json_extract json_array_length typeof cast instr hex iif " +
    "select from where and or not in exists on as join values when then else case over by having union all except intersect limit using filter distinct offset between is").split(" "),
);
const SQL_PRAGMA = /^pragma\s+(?:integrity_check|quick_check|user_version|schema_version|foreign_key_check|table_list|table_info\s*\(\s*\w+\s*\)|index_list\s*\(\s*\w+\s*\))$/i;

/**
 * Запрос к sqlite только читает: каждое выражение — SELECT или PRAGMA из списка, перед скобкой стоят только знакомые
 * функции. Ключ -readonly закрывает запись в базу, но не команды оболочки sqlite («.shell», «.output») и не функции,
 * которые пишут файлы (writefile, edit): поэтому имя в кавычках, комментарии и незнакомая функция — отказ.
 */
export function readOnlySql(sql: string): boolean {
  if (!sql.trim() || sql.length > 1500 || /["`[\]\\\n\r]|--|\/\*/.test(sql)) return false;
  const bare = sql.replace(/'(?:[^']|'')*'/g, "''");
  if (bare.replace(/''/g, "").includes("'")) return false;
  const stmts = bare.split(";").map((s) => s.trim()).filter(Boolean);
  if (!stmts.length || !stmts.every((s) => /^select\b/i.test(s) || SQL_PRAGMA.test(s))) return false;
  for (const m of bare.matchAll(/([A-Za-z_]\w*)\s*\(/g)) if (!SQL_WORDS.has(m[1]!.toLowerCase()) && !/^pragma\s/i.test(bare.slice(0, m.index).split(";").at(-1)!.trimStart())) return false;
  return true;
}

/** Номера аргументов, которые не имена файлов (шаблон поиска, формат вывода, запрос), или null — программа с такими аргументами не только читает. */
type RemoteCheck = (args: string[]) => ReadonlySet<number> | null;
const NONE: ReadonlySet<number> = new Set();
const plain: RemoteCheck = () => NONE;
const allArgs: RemoteCheck = (a) => new Set(a.keys());

/** grep: шаблон — значение -e или первое слово без дефиса. Обход папок целиком и шаблоны из файла — карточка. */
const remoteGrep: RemoteCheck = (a) => {
  for (const x of a) {
    if (/^--(?:regexp=|file\b|recursive|dereference-recursive|directories)/.test(x)) return null;
    // в связке коротких ключей e и f забирают значение, r, R и d обходят папку, D читает устройства: шаблон и файл уже не различить
    if (/^-[a-zA-Z0-9]/.test(x) && x !== "-e" && /[efrRdD]/.test(x.slice(1))) return null;
  }
  const e = a.indexOf("-e") !== -1 ? a.indexOf("-e") : a.indexOf("--regexp");
  if (e !== -1) return a[e + 1] === undefined ? null : new Set([e + 1]);
  const first = a.findIndex((x) => !x.startsWith("-"));
  return first === -1 ? null : new Set([first]);
};

/** Подкоманда docker → ключи без значения, ключи со значением, сколько позиционных аргументов допустимо. */
const DOCKER_SUBS = new Map<string, [RegExp, RegExp, (pos: number) => boolean]>([
  ["ps", [/^(?:-a|--all|-q|--quiet|--no-trunc|-l|--latest|-s|--size)$/, /^(?:-f|--filter|--format|-n|--last)$/, (n) => n === 0]],
  ["images", [/^(?:-a|--all|-q|--quiet|--no-trunc|--digests)$/, /^(?:-f|--filter|--format)$/, (n) => n <= 1]],
  ["logs", [/^(?:-t|--timestamps|--details)$/, /^(?:--since|--until|--tail|-n)$/, (n) => n === 1]],
  ["inspect", [/^(?:-s|--size)$/, /^(?:-f|--format|--type)$/, (n) => n >= 1]],
  ["compose ps", [/^(?:-a|--all|-q|--quiet|--services)$/, /^(?:--format|--filter|--status)$/, () => true]],
  ["compose logs", [/^(?:-t|--timestamps|--no-color|--no-log-prefix)$/, /^(?:--since|--until|--tail|-n)$/, () => true]],
]);

/**
 * Формат docker inspect называет только поля: {{.State.Status}}, {{json .Config.Healthcheck}}, {{range .State.Health.Log}}…{{end}}.
 * Объект целиком, окружение, команда запуска и любые функции шаблона (printf, конвейер) — отказ: так печатаются переменные контейнера.
 */
function inspectFormat(fmt: string): boolean {
  const rest = fmt.replace(/\{\{([^{}]*)\}\}/g, (_all, body: string) => {
    const b = body.trim();
    const m = /^(?:(?:json|range)\s+)?((?:\.[A-Za-z]\w*)+)$/.exec(b);
    const fields = m ? m[1]!.slice(1).split(".") : [];
    return b === "end" || (m && !fields.some((f) => /^env$/i.test(f)) && !/^(?:Config|HostConfig|Args|Cmd|Entrypoint|Labels|Mounts)$/i.test(fields.at(-1)!)) ? "" : "{{";
  });
  return !/[{}]/.test(rest);
}

/** docker: только списки, журналы и inspect с форматом. exec, run, cp, compose up и общие ключи (-H, --context) — карточка. */
const remoteDocker: RemoteCheck = (a) => {
  let at = 1;
  let sub = a[0] ?? "";
  if (sub === "compose") {
    while (/^(?:-f|--file|-p|--project-name)$/.test(a[at] ?? "")) at += 2;
    sub = `compose ${a[at] ?? ""}`;
    at++;
  }
  const rule = DOCKER_SUBS.get(sub);
  const rest = a.slice(at);
  const o = rule ? readOpts(rest, rule[0], rule[1]) : null;
  if (!rule || !o || !rule[2](o.pos.length)) return null;
  if (sub === "inspect") {
    // без формата inspect печатает переменные окружения контейнера; формат — только названные поля, не объект целиком
    const f = o.vals.find(([k]) => k === "-f" || k === "--format");
    if (!f || !inspectFormat(optValue(rest, f))) return null;
  }
  return new Set(o.vals.filter(([k]) => /^(?:-f|--filter|--format)$/.test(k)).map(([, i]) => i + at));
};

const remoteSqlite: RemoteCheck = (a) => {
  const o = readOpts(a, /^-(?:readonly|header|noheader|column|csv|json|line|list|table|box|markdown|batch|bail|safe)$/, /^-(?:separator|nullvalue)$/);
  const taken = new Set(o?.vals.map(([, i]) => i));
  if (!o || o.pos.length !== 2 || !a.some((x, i) => x === "-readonly" && !taken.has(i))) return null;
  return readOnlySql(a[o.pos[1]!]!) ? new Set([o.pos[1]!, ...taken]) : null;
};

/** Программы, которые на сервере только читают. Короткий список по карточкам недели 18–24.11 и обычным командам «логи и статус». */
const REMOTE = new Map<string, RemoteCheck>([
  ...["ls", "cat", "head", "wc", "stat", "du", "df", "od", "cut", "readlink", "uptime", "free", "id", "whoami", "uname", "pwd"].map((p): [string, RemoteCheck] => [p, plain]),
  ["echo", allArgs],
  ["cd", (a) => (a.length === 1 && !a[0]!.startsWith("-") ? NONE : null)],
  ["tail", (a) => (a.some((x) => /^-[a-zA-Z0-9]*[fF]|^--(?:follow|retry)/.test(x)) ? null : NONE)],
  ["grep", remoteGrep],
  ["egrep", remoteGrep],
  ["fgrep", remoteGrep],
  ["sort", (a) => (readOpts(a, /^(?:-[bdfgiMhnRrVczsu]+|--reverse|--numeric-sort|--unique|--human-numeric-sort|--ignore-case|--version-sort)$/, /^(?:-k|-t|--key|--field-separator)$/) ? NONE : null)],
  ["uniq", (a) => ((readOpts(a, /^(?:-[cdiu]+|--count|--repeated|--unique|--ignore-case)$/, /^(?:-f|-s|-w)$/)?.pos.length ?? 2) <= 1 ? NONE : null)],
  // sed — только печать диапазона строк, как в локальном белом списке
  ["sed", (a) => (a[0] === "-n" && /^(\d+|\$)(,(\d+|\$))?p$/.test(a[1] ?? "") && a.slice(2).every((x) => !x.startsWith("-")) ? new Set([1]) : null)],
  ["find", (a) => (a.some((x) => FIND_BAD.has(x)) ? null : NONE)],
  ["command", (a) => (a.length === 2 && /^-[vV]$/.test(a[0]!) && /^[\w.-]+$/.test(a[1]!) ? NONE : null)],
  ["date", (a) => (readOpts(a, /^(?:-u|-R|-I[a-z]*|--utc|--universal|--rfc-email)$/, /^(?:-d|--date|--rfc-3339)$/)?.pos.every((i) => a[i]!.startsWith("+")) ? allArgs(a) : null)],
  // BSD-ключ «e» у ps печатает окружение процессов: буквы ключей — по списку
  ["ps", (a) => (readOpts(a, /^-[eAfFlHjw]+$/, /^(?:-o|-p|-C|-u|-U|--sort)$/)?.pos.every((i) => /^(?:aux[fw]*|ax|x)$/.test(a[i]!)) ? NONE : null)],
  ["journalctl", (a) => (readOpts(a, /^(?:-[xerkqam]+|--no-pager|--utc|--reverse|--dmesg|--quiet|--all|--no-hostname|--catalog|--pager-end|--system)$/, /^(?:-u|-n|-p|-o|-S|-U|-g|-t|--unit|--lines|--priority|--output|--since|--until|--grep|--identifier)$/)?.pos.length === 0 ? NONE : null)],
  ["systemctl", (a) => {
    const o = readOpts(a, /^(?:--no-pager|-l|--full|-a|--all|--plain|--no-legend|-q|--quiet|--failed)$/, /^(?:-n|--lines|-t|--type|--state)$/);
    return o && /^(?:is-active|is-enabled|is-failed|status|list-units|list-timers|list-unit-files|cat|show)$/.test(a[o.pos[0] ?? -1] ?? "") ? NONE : null;
  }],
  ["docker", remoteDocker],
  ["sqlite3", remoteSqlite],
  ...["nproc", "hostname", "lsblk", "lscpu"].map((p): [string, RemoteCheck] => [p, (a) => (a.every((x) => /^-[a-zA-Z]+$/.test(x)) ? NONE : null)]),
  // сокеты: только список, -K закрывает соединения
  ["ss", (a) => (a.every((x) => /^-[tulnpaxwe46]+$/.test(x)) ? NONE : null)],
  // awk — только печать: без system(), getline, вывода в файл или программу; ключ -F
  ["awk", (a) => {
    const o = readOpts(a, /^$/, /^-F$/);
    const prog = o ? a[o.pos[0] ?? -1] : undefined;
    if (!o || prog === undefined || /\bsystem\s*\(|\bgetline\b|[|>]|\bclose\s*\(|\bfflush\b|\bENVIRON\b/.test(prog)) return null;
    return new Set([o.pos[0]!, ...o.vals.map(([, i]) => i)]);
  }],
  ["fail2ban-client", (a) => (a[0] === "status" && a.length <= 2 && a.slice(1).every((x) => /^[\w.-]+$/.test(x)) ? NONE : null)],
]);
/** Программы, которые печатают содержимое файла: шаблон имени у них мог бы раскрыться в файл с секретами. */
const CONTENT_READERS = new Set(["cat", "head", "tail", "od", "cut", "sort", "uniq", "grep", "egrep", "fgrep", "sed", "wc"]);

/** Имя программы, если простая команда на сервере только читает, иначе null. */
function remotePart(words: string[]): string | null {
  const [prog, ...args] = words;
  const check = prog ? REMOTE.get(prog) : undefined;
  const text = check?.(args);
  if (!prog || !text) return null;
  for (const [i, a] of args.entries()) {
    if (text.has(i)) continue;
    const v = a.startsWith("--") && a.includes("=") ? a.slice(a.indexOf("=") + 1) : a;
    if (REMOTE_SECRET.test(v) || secretWord(v)) return null;
    if (CONTENT_READERS.has(prog) && /[*?[\]]/.test(v)) return null;
  }
  return prog;
}

/** Узел и программы удалённой команды, если вызов ssh только читает сервер. args — слова после «ssh», уже без кавычек. */
function sshRead(args: string[]): { host: string; progs: string[] } | null {
  let i = 0;
  for (; args[i] === "-o"; i += 2) if (!SSH_OPTION.test(args[i + 1] ?? "")) return null;
  const host = args[i++];
  if (!host || !SSH_HOST.test(host) || localHost(host)) return null;
  // Так команду собирает сам ssh: слова через пробел, дальше её разбирает оболочка сервера
  const remote = args.slice(i).join(" ").replace(BASH_HARMLESS, " ");
  if (!remote.trim() || remote.length > 1500) return null;
  const parts = split(remote, "bash");
  if (typeof parts === "string" || !parts.length) return null;
  const progs: string[] = [];
  for (const words of parts) {
    const prog = remotePart(words.map((w) => w.text));
    if (!prog) return null;
    if (!progs.includes(prog)) progs.push(prog);
  }
  return { host, progs };
}

/**
 * Подпись для журнала, если команда целиком — чтение сервера по ssh, иначе null (тогда карточка, как раньше).
 * Условия: bash; из жёсткого списка сработало одно правило — удалённый сервер (рядом с git push, деплоем или
 * адресом ядра — карточка); в команде нет подстановок, переменных, heredoc и записи в файл; каждая простая команда —
 * либо ssh с буквальной читающей удалённой командой, либо из локального белого списка (`cd проект && ssh … | tail -5`);
 * ssh не получает вывод другой команды. scp, sftp, rsync, sudo, проброс портов, оболочка без команды — карточка.
 */
export function sshReadOnly(command: string, root: string, shell: Shell = "bash", del?: DeleteCtx): string | null {
  if (shell !== "bash") return null;
  const reasons = ownerReasons(command, shell, del);
  if (reasons.length !== 1 || reasons[0] !== SSH_RULE) return null;
  const cmd = command.trim();
  // Обход серверов циклом по буквальному списку: `for h in web db cache; do ssh $h 'df -h'; done` — то же, что команда
  // на каждый узел; тело проверяется для каждого с подставленным именем
  const loop = /^for\s+([A-Za-z_]\w*)\s+in\s+([\w.@-]+(?:[ \t]+[\w.@-]+)*)\s*;\s*do\s+([\s\S]+?)\s*;?\s*done$/.exec(cmd);
  if (loop) {
    const [, v, list, body] = loop;
    if (/\b(?:for|while|until|do|done)\b/.test(body!)) return null;
    const each = list!.split(/\s+/).map((h) => body!.replace(new RegExp(`"?\\$(?:\\{${v}\\}|${v}\\b)"?`, "g"), h));
    const seen = each.map((b) => sshReadOnly(b, root, shell, del));
    return seen.every((x) => x !== null) ? seen.join("; ") : null;
  }
  if (cmd.length > 2000 || /<<|<\(|>\(/.test(cmd)) return null;
  const piped: boolean[] = [];
  const parts = split(cmd.replace(BASH_HARMLESS, " "), shell, piped);
  if (typeof parts === "string") return null;
  const ctx: Ctx = { root: path.resolve(root), cwd: path.resolve(root) };
  const seen: string[] = [];
  for (const [k, words] of parts.entries()) {
    if (words[0]!.text !== "ssh") {
      if (partVerdict(words, ctx, shell, { feeds: piped[k + 1] === true }).issue) return null;
      continue;
    }
    const read = piped[k] ? null : sshRead(words.slice(1).map((w) => w.text));
    if (!read) return null;
    seen.push(`${read.host}: ${read.progs.join(", ")}`);
  }
  return seen.length ? `ssh, только чтение · ${seen.join("; ")}` : null;
}
