// Папки проектов: корни (каждая вложенная папка — проект), отдельные папки и сам репозиторий Jarvis. Единственное место,
// где решается «папка проекта ли это» и какой у неё id: сборка проектов (core/projects.ts), чтение консультантом
// (core/consult.ts), выдача ключей (core/vault.ts) и «Открыть в Проводнике» спрашивают здесь. Список меняет только владелец
// в панели (planFolders). Устройство — docs/boundaries/folders.md.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fail } from "./errors.ts";
import { foreignIndex } from "./memory.ts";
import { closedFolder, fullPath, insideDir, memoryFrom, memoryGone, memoryProblem, paths, placeKey } from "./paths.ts";

/** Поля настроек о папках. projectRoots нет — папка «Документы» (paths.documents). */
export interface FolderSettings {
  /** Папка памяти. Действует после перезапуска ядра (pickMemory в core/paths.ts). */
  memoryDir?: string;
  projectRoots?: string[];
  projectDirs?: string[];
}
/** Правка из панели: null — вернуть умолчание. */
export type FoldersPatch = { [K in keyof FolderSettings]?: FolderSettings[K] | null };

/** Места с готовым ключом сравнения: по ним на каждой сборке раскладываются тысячи сессий истории. */
type Place = { dir: string; key: string };
const place = (d: string): Place => ({ dir: path.resolve(d), key: path.resolve(d).toLowerCase() });
const under = (key: string, p: Place) => key === p.key || key.startsWith(p.key + path.sep);
const CODE = place(paths.code), MEMORY = place(paths.memory);
let live: { roots: readonly string[]; dirs: readonly string[]; rootKeys: Place[]; own: Place[] };
/** id папок на минуту: зовётся на каждую сессию истории. */
const ids = new Map<string, { at: number; id: string }>();

/** Список владельца начинает действовать: зовёт ядро при старте и после правки настроек. */
export function setPlaces(s: FolderSettings): void {
  const roots = s.projectRoots ?? [paths.documents], dirs = s.projectDirs ?? [];
  live = { roots, dirs, rootKeys: roots.map(place), own: [CODE, ...dirs.map(place)] };
  ids.clear();
}
setPlaces({});

/**
 * Папка проекта, внутри которой лежит путь; null — вне папок проектов. Из вложенных друг в друга берётся самая глубокая.
 * Память принадлежит самому Jarvis, где бы ни лежала: в ней идут разговоры ведущих.
 */
export function projectDirAt(p: string): string | null {
  const full = path.resolve(p), key = full.toLowerCase();
  if (under(key, MEMORY)) return paths.code;
  let best = "";
  for (const d of live.own) if (d.dir.length > best.length && under(key, d)) best = d.dir;
  for (const r of live.rootKeys) {
    if (key === r.key || !under(key, r)) continue;
    const end = full.indexOf(path.sep, r.dir.length + 1);
    const child = end === -1 ? full : full.slice(0, end);
    if (child.length > best.length) best = child;
  }
  return best || null;
}

/**
 * id проекта по его папке: «doc:<имя>», а если папка с таким именем уже есть в месте, которое стоит раньше (корни,
 * отдельные папки, сам Jarvis), — «doc:<имя>~<хеш пути>».
 * ponytail: тёзка, появившийся в более раннем месте, забирает короткий id себе, и статус с заметками прежнего проекта
 * остаются под коротким; лечится таблицей «папка → id» на диске, когда такое случится на деле.
 */
export function projectId(dir: string): string {
  const hit = ids.get(dir);
  if (hit && Date.now() - hit.at < 60e3) return hit.id;
  const { key } = place(dir), name = path.basename(key);
  const places = [...live.rootKeys.map((r) => path.join(r.key, name)), ...[...live.own.slice(1), CODE].map((d) => d.key).filter((d) => path.basename(d) === name)];
  const mine = places.indexOf(key);
  const taken = places.slice(0, mine === -1 ? places.length : mine).some((d) => fs.existsSync(d));
  const id = `doc:${name}${taken ? "~" + createHash("sha256").update(key).digest("hex").slice(0, 6) : ""}`;
  ids.set(dir, { at: Date.now(), id });
  return id;
}

/**
 * Почему папка — не папка проекта: не лежит прямо в корне и не названа сама (вложенная, посторонняя, ссылка или соединение
 * наружу — по настоящим путям), закрытое место, файл вместо папки, папки нет. null — годится.
 */
export function projectDirProblem(dir: string, name: string): string | null {
  const child = (d: string, root: string) => path.dirname(d) === root && d !== root;
  const { key } = place(dir);
  const own = live.own.some((d) => d.key === key);
  const root = live.rootKeys.find((r) => child(key, r.key));
  if (!own && !(root && child(placeKey(dir), placeKey(root.dir)))) return `Папка «${name}» не лежит прямо в папках проектов.`;
  const closed = closedFolder(dir);
  if (closed) return `Папка «${name}» проектом быть не может: ${closed}.`;
  try {
    // Проводнику с файлом нельзя: explorer.exe <файл> открывает его программой по умолчанию, то есть запускает
    if (!fs.statSync(dir).isDirectory()) return `«${name}» — файл, а не папка проекта.`;
  } catch {
    return `Папки проекта «${name}» нет на диске.`;
  }
  return null;
}

/** Состояние названной владельцем папки — договор с панелью (FolderState в web/src/lib/types.ts). */
export interface FolderState {
  path: string;
  ok: boolean;
  note: string | null;
}
/** Что нашёл обход: папки проектов полными путями и состояние каждого корня и отдельной папки. */
export interface FolderScan {
  dirs: string[];
  roots: FolderState[];
  single: FolderState[];
}

const REASONS: Record<string, string> = { ENOENT: "папки нет: диск отключён или её перенесли", ENOTDIR: "это файл, а не папка", EPERM: "Windows не даёт её прочитать", EACCES: "Windows не даёт её прочитать" };
const reason = (e: unknown) => {
  const code = (e as NodeJS.ErrnoException).code ?? "ошибка чтения";
  return REASONS[code] ?? `не читается (${code})`;
};

/** Обход папок проектов. Недоступная папка — строка с причиной, остальные показываются. Сам Jarvis в списке всегда. */
export async function scanFolders(): Promise<FolderScan> {
  const dirs = new Map<string, string>();
  const add = (d: string) => {
    const p = place(d);
    if (!dirs.has(p.key)) dirs.set(p.key, p.dir);
  };
  const visit = (list: readonly string[], look: (dir: string) => Promise<string | null>) =>
    Promise.all(list.map(async (dir): Promise<FolderState> => {
      const closed = closedFolder(dir);
      if (closed) return { path: dir, ok: false, note: closed };
      try {
        return { path: dir, ok: true, note: await look(dir) };
      } catch (e) {
        return { path: dir, ok: false, note: reason(e) };
      }
    }));
  const inner = new Set([...live.rootKeys, MEMORY].map((p) => p.key));
  const roots = await visit(live.roots, async (root) => {
    const found = (await fsp.readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && !/^[.$]/.test(d.name) && d.name !== "node_modules")
      .map((d) => path.join(root, d.name))
      .filter((d) => !inner.has(place(d).key));
    found.forEach(add);
    return `проектов: ${found.length}`;
  });
  const single = await visit(live.dirs, async (dir) => {
    await fsp.readdir(dir);
    add(dir);
    return null;
  });
  add(paths.code);
  return { dirs: [...dirs.values()], roots, single };
}

/** Папки проектов, как их назвал владелец, и сам Jarvis: здесь панель показывает файлы (core/viewer.ts). */
export const projectPlaces = (): string[] => [...live.roots, ...live.dirs, paths.code];

/** Названные папки, которых сейчас нет на месте: перенесли, отключили диск. */
export const missingPlaces = (): string[] => [...live.roots, ...live.dirs].filter((d) => !fs.existsSync(d));

/**
 * Папка лежит в месте, которого сейчас нет: отключён диск, а не удалён проект. Его страница с заметками ждёт, пока место
 * вернётся (core/pages.ts), и её имя не достаётся тёзке (assignSlugs в core/projects.ts).
 */
export const placeAway = (dir: string): boolean => missingPlaces().some((p) => under(place(dir).key, place(p)));

/**
 * Папки для снимка панели: договор FoldersView в web/src/lib/types.ts. note — что ядро узнало о памяти при старте, chosen —
 * папка из настроек. Пропасть после старта может и рабочая папка, и выбранная, которая ещё ждёт перезапуска. Память из
 * переменной JARVIS_MEMORY сильнее настройки: выбранная в работу не вернётся, и её пропажа ничего не значит.
 */
export function foldersView(scan: Pick<FolderScan, "roots" | "single">, note: string | null = null, chosen?: string, from = memoryFrom) {
  const gone = [paths.memory, from === "env" ? undefined : chosen].find((d) => d && !fs.existsSync(d));
  return { code: paths.code, memory: paths.memory, memoryFrom: from, memoryProblem: note ?? (gone ? memoryGone(gone) : null), roots: scan.roots, dirs: scan.single };
}

/**
 * Проверить правку папок и вернуть все три поля как они станут; undefined — умолчание. Проверяются только новые папки:
 * отключённый диск из прежнего списка не мешает поправить остальное. Отказ — исключение со словами.
 */
export function planFolders(was: FolderSettings, patch: FoldersPatch): FolderSettings {
  const list = (v: unknown, what: string): string[] => {
    if (!Array.isArray(v) || v.length > 50 || v.some((x) => typeof x !== "string" || !x.trim() || x.length > 400)) throw fail(`${what}: ожидался список папок, не больше 50`);
    return v.map((x: string) => (fullPath(x.trim()) ? path.resolve(x.trim()) : x.trim()));
  };
  const roots = patch.projectRoots === undefined ? was.projectRoots : patch.projectRoots === null ? undefined : list(patch.projectRoots, "Папки с проектами");
  const dirs = patch.projectDirs === undefined ? was.projectDirs : patch.projectDirs === null ? undefined : list(patch.projectDirs, "Отдельные проекты");
  let memory = was.memoryDir;
  if (patch.memoryDir !== undefined) {
    if (patch.memoryDir !== null && (typeof patch.memoryDir !== "string" || patch.memoryDir.length > 400)) throw fail("Папка памяти: ожидался полный путь");
    memory = patch.memoryDir?.trim() || undefined;
  }

  // «Документы» — умолчание, вернуться к нему можно и когда папки сейчас нет
  const old = new Set([paths.documents, ...(was.projectRoots ?? []), ...(was.projectDirs ?? [])].map(placeKey));
  const all = [...(roots ?? [paths.documents]), ...(dirs ?? [])];
  const seen = new Set<string>();
  for (const d of all) {
    const key = placeKey(d);
    if (seen.has(key)) throw fail(`Папка ${d} названа дважды`);
    seen.add(key);
    if (!old.has(key)) {
      const why = newPlaceProblem(d, [paths.memory, ...(memory ? [memory] : [])]);
      if (why) throw fail(`Папку ${d} добавить нельзя: ${why}`);
    }
  }
  const inRoot = (dirs ?? []).find((d) => !old.has(placeKey(d)) && (roots ?? [paths.documents]).some((r) => path.dirname(placeKey(d)) === placeKey(r)));
  if (inRoot) throw fail(`Папка ${inRoot} уже среди проектов: она лежит в папке ${path.dirname(inRoot)}`);

  if (memory && memory !== was.memoryDir) {
    const why = memoryProblem(memory, all) ?? notFolder(memory) ?? (foreignIndex(memory) ? "в ней уже есть свой INDEX.md, а под этим именем ядро ведёт индекс проектов. Выбери другую папку или новую подпапку в этой" : null);
    if (why) throw fail(`Папка памяти ${memory} не годится: ${why}`);
    memory = path.resolve(memory);
  }
  return { memoryDir: memory, projectRoots: roots, projectDirs: dirs };
}

function newPlaceProblem(dir: string, memory: string[]): string | null {
  if (!fullPath(dir)) return "нужен полный путь";
  const closed = closedFolder(dir);
  if (closed) return closed;
  const key = placeKey(dir);
  if (insideDir(key, placeKey(paths.code))) return "это папка самого Jarvis, он среди проектов всегда";
  if (memory.some((m) => insideDir(key, placeKey(m)))) return "это память Джарвиса";
  try {
    return fs.statSync(dir).isDirectory() ? null : REASONS.ENOTDIR!;
  } catch (e) {
    return reason(e);
  }
}

/**
 * Завести выбранную папку памяти. Зовёт запись настроек, до неё: дальше отсутствие папки значит, что её перенесли или
 * отключили диск, и новой пустой памяти на её месте ядро не заводит (pickMemory в core/paths.ts).
 */
export function makeMemory(dir: string): void {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  } catch (e) {
    throw fail(`Папка памяти ${dir} не создана (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}): настройки прежние`);
  }
}

/** Папку памяти заведёт выбор (makeMemory), но только рядом с тем, что есть: опечатка в пути не должна стать новым деревом папок. */
function notFolder(dir: string): string | null {
  try {
    return fs.statSync(dir).isDirectory() ? null : REASONS.ENOTDIR!;
  } catch {
    return fs.existsSync(path.dirname(dir)) ? null : `папки ${path.dirname(dir)} нет`;
  }
}

/** id проекта в запросе: только папка проекта («doc:имя»), без знаков пути и управляющих. */
export const OPEN_ID = /^doc:[^\\/:*?"<>|\u0000-\u001f]{1,120}$/u;

/**
 * Знаки, которые меняют разбор аргумента: запятая и точка с запятой — разделители у самого explorer.exe, кавычка —
 * граница аргумента, % ^ & | < > — подстановки и операторы командного процессора (его здесь нет, но путь с ними
 * слишком похож на попытку). Такая папка не открывается: путь можно скопировать.
 */
export const ARG_BAD = /[",;%^&|<>\u0000-\u001f]/;

export interface FolderProject {
  id: string;
  name: string;
  kind: string;
  path: string | null;
}

/** Запуск программы: в ядре — настоящий, в проверках — подменённый. Ошибка запуска — исключение. */
export type Launch = (file: string, args: string[], verbatim?: boolean) => Promise<void>;

export const explorerExe = () => path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe");

/** Настоящий запуск: без командного процессора, процесс отпущен; verbatim — кавычки в аргументах уже стоят. Код выхода Проводника не смотрим: он 1 и при успехе. */
export const launchDetached: Launch = (file, args, verbatim = false) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, { shell: false, detached: true, stdio: "ignore", windowsHide: false, windowsVerbatimArguments: verbatim });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });

/** Показать в Проводнике: папку — открыть, файл — выделить (/select), а не запустить. Знаки ARG_BAD в пути отсеивает вызывающий. */
export async function showInExplorer(target: string, what: "folder" | "file", launch: Launch = launchDetached): Promise<void> {
  try {
    await (what === "file" ? launch(explorerExe(), [`/select,"${target}"`], true) : launch(explorerExe(), [target]));
  } catch (e) {
    throw fail(`Проводник не запустился: ${(e as { code?: string }).code ?? "ошибка запуска"}`, 500);
  }
}

/**
 * Папка проекта для Проводника по id из запроса. Путь из запроса не берётся никогда: только проект из списка ядра
 * с видом documents, папка которого проходит projectDirProblem и не содержит знаков ARG_BAD.
 */
export function folderToOpen(projects: FolderProject[], id: unknown): { dir: string; name: string } {
  if (typeof id !== "string" || !OPEN_ID.test(id)) throw fail("Открыть в Проводнике можно только папку проекта");
  const p = projects.find((x) => x.id === id);
  if (!p || p.kind !== "documents" || !p.path) throw fail("Проект не найден в папках проектов", 404);
  const problem = projectDirProblem(p.path, p.name);
  if (problem) throw fail(problem);
  const dir = path.resolve(p.path);
  if (ARG_BAD.test(dir)) throw fail(`В пути папки «${p.name}» есть знак, который Проводник разберёт иначе (запятая, кавычка, %, & и подобные). Скопируй путь из меню.`);
  return { dir, name: p.name };
}

/** «Открыть в Проводнике»: проверка, затем explorer.exe с папкой одним аргументом. */
export async function openProjectFolder(projects: FolderProject[], id: unknown, launch: Launch = launchDetached): Promise<{ dir: string; name: string }> {
  const f = folderToOpen(projects, id);
  await showInExplorer(f.dir, "folder", launch);
  return f;
}
