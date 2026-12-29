// Команды, которые Jarvis предлагает по файлам проекта: «Запустить», «Проверить», «Собрать». Только чтение: предложенное не
// исполняется, пока владелец не нажмёт. Виды файлов — те, что лежат в его проектах (обход 2026-12-26: package.json с npm,
// pnpm и bun, в корне и в подпапке; uv и pytest; боты на requirements.txt; Cargo; .sln; готовые .cmd и .bat).
import fs from "node:fs";
import path from "node:path";
import { textOf } from "./decode.ts";

export type ActionKind = "run" | "check" | "build";
export interface Suggestion {
  id: string;
  kind: ActionKind;
  title: string;
  command: string;
  /** Папка внутри проекта через «/»; пусто — корень. */
  dir: string;
}
/** Во что команда разворачивается: сценарий package.json вместе с pre и post, содержимое .cmd. */
export interface Expansion {
  name: string;
  text: string;
}

const TITLE: Record<ActionKind, string> = { run: "Запустить", check: "Проверить", build: "Собрать" };
/** Где лежит package.json, если его нет в корне: сначала сама программа, потом сайт и части. */
const PLACES = ["app", "web", "site", "frontend", "client", "ui", "server", "studio", "src"];
const SKIP_DIR = /^(\.|_|node_modules$|dist$|build$|out$|release$|target$|vendor$|venv$)/i;
const PLACES_MAX = 3;
const DEV_PARTS_MAX = 4;
const EXPAND_MAX = 12;
const FILE_SHOWN = 6000;

const RUN = ["dev", "start", "serve", "server"];
const CHECK = ["check", "verify", "test", "typecheck", "lint"];

const has = (dir: string, name: string) => fs.existsSync(path.join(dir, name));
function text(file: string): string | null {
  try {
    // Старые .cmd лежат в CP866: владелец должен прочитать их, а не кашу
    return textOf(fs.readFileSync(file)).replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
}
function names(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

interface Pkg {
  scripts: Record<string, string>;
  packageManager: string;
  deps: boolean;
}
/** package.json папки; null — его нет или он не разобрался. */
function readPkg(dir: string): Pkg | null {
  try {
    const j = JSON.parse(text(path.join(dir, "package.json")) ?? "") as Record<string, unknown>;
    const scripts = j.scripts && typeof j.scripts === "object" ? Object.fromEntries(Object.entries(j.scripts).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
    const size = (v: unknown) => (v && typeof v === "object" ? Object.keys(v).length : 0);
    return { scripts, packageManager: typeof j.packageManager === "string" ? j.packageManager : "", deps: size(j.dependencies) + size(j.devDependencies) > 0 };
  } catch {
    return null;
  }
}

/** Чем проект ставит пакеты: поле packageManager, иначе замок рядом или выше, до корня проекта. */
function manager(dir: string, root: string, pkg: Pkg): string {
  const named = /^(npm|pnpm|yarn|bun)@/.exec(pkg.packageManager)?.[1];
  if (named) return named;
  for (let d = dir; ; d = path.dirname(d)) {
    if (has(d, "pnpm-lock.yaml")) return "pnpm";
    if (has(d, "bun.lock") || has(d, "bun.lockb")) return "bun";
    if (has(d, "yarn.lock")) return "yarn";
    if (has(d, "package-lock.json") || d === root || d === path.dirname(d)) return "npm";
  }
}

const unready = (body: string) => /no test specified/i.test(body);
const watches = (body: string) => /--watch\b|\bwatch\b/.test(body);

function fromPkg(root: string, dir: string, pkg: Pkg): { main: Suggestion[]; more: Suggestion[] } {
  const pm = manager(path.join(root, dir), root, pkg);
  const make = (kind: ActionKind, script: string, title = TITLE[kind], id: string = kind): Suggestion => ({ id: dir ? `${id}@${dir}` : id, kind, title, command: `${pm} run ${script}`, dir });
  const usable = (s: string) => !!pkg.scripts[s] && !unready(pkg.scripts[s]!);
  const main: Suggestion[] = [];
  const run = RUN.find(usable);
  if (run) main.push(make("run", run));
  // Общего запуска нет, есть по частям (dev:api, dev:shop): каждая — своей кнопкой
  else for (const s of Object.keys(pkg.scripts).filter((n) => /^dev:/.test(n) && usable(n)).slice(0, DEV_PARTS_MAX)) main.push(make("run", s, `${TITLE.run}: ${s.slice(4)}`, `run:${s}`));
  const check = CHECK.find((s) => usable(s) && !watches(pkg.scripts[s]!)) ?? Object.keys(pkg.scripts).find((s) => /^check:/.test(s) && usable(s));
  if (check) main.push(make("check", check));
  if (usable("build")) main.push(make("build", "build"));
  const taken = new Set(main.map((m) => m.command));
  const more = Object.keys(pkg.scripts).filter((s) => usable(s) && !/^(pre|post)/.test(s)).map((s) => make("run", s, s, `script:${s}`)).filter((s) => !taken.has(s.command));
  if (pkg.deps) more.push({ id: `install@${dir}`, kind: "run", title: "Установить зависимости", command: `${pm} install`, dir });
  return { main, more };
}

function python(root: string, entries: fs.Dirent[]): Suggestion[] {
  const out: Suggestion[] = [];
  const file = (n: string) => entries.some((e) => e.isFile() && e.name === n);
  const project = file("pyproject.toml") ? (text(path.join(root, "pyproject.toml")) ?? "") : null;
  const own = [".venv", "venv"].map((v) => path.join(v, "Scripts", "python.exe")).find((p) => has(root, p));
  const py = project !== null && file("uv.lock") ? "uv run python" : own ? `"${own}"` : "python";
  const entry = file("manage.py") ? "manage.py runserver" : file("requirements.txt") || project !== null ? ["main.py", "bot.py", "app.py"].find(file) : undefined;
  if (entry) out.push({ id: "run", kind: "run", title: TITLE.run, command: `${py} ${entry}`, dir: "" });
  const tests = file("pytest.ini") || /\[tool\.pytest/.test(project ?? "") || ((project !== null || file("requirements.txt")) && entries.some((e) => e.isDirectory() && e.name === "tests"));
  if (tests) out.push({ id: "check", kind: "check", title: TITLE.check, command: py.startsWith("uv") ? "uv run pytest" : `${py} -m pytest`, dir: "" });
  return out;
}

/** Готовый файл запуска в корне: start.cmd, Play.cmd, lab.cmd или названный как сама папка. */
function script(root: string, entries: fs.Dirent[]): Suggestion[] {
  if (process.platform !== "win32") return [];
  const flat = (s: string) => s.toLowerCase().replace(/[^a-zа-яё0-9]/g, "");
  const own = flat(path.basename(root));
  const files = entries.filter((e) => e.isFile() && /\.(cmd|bat)$/i.test(e.name) && !/[%^&|<>"!]/.test(e.name)).map((e) => e.name);
  const rank = (n: string) => {
    const base = flat(n.replace(/\.\w+$/, ""));
    return base === own ? 0 : /^(start|run|play|запуск|старт)/.test(base) ? 1 : base === "lab" ? 2 : 9;
  };
  const best = files.filter((n) => rank(n) < 9).sort((a, b) => rank(a) - rank(b) || a.length - b.length)[0];
  return best ? [{ id: "run", kind: "run", title: TITLE.run, command: `"${best}"`, dir: "" }] : [];
}

/** Предложения по файлам папки: main — кнопками, more — подсказками в форме «Добавить». */
export function suggest(root: string): { main: Suggestion[]; more: Suggestion[] } {
  const entries = names(root);
  const main: Suggestion[] = [];
  const more: Suggestion[] = [];
  // Первый, кто назвал вид, прав: package.json раньше остального
  const add = (list: readonly Suggestion[]) => {
    const kinds = new Set(main.map((m) => m.kind));
    main.push(...list.filter((s) => !kinds.has(s.kind)));
  };
  const top = readPkg(root);
  if (top) {
    const got = fromPkg(root, "", top);
    add(got.main);
    more.push(...got.more);
  }
  add(python(root, entries));
  const file = (n: string) => entries.some((e) => e.isFile() && e.name === n);
  if (file("Cargo.toml")) {
    const cargo = (kind: ActionKind, what: string): Suggestion => ({ id: kind, kind, title: TITLE[kind], command: `cargo ${what}`, dir: "" });
    add([...(has(root, path.join("src", "main.rs")) ? [cargo("run", "run")] : []), cargo("check", "test"), cargo("build", "build")]);
  }
  if (entries.some((e) => e.isFile() && /\.sln$/i.test(e.name))) add([{ id: "build", kind: "build", title: TITLE.build, command: "dotnet build", dir: "" }]);
  if (!main.length) {
    const dirs = entries.filter((e) => e.isDirectory() && !SKIP_DIR.test(e.name)).map((e) => e.name);
    const place = (n: string) => (PLACES.includes(n.toLowerCase()) ? PLACES.indexOf(n.toLowerCase()) : PLACES.length);
    const parts = dirs
      .sort((a, b) => place(a) - place(b) || a.localeCompare(b))
      .flatMap((d) => {
        const pkg = has(path.join(root, d), "package.json") ? readPkg(path.join(root, d)) : null;
        const got = pkg && fromPkg(root, d, pkg);
        return got?.main.length ? [{ d, got }] : [];
      })
      .slice(0, PLACES_MAX);
    for (const { d, got } of parts) {
      main.push(...got.main.map((s) => (parts.length > 1 ? { ...s, title: `${s.title}: ${d}` } : s)));
      more.push(...got.more);
    }
  }
  if (!main.some((m) => m.kind === "run")) main.unshift(...script(root, entries));
  return { main, more };
}

/** Вызов сценария менеджером пакетов внутри строки: «npm run x», «pnpm x», «npm test». */
const CALL = /\b(npm|pnpm|yarn|bun)\s+(?:run\s+|run-script\s+)?([\w:.-]+)/g;

/**
 * Что исполнится на деле: «npm run dev» сам по себе ничего не говорит владельцу. Сценарии раскрываются по цепочке, файл
 * .cmd показывается содержимым. whole — всё без обрезки: по нему считается отпечаток виденного.
 */
export function expand(command: string, dir: string): { shown: Expansion[]; whole: string } {
  const all: Expansion[] = [];
  const pkg = readPkg(dir);
  const seen = new Set<string>();
  const walk = (line: string) => {
    for (const [, , name = ""] of line.matchAll(CALL)) {
      if (!pkg || seen.has(name) || !Object.hasOwn(pkg.scripts, name)) continue;
      seen.add(name);
      for (const n of [`pre${name}`, name, `post${name}`]) {
        const body = pkg.scripts[n];
        if (body === undefined) continue;
        all.push({ name: n, text: body });
        walk(body);
      }
    }
  };
  walk(command);
  const file = /^\s*(?:call\s+)?(?:"([^"]+\.(?:cmd|bat))"|(\S+\.(?:cmd|bat)))/i.exec(command);
  const named = file?.[1] ?? file?.[2];
  if (named) {
    const body = text(path.resolve(dir, named));
    if (body !== null) all.push({ name: path.basename(named), text: body });
  }
  const shown = all.slice(0, EXPAND_MAX).map((e) => (e.text.length > FILE_SHOWN ? { name: e.name, text: `${e.text.slice(0, FILE_SHOWN)}\n… показано начало, всего знаков: ${e.text.length}` } : e));
  if (all.length > EXPAND_MAX) shown.push({ name: "…", text: `ещё сценариев: ${all.length - EXPAND_MAX}` });
  return { shown, whole: JSON.stringify(all) };
}

/** Чего команде не хватает: первый запуск свежей копии без зависимостей падает с невнятной ошибкой. */
export function missing(command: string, dir: string, root: string): string | null {
  const pkg = readPkg(dir);
  if (!pkg?.deps || !/\b(npm|pnpm|yarn|bun)\b/.test(command) || /\b(install|ci|add)\b/.test(command)) return null;
  for (let d = dir; ; d = path.dirname(d)) {
    if (has(d, "node_modules")) return null;
    if (d === root || d === path.dirname(d)) return `Зависимости не установлены: сначала ${manager(dir, root, pkg)} install.`;
  }
}
