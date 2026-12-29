// Где лежат код, память, данные и то, что ядро читает у программ. Единственное место, где эти папки вычисляются: репозиторий
// и память у каждого стоят по-своему, и правила защиты считаются отсюда, а не друг от друга. Всё — локальные файлы этой
// машины. Папки проектов — core/folders.ts: их список живой. Устройство — docs/boundaries/folders.md.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fail } from "./errors.ts";
import { readJson } from "./files.ts";

/**
 * Длинному имени пользователя или имени с пробелом Windows записывает TEMP коротко: C:\Users\RUNNER~1\… Правила сравнивают
 * пути как текст и не узнали бы временную папку, а тильда в команде — повод для карточки. Полное имя получают и ядро, и его программы.
 */
export function longPath(p: string): string {
  if (!/~\d/.test(p)) return p;
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}
for (const n of ["TEMP", "TMP"]) if (process.env[n]) process.env[n] = longPath(process.env[n]!);

const home = os.homedir();
const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
const data = path.join(localAppData, "Jarvis");
const code = path.resolve(import.meta.dirname, "..", "..");
// «Документы» при синхронизации с облаком переезжают в OneDrive. Нет ни одних — домашние: появятся, и ядро их подхватит
const documents = [path.join(home, "Documents"), ...(process.env.OneDrive ? ["Documents", "Документы"].map((n) => path.join(process.env.OneDrive!, n)) : [])];

/**
 * Папки, внутри и вокруг которых не бывает ни памяти, ни проектов. В память ведущий пишет без карточки, а папку проекта
 * исполнитель читает без вопроса: и то и другое открыло бы здесь ключи, журналы и настройки программ.
 */
const CLOSED: readonly (readonly [dir: string, what: string])[] = [
  [data, "данные Jarvis"],
  [path.join(home, ".jarvis"), "служебная папка Jarvis"],
  [path.join(home, ".claude"), "настройки Claude Code"],
  [path.join(home, ".codex"), "настройки Codex"],
  [path.join(home, ".gemini"), "настройки Antigravity"],
  [appData, "данные программ"],
  ...["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"].flatMap((n) => (process.env[n] ? [[process.env[n], "системная папка"] as const] : [])),
];
/** Код Jarvis внутри репозитория: ведущий правит его только карточкой, на Турбо — никак (fileRule в core/policy.ts). */
const CODE_PARTS = ["app", path.join("docs", "boundaries"), "CLAUDE.md"];

const memory = pickMemory({ env: process.env.JARVIS_MEMORY, file: path.join(data, "settings.json") });
/** Откуда взята папка памяти и что владельцу нужно о ней знать (выбранной в настройках нет или она не годится); null — всё в порядке. */
export const memoryFrom = memory.from;
export const memoryNote = memory.problem;

export const paths = {
  home,
  /** Корень репозитория, из которого идёт это ядро. */
  code,
  /** Папка памяти Джарвиса: его рабочая папка и то, что он пишет без спроса. */
  memory: memory.dir,
  documents: documents.find((d) => fs.existsSync(d)) ?? documents[0]!,
  claudeDir: path.join(home, ".claude"),
  projects: path.join(home, ".claude", "projects"),
  sessions: path.join(home, ".claude", "sessions"),
  skills: path.join(home, ".claude", "skills"),
  agents: path.join(home, ".claude", "agents"),
  plugins: path.join(home, ".claude", "plugins"),
  settings: path.join(home, ".claude", "settings.json"),
  claudeJson: path.join(home, ".claude.json"),
  planUsage: path.join(appData, "Claude", "plan-usage-history.json"),
  desktopConfig: path.join(appData, "Claude", "claude_desktop_config.json"),
  scratchWorkspaces: path.join(appData, "Claude", "scratch-workspaces"),
  // Своё: индекс, снимки статус-бара, проба лимита. Вне репозитория: в заголовках сессий бывают секреты.
  data,
  statusline: path.join(data, "statusline"),
  // Вложения владельца: байты под случайным id, имя файла — только в описании. Моделям папка закрыта вместе со всей data.
  attachments: path.join(data, "attachments"),
  // Одноразовые копии проектов для консультантов (core/snapshot.ts). Не во временной папке и не в папке данных:
  // оба места программе консультанта закрыты правилом целиком, и копию она бы не прочитала. Не в папках проектов:
  // там копия стала бы «проектом».
  copies: path.join(home, ".jarvis", "copies"),
  webDist: path.join(import.meta.dirname, "..", "web", "dist"),
};

/**
 * Журналы запусков (Run.save пишет, Control.load и сводка карточек читают). Разговор помощника лежит в подпапке leads/:
 * ядро, которое подпапки ещё не знало, читает только runs/*.json и после отката не примет его за Джарвиса. Раскладку знает только этот файл.
 */
export const RUNS_DIR = path.join(paths.data, "runs");
const LEAD_TALKS = "leads";
/** Папка журнала: helperTalk — разговор помощника (не Джарвиса и не исполнителя). */
export const journalDir = (helperTalk: boolean, runs = RUNS_DIR) => (helperTalk ? path.join(runs, LEAD_TALKS) : runs);
/** Все папки журналов: сама папка запусков и подпапка разговоров помощников (её может не быть). */
export const journalDirs = (runs = RUNS_DIR) => [runs, path.join(runs, LEAD_TALKS)];

/**
 * Папка памяти по порядку: переменная JARVIS_MEMORY, выбор владельца (memoryDir в settings.json), agent/ в репозитории, если
 * память там уже есть, ~/jarvis-memory. Только вычисляет: папку заводит seedMemory (core/memory.ts) при старте ядра.
 * Переменная с негодной папкой — ошибка, а не следующий вариант: её ставят ядру, поднятому на проверку, и запасная папка
 * оказалась бы настоящей памятью владельца. Выбранной папки нет на месте — путь остаётся, причина в problem: завёл её
 * сам выбор (makeMemory в core/folders.ts), значит, её перенесли или отключили диск.
 */
export function pickMemory(o: { env?: string; file: string; code?: string; home?: string }): { dir: string; from: "env" | "settings" | "repo" | "default"; problem: string | null } {
  if (o.env) {
    const dir = path.resolve(o.env);
    const why = memoryProblem(dir, [documents[0]!]);
    if (why) throw new Error(`JARVIS_MEMORY (${dir}) папкой памяти быть не может: ${why}`);
    return { dir, from: "env", problem: null };
  }
  let problem: string | null = null;
  try {
    const s = (readJson(o.file) ?? {}) as { memoryDir?: unknown; projectRoots?: unknown; projectDirs?: unknown };
    if (typeof s.memoryDir === "string" && s.memoryDir) {
      const list = (v: unknown, none: string[]) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : none);
      const why = memoryProblem(s.memoryDir, [...list(s.projectRoots, documents), ...list(s.projectDirs, [])]);
      const dir = path.resolve(s.memoryDir);
      if (!why) return { dir, from: "settings", problem: fs.existsSync(dir) ? null : memoryGone(dir) };
      problem = `Папка памяти из настроек (${s.memoryDir}) не годится: ${why}`;
    }
  } catch (e) {
    problem = `Папка памяти могла быть выбрана в настройках, но они не прочитаны: ${(e as Error).message}`;
  }
  const repo = path.join(o.code ?? code, "agent");
  const inRepo = ["CLAUDE.md", "TASKS.md"].some((f) => fs.existsSync(path.join(repo, f)));
  const dir = inRepo ? repo : path.join(o.home ?? home, "jarvis-memory");
  return { dir, from: inRepo ? "repo" : "default", problem: problem && `${problem}. Сейчас память — ${dir}` };
}

const away = (dir: string) => `Папки памяти ${dir} нет на месте: её перенесли, переименовали или отключили диск`;
/** Слова о пропавшей папке у старта ядра и у снимка панели: выбор папки действует после перезапуска. */
export const memoryGone = (dir: string) => `${away(dir)}. Новую на её месте ядро не заводит, и Джарвису негде вести заметки. Верни папку или выбери другую (Настройки → Папки) и перезапусти Jarvis`;
/** Папка памяти пропала, пока ядро работало: ведущему негде ни начать ход, ни вести заметки. */
export const lostMemory = (dir: string) => `${away(dir)}. Верни папку и попробуй ещё раз либо выбери другую (Настройки → Папки) и перезапусти Jarvis`;

/** Действию владельца нужна папка памяти, а её нет на месте: отказ словами до первого чтения, а не сбой «ENOENT» посреди дела. */
export function refuseLost(dir: string): void {
  if (!fs.existsSync(dir)) throw fail(lostMemory(dir), 409);
}

/** Почему папка не годится ни под память, ни под проекты, словами; null — годится. */
export function closedFolder(dir: string): string | null {
  return closedPlaces()(placeKey(dir));
}

/** То же для многих папок подряд: закрытые места ищутся на диске один раз. Спрашивают ключом placeKey. */
export function closedPlaces(): (key: string) => string | null {
  const zones = CLOSED.map(([zone, what]) => ({ zone, what, z: placeKey(zone) }));
  return (key) => {
    if (path.dirname(key) === key) return "это корень диска";
    for (const { zone, what, z } of zones) {
      if (insideDir(key, z)) return `это ${what} (${zone})`;
      if (insideDir(z, key)) return `внутри неё ${what} (${zone})`;
    }
    return null;
  };
}

/** Корень диска, место из CLOSED или папка вокруг него: рабочей папкой запуска они просмотра не открывают (closedToView). */
export const aroundClosed = (key: string): boolean => path.dirname(key) === key || CLOSED.some(([zone]) => insideDir(placeKey(zone), key));

/**
 * Закрыто ли место для просмотра файлов (core/viewer.ts); спрашивают ключом placeKey. Шире CLOSED: ещё весь AppData любого
 * пользователя и всё, что начинается с точки в домашней папке, — профили браузеров, входы программ, настройки ssh.
 * open — ключи рабочих мест, которые бывают и внутри закрытых (временная папка, планы, рабочие копии): спор решает более
 * глубокая папка, на равных — открыто (проект владельца в ~/.dotfiles). Данные Jarvis не открывает ничто.
 */
export function closedToView(open: readonly string[]): (key: string) => boolean {
  const own = placeKey(home), users = path.dirname(own), dataKey = placeKey(data);
  const zones = [...CLOSED.map(([zone]) => zone), localAppData].map(placeKey);
  return (key) => {
    if (insideDir(key, dataKey)) return true;
    // Все папки, где лежит файл, вложены друг в друга: длиннее путь — глубже папка
    const depth = (dirs: readonly string[]) => Math.max(0, ...dirs.filter((d) => insideDir(key, d)).map((d) => d.length));
    const [user, first] = insideDir(key, users) ? path.relative(users, key).split(path.sep) : [];
    const place = user && first ? path.join(users, user, first) : "";
    const hidden = place && (first!.toLowerCase() === "appdata" || (first!.startsWith(".") && insideDir(place, own))) ? [place] : [];
    return depth(open) < depth([...zones, ...hidden]);
  };
}

/**
 * Почему папка не годится под память; null — годится. Ведущий пишет в память без карточек, поэтому внутри неё не может
 * лежать ни код Jarvis, ни папка с проектами.
 */
export function memoryProblem(dir: string, projects: readonly string[]): string | null {
  if (!fullPath(dir)) return "нужен полный путь";
  const closed = closedFolder(dir);
  if (closed) return closed;
  const key = placeKey(dir);
  if (isJarvisCode(dir) || CODE_PARTS.some((p) => insideDir(placeKey(path.join(code, p)), key))) return `это код Jarvis (${code})`;
  const held = projects.find((p) => insideDir(placeKey(p), key));
  return held ? `внутри неё папка проектов (${held})` : null;
}

/** Полный путь Windows — с диском или сетевой: «\\папка» без диска зависела бы от того, откуда запущено ядро. */
export function fullPath(p: string): boolean {
  return path.isAbsolute(p) && path.parse(p).root.length > 1;
}

/** Файл — код Jarvis (CODE_PARTS): по названному пути или по настоящему, к репозиторию может вести и ссылка. */
export function isJarvisCode(file: string): boolean {
  const abs = path.resolve(file), key = placeKey(file);
  return CODE_PARTS.some((p) => insideDir(abs, path.join(code, p)) || insideDir(key, placeKey(path.join(code, p))));
}

/** Папка — сам Jarvis: репозиторий, из которого идёт это ядро, а не проект с таким же именем. */
export const isSelf = (dir: string): boolean => placeKey(dir) === placeKey(code);

/**
 * Путь к своему диску обычной записью: сетевую (\\localhost\C$\…, \\127.0.0.1\C$\…, \\ИМЯ\C$\…) и служебную (\\?\C:\…,
 * \\.\C:\…) Windows открывает как C:\…, а правила путей сочли бы их чужим местом. Путь к чужому компьютеру не меняется.
 */
export function ownDisk(p: string): string {
  const s = p.replace(/\//g, "\\");
  if (process.platform !== "win32" || !/^\\(?:\\|\?\?\\)/.test(s)) return p;
  const bare = s.replace(/^\\[\\?][?.]\\(?:UNC(?=\\)\\?)?/i, (m) => (/UNC/i.test(m) ? "\\\\" : ""));
  if (/^[a-z]:(?:\\|$)/i.test(bare)) return path.normalize(bare);
  const [, host, disk, rest] = /^\\\\([^\\]+)\\+([a-z])\$(\\.*)?$/i.exec(bare) ?? [];
  return host && ownHost(host.toLowerCase()) ? path.normalize(`${disk}:${rest ?? "\\"}`) : p;
}
const ownHost = (h: string) =>
  h === "localhost" || /^127\.[\d.]+$/.test(h) || h.split(".")[0] === os.hostname().toLowerCase() || Object.values(os.networkInterfaces()).some((l) => l?.some((x) => x.address === h));

/**
 * Ключ папки для сравнения «та же самая»: полный путь со снятыми ссылками (junction и symlink Windows ведут к своей цели),
 * на Windows без регистра. Чего ещё нет, считается от ближайшей существующей папки.
 */
export function placeKey(p: string): string {
  let abs = path.resolve(ownDisk(p));
  const suffix: string[] = [];
  for (;;) {
    try {
      abs = fs.realpathSync.native(abs);
      break;
    } catch {
      if (abs === path.dirname(abs)) break;
      suffix.unshift(path.basename(abs));
      abs = path.dirname(abs);
    }
  }
  const key = path.join(abs, ...suffix);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

/** Лежит ли файл в папке (или это она сама): по полным путям, на Windows без учёта регистра. Папка — и корень диска. */
export function insideDir(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * Папка настроек агентов в проекте — под всеми именами, под которыми её ищет Antigravity: скиллы, правила, хуки, MCP,
 * плагины. Список один на всех, кому эта папка важна: забытое имя открыло бы хуки обычной правкой кода.
 */
export const AGENTS_NAMES = [".agents", ".agent", "_agents", "_agent"];

/** Имя устройства Windows (с любым расширением): файла с таким именем не создать. */
export const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export const OWN_PORT = 4780;
export const PORT = Number(process.env.JARVIS_PORT ?? OWN_PORT);
export const HOST = "127.0.0.1";

/** Сравнимый вид пути Windows: нижний регистр, обратные слэши, без хвостового слэша. */
export function normPath(p: string): string {
  return p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}
