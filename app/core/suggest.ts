// Подсказки поля ввода: «@» — файлы проекта, «/» — скиллы и команды, которые запуск поймёт. Только чтение: файлы называет
// git (или обход папки, если git её не ведёт), их содержимое не открывается, файлы с секретами в список не попадают.
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { closedPlaces, paths } from "./paths.ts";
import { isSecretPath, isTokenPath, isVaultName } from "./policy.ts";
import { secretName } from "./secrets.ts";
import { catalog, claudeSees, frontmatter, plugins, runSkills, skillIndex, skillUsage } from "./skills.ts";

/** Путей в списке: панель ищет по нему сама, без запроса на каждую букву. ponytail: проект крупнее — искать в ядре. */
const FILES_MAX = 20_000;
const WALK_MS = 1500;
/** Папки, которых человек руками не касается: вне git их нечем отсеять. */
const SKIP = new Set([".git", "node_modules", "dist", "build", "out", "target", "vendor", "__pycache__", ".venv", "venv", ".next", ".cache"]);

/** Файлы, которые git ведёт или ещё не добавил, без пропущенных им. null — git папку не ведёт или не ответил. */
function gitFiles(cwd: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    // fsmonitor в настройках репозитория — чужая программа: чтение списка её не запускает
    const args = ["-c", "core.fsmonitor=false", "-C", cwd, "ls-files", "-z", "--cached", "--others", "--exclude-standard"];
    execFile("git", args, { windowsHide: true, timeout: 10e3, maxBuffer: 64 << 20, encoding: "utf8" }, (e, out) =>
      // Вложенный репозиторий git называет папкой
      resolve(e ? null : [...new Set(out.split("\0"))].filter((f) => f && !f.endsWith("/"))),
    );
  });
}

async function walk(root: string): Promise<{ files: string[]; cut: boolean }> {
  const files: string[] = [];
  const until = performance.now() + WALK_MS;
  const queue = [""];
  for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
    if (files.length >= FILES_MAX || performance.now() > until) return { files, cut: true };
    let list: fs.Dirent[] = [];
    try {
      list = await fsp.readdir(path.join(root, dir), { withFileTypes: true });
    } catch {
      // закрытая папка
    }
    for (const e of list) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      // Ссылка — ни файл, ни папка: по ней обход из проекта не выйдет
      if (e.isDirectory()) {
        if (!SKIP.has(e.name) && !hiddenFile(e.name)) queue.push(rel);
      } else if (e.isFile()) files.push(rel);
    }
  }
  return { files, cut: false };
}

const hiddenFile = (name: string) => secretName(name) || isVaultName(name) ||
  /^(?:\.git|\.ssh|\.gnupg|\.aws|\.codex|\.jarvis|\.gemini|\.mcp\.json|auth\.json|tokens?\.json)$/i.test(name);

const keyOf = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;

/** Список проектов включает папки из истории. Не обходим сеть, корни, закрытые места и ссылки на них. */
export async function allowedRoot(dir: string, closed = closedPlaces()) {
  if (!path.isAbsolute(dir) || /^[\\/]{2}/.test(dir) || closed(keyOf(path.resolve(dir))) || dir.split(/[\\/]/).some(hiddenFile)) return false;
  const real = await fsp.realpath(dir).catch(() => "");
  return !!real && !path.relative(dir, real) && !closed(keyOf(real));
}

/** Файлы проекта от его папки, косые прямые. cut — названы не все. */
export async function projectFiles(cwd: string): Promise<{ files: string[]; cut: boolean }> {
  if (!(await allowedRoot(cwd))) return { files: [], cut: false };
  const git = await gitFiles(cwd);
  // Папка внутри чужого репозитория, который её не ведёт, для git пуста
  const { files, cut } = git?.length ? { files: git, cut: false } : await walk(cwd);
  const safe = files.filter((f) => !f.split("/").some(hiddenFile));
  return { files: safe.slice(0, FILES_MAX), cut: cut || safe.length > FILES_MAX };
}

type Folder = { id: string; path: string | null };
type Listed = Awaited<ReturnType<typeof projectFiles>>;
const lists = new Map<string, { until: number; list: Promise<Listed> }>();

/** Короткий кэш имён для соседних запросов. Перед выдачей каждого совпадения проверяем путь заново. */
function listed(cwd: string) {
  const hit = lists.get(cwd);
  if (hit && hit.until > Date.now()) return hit.list;
  const list = projectFiles(cwd);
  lists.set(cwd, { until: Date.now() + 30000, list });
  return list;
}

export interface FileMatch { project: string; file: string }
export interface FilePage { matches: FileMatch[]; next: number | null; cut: boolean }

/** Два обхода одновременно. Панель получает ранние совпадения до конца поиска и отменяет устаревшие запросы. */
export async function findFiles(projects: readonly Folder[], query: string, offset: number, gone: () => boolean, limit = 50): Promise<FilePage> {
  const words = query.trim().toLowerCase().replaceAll("\\", "/").split(/\s+/);
  const matches: FileMatch[] = [];
  if (!words[0]) return { matches, next: null, cut: false };
  // Предел — текущие папки проектов. Обход 67 папок не вытесняет первые три перед следующей буквой.
  if (!offset) {
    const active = new Set(projects.map((p) => p.path));
    for (const [dir, entry] of lists) if (!active.has(dir) || entry.until <= Date.now()) lists.delete(dir);
  }
  const closed = closedPlaces();
  const enough = () => matches.length >= limit || gone();
  let i = offset, cut = false;
  const end = Math.min(projects.length, offset + 8);
  async function worker() {
    while (i < end && !enough()) {
      const { id, path: cwd } = projects[i++]!;
      if (!cwd || !(await allowedRoot(cwd, closed))) continue;
      if (enough()) return;
      const list = await listed(cwd);
      if (enough()) return;
      cut ||= list.cut;
      // Поиск по короткому слову может дать тысячи совпадений. Отбираем до двенадцати на каждом уровне.
      const tiers: string[][] = [[], [], []];
      let total = 0;
      for (const file of list.files) {
        const low = file.toLowerCase();
        if (!words.every((word) => low.includes(word))) continue;
        const name = low.slice(low.lastIndexOf("/") + 1);
        const tier = tiers[name.startsWith(words[0]!) ? 0 : name.includes(words[0]!) ? 1 : 2]!;
        total++;
        if (tier.length < 12) tier.push(file);
      }
      cut ||= total > 12;
      for (const file of tiers.flat().slice(0, 12)) {
        if (enough()) return;
        const abs = path.join(cwd, file);
        const real = await fsp.realpath(abs).catch(() => "");
        if (!real || path.relative(abs, real) || closed(keyOf(real)) || isSecretPath(real) || isTokenPath(real) || isVaultName(real)) continue;
        const st = await fsp.lstat(real).catch(() => null);
        if (st?.isFile() && st.nlink === 1 && !enough()) matches.push({ project: id, file });
      }
    }
  }
  await Promise.all([worker(), worker()]);
  if (matches.length >= limit) return { matches, next: null, cut: true };
  return { matches, next: i < projects.length ? i : null, cut };
}

export interface Command {
  name: string;
  about: string;
  /** Что встаёт в начало поля. */
  put: string;
  blocked?: string;
}

/** Имя, которое можно набрать после «/». */
const TYPED = /^[\w:.-]+$/;
const hidden = (fm: Record<string, string>) => fm["user-invocable"]?.toLowerCase() === "false";

/** Файлы команд Claude Code: <папка>/<имя>.md. */
function commandsIn(dir: string, prefix = ""): Command[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    // папки нет
  }
  return names.flatMap((f) => {
    const name = prefix + f.slice(0, -3);
    try {
      const md = fs.readFileSync(path.join(dir, f), "utf8");
      const fm = frontmatter(md);
      if (!TYPED.test(name) || hidden(fm)) return [];
      const first = md.replace(/^---\r?\n[\s\S]*?\r?\n---/, "").split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean);
      return [{ name, about: fm.description || first || "", put: `/${name} ` }];
    } catch {
      return [];
    }
  });
}

/**
 * Что запуск поймёт. native — Claude Code: «/имя» он исполняет сам, имя скилла — имя его папки. Программе без скиллов
 * Claude Code называются только те, что есть в списке её рамки, и вставляется просьба словами: «/имя» она не знает.
 * Встроенных команд и скиллов самой программы здесь нет: их знает только живой процесс (supportedCommands).
 */
export function commandsFor(cwd: string, native: boolean, off: readonly string[], home = paths.home): Command[] {
  const skills = catalog(cwd, off, home);
  const usage = skillUsage(home);
  const uses = (name: string) => usage(name).uses;
  if (!native) return skillIndex(skills, uses).listed.map((s) => ({ name: s.name, about: s.description, put: `Примени скилл ${s.name}: ` }));
  const closed = new Set(runSkills("native", skills).off);
  const typed = skills.flatMap((s): Command[] => {
    const own = s.copies.find(claudeSees);
    if (!own || s.state === "off" || closed.has(own.folder) || !TYPED.test(own.folder)) return [];
    try {
      if (hidden(frontmatter(fs.readFileSync(own.path, "utf8")))) return [];
    } catch {
      return [];
    }
    return [{ name: own.folder, about: own.description, put: `/${own.folder} ` }];
  });
  const files = [
    ...commandsIn(path.join(cwd, ".claude", "commands")),
    ...commandsIn(path.join(home, ".claude", "commands")),
    ...plugins(cwd, home).flatMap((p) => (p.enabled && p.dir ? commandsIn(path.join(p.dir, "commands"), `${p.name}:`) : [])),
  ];
  // Одно имя у скилла и команды — в списке скилл: Claude Code берёт его
  const all = new Map([...files.reverse(), ...typed].map((c) => [c.name, c]));
  return [...all.values()].sort((a, b) => uses(b.name) - uses(a.name) || a.name.localeCompare(b.name));
}
