// «Свои» папки запуска на диске: рабочие копии того же репозитория и проверка, что удаляемое — своё и без ссылок наружу.
// Политика (core/policy.ts) строит отсюда проверку для разбора команд (DeleteCtx в core/commands.ts): разбор называет,
// что удаляется, а здесь это сверяется с диском. Только читает; меняет диск один dropLinks.
// Причина строгости: удаление сквозь ссылку-junction уже дважды стирало живые папки владельца (SDK Jarvis 03.12,
// tools/ мастерской 07.12) — rm -rf идёт за junction и чистит то, на что она указывает.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { insideDir } from "./paths.ts";

/** Корень рабочей копии git: ближайшая папка с .git (папка у основной копии, файл у worktree), или null. */
export function gitRoot(dir: string): string | null {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** Где программы ищут настройки проекта: рабочая папка и её родители до корня репозитория; вне репозитория — только она. */
export function settingRoots(cwd: string): string[] {
  const top = gitRoot(cwd);
  const out = [path.resolve(cwd)];
  while (top && out.at(-1) !== top) out.push(path.dirname(out.at(-1)!));
  return out;
}

/** Общая папка репозитория (.git основной копии) по корню рабочей копии, или null. */
export function commonDir(root: string): string | null {
  const dotgit = path.join(root, ".git");
  try {
    if (fs.statSync(dotgit).isDirectory()) return fs.realpathSync(dotgit);
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotgit, "utf8"));
    if (!m) return null;
    const gd = path.resolve(root, m[1]!);
    const file = path.join(gd, "commondir");
    return fs.realpathSync(fs.existsSync(file) ? path.resolve(gd, fs.readFileSync(file, "utf8").trim()) : gd);
  } catch {
    return null;
  }
}

/**
 * Корни всех рабочих копий того же репозитория, что папка dir: основная и каждая из `git worktree add`. Берутся
 * из самой папки репозитория (.git/worktrees/<имя>/gitdir), без запуска git. Не репозиторий — пусто.
 */
export function repoRoots(dir: string): string[] {
  const root = gitRoot(dir);
  if (!root) return [];
  const out = new Set([path.resolve(root)]);
  const common = commonDir(root);
  if (!common) return [...out];
  if (path.basename(common).toLowerCase() === ".git") out.add(path.dirname(common));
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(common, "worktrees"));
  } catch {
    // worktree у репозитория нет
  }
  for (const name of names) {
    try {
      out.add(path.dirname(path.resolve(fs.readFileSync(path.join(common, "worktrees", name, "gitdir"), "utf8").trim())));
    } catch {
      // запись worktree битая: эту копию своей не считаем
    }
  }
  return [...out];
}

/** Сколько записей обходится внутри удаляемой папки. Больше — проверка не берётся, решает владелец. */
export const WALK_MAX = 20000;

const strictlyInside = (p: string, dir: string) => insideDir(p, dir) && path.resolve(p).toLowerCase() !== path.resolve(dir).toLowerCase();

/** Настоящий путь: ссылки в существующей части пути раскрыты, несуществующий хвост приставлен как есть. */
function realish(abs: string): string | null {
  let head = path.resolve(abs);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(head), ...tail);
    } catch {
      const up = path.dirname(head);
      if (up === head) return null;
      tail.unshift(path.basename(head));
      head = up;
    }
  }
}

/** Сколько записей обходит предохранитель ссылок: node_modules рабочей копии — десятки тысяч. Больше — удаление не идёт. */
export const DROP_MAX = 100_000;
/** Потолок обхода по времени: обход синхронный и держит ядро (16 тыс. записей node_modules Jarvis — около 0,1 с). */
export const SCAN_MS = 1500;
/** Сколько живёт обход цели: перехват, решение политики и снятие ссылок одного вызова идут по одному обходу. */
const SCAN_TTL = 10_000;

/** Обход цели: ссылки внутри (без захода в них), есть ли чужая .git, сколько записей, упёрся ли в предел, всё ли прочиталось. */
interface Scan {
  links: string[];
  git: boolean;
  seen: number;
  over: boolean;
  blind: boolean;
}
const scans = new Map<string, { at: number; scan: Scan }>();

/** Обход папки цели — один на решение (кэш SCAN_TTL); предел — DROP_MAX записей или SCAN_MS. */
function scanDir(abs: string): Scan {
  const key = abs.toLowerCase();
  const hit = scans.get(key);
  if (hit && Date.now() - hit.at < SCAN_TTL) return hit.scan;
  const scan: Scan = { links: [], git: false, seen: 0, over: false, blind: false };
  const t0 = Date.now();
  const stack = [abs];
  walk: while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      scan.blind = true;
      continue;
    }
    for (const e of entries) {
      if (++scan.seen > DROP_MAX || (scan.seen % 2000 === 0 && Date.now() - t0 > SCAN_MS)) {
        scan.over = true;
        break walk;
      }
      const p = path.join(dir, e.name);
      if (e.name.toLowerCase() === ".git") scan.git = true;
      if (e.isSymbolicLink()) scan.links.push(p);
      else if (e.isDirectory()) stack.push(p);
    }
  }
  if (scans.size > 64) scans.clear();
  scans.set(key, { at: Date.now(), scan });
  return scan;
}

/** Ближайшая к корню папка-ссылка на пути к цели (не сама цель): удаление внутри неё идёт сквозь ссылку в живую папку. */
export function linkAbove(abs: string): string | null {
  const ups: string[] = [];
  for (let d = path.dirname(abs); ; d = path.dirname(d)) {
    ups.unshift(d);
    if (path.dirname(d) === d) break;
  }
  for (const d of ups) {
    try {
      if (fs.lstatSync(d).isSymbolicLink()) return d;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Внутри нет ни одной папки .git: удаление не снесёт чужую рабочую копию. Ссылки внутри (symlink, junction — Node видит
 * её как symlink) удалению своего не мешают: перед удалением их снимает предохранитель (dropLinks), обход в них не
 * заходит. Цели нет — удалять нечего. Больше WALK_MAX записей или папка не прочиталась — нет.
 */
export function gitFree(abs: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return true;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return true;
  const s = scanDir(path.resolve(abs));
  return !s.git && !s.blind && !s.over && s.seen <= WALK_MAX;
}

/**
 * Ссылки на папки и файлы внутри цели и сама цель, если она ссылка, — без захода в них. over — обход упёрся в предел,
 * список неполный. via — папка-ссылка выше цели на её пути (`<копия>/node_modules/*`, где node_modules — junction):
 * снять её нельзя, удаление шло бы сквозь неё. Цели нет — пусто.
 */
export function findLinks(target: string): { links: string[]; over: boolean; via: string | null } {
  const abs = path.resolve(target);
  const via = linkAbove(abs);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return { links: [], over: false, via };
  }
  if (st.isSymbolicLink()) return { links: [abs], over: false, via };
  if (!st.isDirectory()) return { links: [], over: false, via };
  const s = scanDir(abs);
  return { links: s.links, over: s.over, via };
}

/**
 * Предохранитель удаления (решение владельца 12.12, на любом уровне допуска): перед рекурсивным удалением снять ссылки —
 * саму цель, если она ссылка (junction на живой профиль Chrome, на node_modules основной копии), и ссылки внутри неё.
 * Ссылка на папку снимается rmdir: Windows убирает точку повторной обработки, а папку, на которую она указывает, не
 * трогает; ссылка на файл — unlink. Цель ссылки остаётся целой. over или via — ничего не снято: удаление не должно идти
 * (политика отказывает раньше, deletionFuse в core/policy.ts). failed — ссылки, которые снять не удалось.
 */
export function dropLinks(target: string): { dropped: string[]; failed: string[]; over: boolean } {
  const { links, over, via } = findLinks(target);
  if (over || via) return { dropped: [], failed: [], over };
  // диск меняется: следующий вызов обходит заново
  scans.clear();
  const dropped: string[] = [];
  const failed: string[] = [];
  for (const l of links) {
    try {
      fs.rmdirSync(l);
      dropped.push(l);
    } catch {
      try {
        fs.unlinkSync(l);
        dropped.push(l);
      } catch {
        failed.push(l);
      }
    }
  }
  return { dropped, failed, over: false };
}

const isLink = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/**
 * Ссылки, сквозь которые `git rm` дошёл бы до живой папки: junction на месте папки, в которой у git есть файлы. Остальное
 * содержимое цели он не трогает, поэтому игнорируемая ссылка (node_modules) здесь не нужна, и папка не обходится — смотрятся
 * только папки из индекса. Подмодуль git удаляет целиком, как rm: в нём берутся все ссылки. null — git не ответил или
 * подмодуль больше предела обхода.
 */
export function trackedLinks(target: string): string[] | null {
  const abs = path.resolve(target);
  // корень цели и корень папки над ней: у подмодуля и у самого корня репозитория они разные
  const roots = new Set([isLink(abs) ? null : gitRoot(abs), gitRoot(path.dirname(abs))].filter((r) => r !== null));
  const links = new Set<string>();
  const known = new Map<string, boolean>();
  for (const root of roots) {
    // fsmonitor выключен: перечисление файлов не должно запускать ничего, кроме самого git
    const r = spawnSync("git", ["-C", root, "-c", "core.fsmonitor=false", "ls-files", "-z", "--stage"], { windowsHide: true, timeout: 10e3, maxBuffer: 256 * 1024 * 1024, encoding: "utf8" });
    if (r.status !== 0) return null;
    for (const entry of r.stdout.split("\0")) {
      const name = entry.slice(entry.indexOf("\t") + 1);
      if (!name || !insideDir(path.join(root, name), abs)) continue;
      const steps = name.split("/");
      const module = entry.startsWith("160000 ");
      let dir = root;
      for (const step of module ? steps : steps.slice(0, -1)) {
        dir = path.join(dir, step);
        if (!known.has(dir)) known.set(dir, isLink(dir));
        if (known.get(dir)) break;
      }
      if (known.get(dir)) {
        if (insideDir(dir, abs)) links.add(dir);
      } else if (module) {
        const inside = findLinks(dir);
        if (inside.over) return null;
        for (const l of inside.links) links.add(l);
      }
    }
  }
  return [...links];
}

/** Кэши инструментов в проекте: пересоздаются сами, данных в них нет. Удаление такой папки — своё, где бы она ни лежала. */
export const CACHE_DIRS = new Set(["__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache"]);

/**
 * Удаление цели — своё: она строго внутри одной из папок areas (не сама папка и не её родитель), не корень рабочей
 * копии из roots, без сегмента .git, настоящий путь (ссылки в середине пути раскрыты) всё ещё внутри той же папки,
 * и внутри цели нет чужих .git (gitFree). Ссылки внутри снимет предохранитель (dropLinks) перед удалением.
 */
export function ownedTarget(abs: string, areas: readonly string[], roots: readonly string[]): boolean {
  const p = path.resolve(abs);
  const area = areas.find((a) => strictlyInside(p, a));
  if (!area || roots.some((r) => path.resolve(r).toLowerCase() === p.toLowerCase())) return false;
  if (p.split(path.sep).some((seg) => seg.toLowerCase() === ".git")) return false;
  const real = realish(p);
  const realArea = realish(area);
  if (!real || !realArea || !strictlyInside(real, realArea)) return false;
  return gitFree(p);
}

/**
 * Свои папки запуска для удаления: временная папка и рабочие копии того же репозитория, что папка запуска (сама папка,
 * если это не репозиторий). anyRepo — настройка владельца «удаление в папках проектов»: тогда своя ещё и любая рабочая
 * копия git, внутри которой лежит цель.
 */
export function deletionCheck(cwd: string, anyRepo: boolean): (abs: string) => boolean {
  // рабочие копии читаются с диска только при первой цели: у большинства команд удаления нет
  let roots: string[] | null = null;
  let areas: string[] = [];
  return (abs) => {
    if (!roots) {
      roots = repoRoots(cwd);
      areas = [os.tmpdir(), ...(roots.length ? roots : [path.resolve(cwd)])];
    }
    if (ownedTarget(abs, areas, roots)) return true;
    // Кэш инструмента (__pycache__, .pytest_cache): своё в любой папке, только не сама ссылка
    const p = path.resolve(abs);
    if (CACHE_DIRS.has(path.basename(p).toLowerCase()) && !p.split(path.sep).some((s) => s.toLowerCase() === ".git")) {
      try {
        if (!fs.lstatSync(p).isSymbolicLink()) return true;
      } catch {
        return true;
      }
    }
    if (!anyRepo) return false;
    const root = gitRoot(path.dirname(path.resolve(abs)));
    return !!root && ownedTarget(abs, [root], [root, ...roots]);
  };
}
