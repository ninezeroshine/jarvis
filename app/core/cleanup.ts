// Список Temp берём только из квитанций ядра. Список копий ограничен прямыми
// детьми ~/.worktrees с обратной регистрацией в известном проекте.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { cliEnv } from "./env.ts";
import { insideDir, paths } from "./paths.ts";
import { worktreeMain } from "./projects.ts";
import { identity, receipts, sweeping, tempRoot } from "./run-temp.ts";
import { inspector } from "./cleanup-win.ts";

const exec = promisify(execFile);
const day = 86400_000;
const reasons: Record<string, string> = {
  recent: "ещё рано", busy: "занято", run: "есть запуск или продолжение", dirty: "правки или свои файлы",
  merge: "не влито", fresh: "работа не начата", foreign: "вне учёта", limit: "слишком много файлов", unknown: "не удалось проверить",
};
export const roots = { temp: tempRoot, ledger: receipts, copies: path.join(paths.home, ".worktrees") };

interface Guard {
  enabled(): boolean;
  known(repo: string): boolean;
  finished(id: string, createdAt: number, before: number): boolean;
  busy(dir: string, repo?: string): boolean;
}
const names = (dir: string): Promise<string[]> => fs.readdir(dir).catch((e: NodeJS.ErrnoException) => {
  if (e.code === "ENOENT") return [];
  throw e;
});
const same = (a: string, b: string) => !path.relative(a, b);

async function git(cwd: string, ...args: string[]) {
  return (await exec("git", ["-C", cwd, "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
    env: { ...cliEnv(), GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
    windowsHide: true, timeout: 15000, maxBuffer: 64 << 20,
  })).stdout.trimEnd();
}

async function registration(dir: string, repo: string, knownAdmin?: string) {
  const common = path.join(repo, ".git");
  const dot = path.join(dir, ".git");
  const admin = knownAdmin ?? path.resolve(dir, (await fs.readFile(dot, "utf8")).trim().slice(8));
  if (!same(path.dirname(admin), path.join(common, "worktrees"))) return;
  identity(common);
  identity(admin);
  const read = async (name: string) => {
    const p = path.join(admin, name);
    if (!(await fs.lstat(p)).isFile()) throw Error();
    return (await fs.readFile(p, "utf8")).trim();
  };
  if (!same(path.resolve(admin, await read("commondir")), common) || !same(await read("gitdir"), dot)) return;
  const ref = await read("HEAD");
  const branch = /^ref: (refs\/heads\/\S+)$/.exec(ref)?.[1] ?? "";
  if (branch === "refs/heads/main" || (!branch && !/^[a-f0-9]{40,64}$/.test(ref))) return;
  if ((await fs.readdir(admin)).some(n => !["HEAD", "index", "logs", "refs", "commondir", "gitdir", "ORIG_HEAD", "FETCH_HEAD", "COMMIT_EDITMSG"].includes(n))) return;
  if (!(await fs.lstat(path.join(admin, "index"))).isFile()) return;
  return { admin, branch };
}

const raw = (text: string) => text.split("\n").filter(s => s.startsWith(":")).map(s => {
  const [meta, file] = s.split("\t", 2);
  return meta!.split(" ")[3] + "\t" + file;
});
/**
 * Вершина ветки в main — обычным слиянием или одним коммитом (squash, cherry-pick). Во втором случае вершины в истории нет,
 * поэтому сверяется содержимое: итоговая версия каждого файла ветки уже была в main после развилки. Хоть одной нет — не влито.
 */
async function contained(repo: string, head: string, main: string): Promise<boolean> {
  if (await git(repo, "merge-base", "--is-ancestor", head, main).then(() => true, () => false)) return true;
  const base = await git(repo, "merge-base", head, main);
  const flags = ["--raw", "--no-abbrev", "--no-renames"];
  const own = raw(await git(repo, "diff-tree", "-r", ...flags, base, head));
  const had = new Set(raw(await git(repo, "log", "--format=", "-m", "--first-parent", ...flags, base + ".." + main)));
  return own.length > 0 && own.every(x => had.has(x));
}

// Игнорируемые папки, которые ставятся и собираются заново. Остальное игнорируемое (.env, out, qa) держит копию.
async function restorable(dir: string, tracked: string[]): Promise<string[]> {
  const list = (await git(dir, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z")).split("\0");
  const files = new Set(tracked);
  // Описание для установки — в самой папке или выше, до корня копии, и в Git
  const beside = (at: string, wanted: string[]): boolean => {
    for (let p = path.posix.dirname(at); ; p = path.posix.dirname(p)) {
      if (wanted.some(n => files.has(p === "." ? n : p + "/" + n))) return true;
      if (p === ".") return false;
    }
  };
  return list.map(s => s.replace(/\/$/, "")).filter(at => {
    const name = path.posix.basename(at);
    if (/^(__pycache__|\.pytest_cache|\.ruff_cache|\.mypy_cache)$/.test(name)) return true;
    if (name === "node_modules") return beside(at, ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"]);
    if (/^\.?venv$/.test(name)) return beside(at, ["uv.lock", "pyproject.toml", "requirements.txt"]);
    return /^(dist(-\w+)?|\.next|\.turbo)$/.test(name) && beside(at, ["package.json"]);
  });
}

async function copyPlan(dir: string, repo: string, before: number) {
  const reg = await registration(dir, repo);
  if (!reg) return "foreign";
  const { admin, branch } = reg;
  const cmd = (...args: string[]) => git(repo, "--git-dir=" + admin, "--work-tree=" + dir, ...args);
  const head = await cmd("rev-parse", "--verify", "HEAD");
  const index = path.join(admin, "index");
  const indexTime = (await fs.stat(index, { bigint: true })).ctimeNs;
  const main = "refs/heads/main";
  const merged = async () => {
    if (branch && await git(repo, "rev-parse", "--verify", branch) !== head) return false;
    return contained(repo, head, main);
  };
  if (!await merged().catch(() => false)) return "merge";
  // Без своих коммитов ветка тоже «в main», но это начатая работа, а не законченная. У копии без ветки наоборот:
  // её коммиты не держит ничто, кроме журнала самой копии.
  const commits = branch ? /^commit/m.test(await git(repo, "reflog", "show", "--format=%gs", branch))
    : /\tcommit/.test(await fs.readFile(path.join(admin, "logs", "HEAD"), "utf8"));
  if (commits !== !!branch) return branch ? "fresh" : "merge";
  // Даже старая копия может быть влита только сегодня.
  const log = await git(repo, "reflog", "show", "--date=unix", "--format=%H %gD", main);
  const old = log.split("\n").find(s => Number(/@\{(\d+)\}/.exec(s)?.[1]) * 1000 < before);
  if (!old || !await contained(repo, head, old.split(" ")[0]!).catch(() => false)) return "recent";
  // Список файлов из индекса. Физический обход сверяет с ним каждый файл, в том числе игнорируемый.
  const tracked = [".git"];
  for (const entry of (await cmd("ls-files", "-v", "--stage", "-z")).split("\0").filter(Boolean)) {
    const name = /^H 100(?:644|755) [a-f0-9]+ 0\t(.+)$/.exec(entry)?.[1];
    if (!name || name.includes("\uFFFD")) return "dirty"; // подмодуль, skip-worktree, assume-unchanged…
    tracked.push(name);
  }
  // diff-files читает только пути из индекса. До его запуска исключаем ссылки
  // в этих путях. Игнорируемые деревья в индекс входить не должны.
  const dirs = new Set<string>();
  for (const name of tracked) {
    let parent = dir;
    for (const part of name.split("/").slice(0, -1)) {
      parent = path.join(parent, part);
      if (!dirs.has(parent)) {
        identity(parent);
        dirs.add(parent);
      }
    }
    if (!(await fs.lstat(path.join(dir, name))).isFile()) return "dirty";
  }
  const clean = await git(dir, "diff-files", "--quiet", "--no-ext-diff", "--no-textconv", "--").then(() => true, () => false);
  if (!clean) return "dirty";
  const allowed = await restorable(dir, tracked);
  const verify = async () => {
    if ((await registration(dir, repo, admin))?.branch !== branch || !await merged()) return false;
    await cmd("diff-index", "--cached", "--quiet", head, "--");
    return (await fs.stat(index, { bigint: true })).ctimeNs === indexTime;
  };
  return { tracked, allowed, verify };
}

export async function sweep(guard: Guard, dry = true, places = roots, now = Date.now()) {
  const rows: { name: string; state: string; bytes: number }[] = [];
  let saved = 0, savedBytes = 0;
  const { temp, ledger, copies } = places;
  let worker: ReturnType<typeof inspector> | undefined;
  async function visit(name: string, copy: boolean) {
    const root = copy ? copies : temp;
    const dir = path.join(root, name);
    const before = now - (copy ? 2 : 1) * day;
    const receipt = path.join(ledger, name);
    identity(root);
    const info = await fs.lstat(dir);
    if (!info.isDirectory()) return "foreign";
    const key = identity(dir);
    if (Math.max(info.mtimeMs, info.birthtimeMs) >= before) return "recent";
    let safe: () => boolean;
    let tracked: string[] = [];
    let allowed: string[] = [];
    let verify = async () => true;
    let derived = 0;
    let settle: ((left: { files: number; bytes: number }) => Promise<void>) | undefined;
    if (copy) {
      const repo = worktreeMain(dir);
      if (!repo || !guard.known(repo) || insideDir(repo, copies)) return "foreign";
      identity(repo);
      safe = () => guard.known(repo) && !guard.busy(dir, repo);
      if (!safe()) return "run";
      const plan = await copyPlan(dir, repo, before);
      if (typeof plan === "string") return plan;
      ({ tracked, allowed, verify } = plan);
    } else {
      identity(ledger);
      if (!(await fs.lstat(receipt)).isFile()) return "foreign";
      const r = JSON.parse(await fs.readFile(receipt, "utf8"));
      if (r.key !== key) return "foreign";
      // Разобрана до конца, остались одни черновики: повторно не обходим, пока запуск не продолжат (makeTemp снимет отметку)
      if (r.left) {
        saved += r.left.files;
        savedBytes += r.left.bytes;
        return 0;
      }
      // Через две недели, а не через одну: к этому дню недельный срок прошёл и у файлов, дописанных после конца запуска
      settle = async left => {
        if (guard.finished(r.id, r.createdAt, now - 14 * day)) await fs.writeFile(receipt, JSON.stringify({ ...r, left }));
      };
      safe = () => guard.finished(r.id, r.createdAt, before) && !guard.busy(dir);
      if (!safe()) return "run";
      if (guard.finished(r.id, r.createdAt, now - 7 * day)) derived = now - 7 * day;
    }
    let decision = "unknown";
    worker ??= inspector();
    const result = await worker.check({ dir, before, derived, tracked, allowed, dry }, async () => {
      if (!await verify().catch(() => false)) decision = "dirty";
      else if (identity(dir) === key) {
        // С этого места продолженный запуск этой папки не возьмёт (makeTemp), а начавший раньше виден в safe()
        if (!copy) sweeping.add(name);
        decision = guard.enabled() && safe() ? "ready" : "run";
      }
      return !dry && decision === "ready";
    }).finally(async () => {
      if (!copy && !(await names(temp)).includes(name)) await fs.rm(receipt, { force: true });
    }).catch(() => ({ state: "unknown", bytes: 0, saved: 0, savedBytes: 0 }));
    // Отметка ставится, пока имя ещё занято уборкой: иначе она затёрла бы свидетельство продолженного запуска
    if (result.state === "done" && result.saved) await settle?.({ files: result.saved, bytes: result.savedBytes }).catch(() => {});
    sweeping.delete(name);
    if (result.state === "done" || (result.state === "kept" && decision === "ready")) {
      saved += result.saved;
      savedBytes += result.savedBytes;
      return result.bytes;
    }
    return result.state === "kept" ? decision : result.state;
  }
  async function scan(copy: boolean) {
    const parent = copy ? copies : ledger;
    try { identity(parent); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    const list = await names(parent);
    for (const name of list) {
      if (!guard.enabled()) break;
      if (!copy && !/^jv-[\w-]+$/.test(name)) continue;
      const result = await visit(name, copy).catch(() => "unknown");
      rows.push({ name, state: typeof result === "number" ? "ok" : result, bytes: typeof result === "number" ? result : 0 });
    }
  }
  try {
    await scan(false);
    await scan(true);
  } finally {
    await worker?.close();
  }
  const count = (state: string) => rows.filter(r => r.state === state).length;
  const size = (n: number) => n >= 2 ** 30 ? (n / 2 ** 30).toFixed(1) + " ГБ"
    : n > 0 && n < 1048576 ? "меньше 1 МБ" : Math.round(n / 1048576) + " МБ";
  const kept = Object.entries(reasons).filter(([k]) => count(k)).map(([k, v]) => v + " — " + count(k));
  const summary = new Date(now).toLocaleDateString("ru") + " · освобождено ≈ " +
    size(rows.reduce((a, r) => a + r.bytes, 0)) +
    (saved ? `. Черновики и другие файлы в Temp\\jv-* — ${saved} шт., ${size(savedBytes)}` : "") +
    (kept.length ? ". Пропущено " + (rows.length - count("ok")) + " (" + kept.join(", ") + ")" : "");
  return { rows, summary, saved, savedBytes };
}
