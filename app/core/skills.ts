// Каталог скиллов: один список поверх папок, где они уже лежат, — проекта, личных и включённых плагинов Claude Code.
// Из него запуск любой программы получает одинаковый набор, а «Арсенал» — карточки. Ядро в эти папки только смотрит:
// ничего не пишет, не копирует и не удаляет; выключатель владельца живёт в настройках Jarvis, а не в чужих файлах.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { settingRoots } from "./owned.ts";
import { AGENTS_NAMES, insideDir, normPath, paths } from "./paths.ts";
import { secretName } from "./secrets.ts";

type Json = Record<string, any>;

export type SkillScope = "project" | "user" | "agents" | "plugin" | "account";

/** Одна копия скилла на диске. */
export interface SkillCopy {
  /** Имя, которым скилл зовёт Claude Code: у плагина и аккаунта — с приставкой («codex:rescue»). */
  name: string;
  /** Имя папки: по нему скилл узнают выключатели Claude Code и Antigravity, когда в SKILL.md имя другое. */
  folder: string;
  description: string;
  /** Полный путь к SKILL.md. */
  path: string;
  /** Тот же файл без ссылок: две ссылки на одну папку — одна копия, а не дубль. */
  real: string;
  hash: string;
  scope: SkillScope;
  /** Проект или плагин. */
  owner: string | null;
  /** Модель берёт скилл сама. false — disable-model-invocation: его зовёт только человек. */
  auto: boolean;
}

export interface Skill extends Omit<SkillCopy, "real"> {
  /** Остальные места того же имени (папки, домашняя — через «~»). */
  also: string[];
  /** on — раздаётся; off — выключен; conflict — раздаётся, но под этим именем лежит разное содержание. */
  state: "on" | "off" | "conflict";
  /** Копии с тем же именем различаются — и у выключенного тоже. */
  differs: boolean;
  /** Кто выключил: владелец в Jarvis или настройки самого Claude Code (skillOverrides). */
  offBy?: "jarvis" | "claude";
  /** Claude Code видит этот скилл сам: он лежит в его папке, в плагине или в аккаунте. */
  native: boolean;
  /** Владелец выключил это имя. Состояние может остаться on: копия проекта раздаётся всегда. */
  ownerOff: boolean;
  /** Все копии имени, главная — первой. */
  copies: readonly SkillCopy[];
}

/** Копию видит сам Claude Code: общие папки агентов (<папка>/skills/<скилл>/SKILL.md) — домашние и проекта — он не читает. */
export const claudeSees = (c: SkillCopy) => !AGENTS_NAMES.includes(path.basename(path.resolve(c.path, "../../..")));

/** У имени есть личная копия, которую Claude Code возьмёт вместо копии проекта: при совпадении имён личная у него сильнее. */
export const claudeTakesPersonal = (s: Skill) => s.copies.some((c) => c.scope !== "project" && claudeSees(c));

export function readJson(file: string): Json | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}

/** Фронтматтер markdown: однострочные значения, кавычки и блоки «>» / «|». */
export function frontmatter(md: string): Record<string, string> {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out: Record<string, string> = {};
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i]!.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2]!.trim();
    if (v === ">" || v === "|" || v === ">-" || v === "|-") {
      const block: string[] = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1]!)) block.push(lines[++i]!.trim());
      v = block.join(v.startsWith(">") ? " " : "\n");
    } else if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1).replace(/\\"/g, '"');
    }
    out[kv[1]!] = v;
  }
  return out;
}

const names = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
};

/** Скиллы одной папки: <папка>/<скилл>/SKILL.md. Папка без SKILL.md и посторонний файл пропускаются. */
function copiesIn(dir: string, scope: SkillScope, owner: string | null, prefix = ""): SkillCopy[] {
  const out: SkillCopy[] = [];
  for (const folder of names(dir)) {
    const file = path.join(dir, folder, "SKILL.md");
    try {
      const md = fs.readFileSync(file, "utf8");
      const fm = frontmatter(md);
      out.push({
        name: `${prefix}${fm.name || folder}`, folder: `${prefix}${folder}`, description: (fm.description ?? "").replace(/\s+/g, " ").trim(),
        path: file, real: fs.realpathSync(file),
        // Перевод строки не делает копию другой: git на Windows меняет его при выгрузке
        hash: createHash("sha256").update(md.replace(/\r\n/g, "\n")).digest("hex"),
        scope, owner, auto: fm["disable-model-invocation"]?.toLowerCase() !== "true",
      });
    } catch {
      // не скилл или не читается
    }
  }
  return out;
}

/** Настройки Claude Code, которые действуют в папке: личные, проекта и локальные — следующая сильнее. */
function claudeSettings(home: string, cwd: string | null): { skillOverrides: Record<string, string>; enabledPlugins: Record<string, unknown> } {
  const files = [path.join(home, ".claude", "settings.json"), ...(cwd ? ["settings.json", "settings.local.json"].map((f) => path.join(cwd, ".claude", f)) : [])];
  const all = files.map(readJson);
  return {
    skillOverrides: Object.assign({}, ...all.map((s) => s?.skillOverrides ?? {})),
    enabledPlugins: Object.assign({}, ...all.map((s) => s?.enabledPlugins ?? {})),
  };
}

export interface PluginEntry {
  id: string;
  name: string;
  marketplace: string;
  version: string | null;
  enabled: boolean;
  /** Папка проекта, для которого плагин поставлен; null — для всех. */
  project: string | null;
  dir: string | null;
}

/** Установленные плагины Claude Code и включены ли они для папки (cwd null — без проекта). Поставленный для другого проекта здесь выключен. */
export function plugins(cwd: string | null, home = paths.home): PluginEntry[] {
  const { enabledPlugins } = claudeSettings(home, cwd);
  const installed = (readJson(path.join(home, ".claude", "plugins", "installed_plugins.json"))?.plugins ?? {}) as Record<string, Json[]>;
  return Object.entries(installed).flatMap(([id, entries]) => {
    const list = Array.isArray(entries) ? entries : [];
    const mine = (e: Json) => !!cwd && typeof e.projectPath === "string" && normPath(e.projectPath) === normPath(cwd);
    const e = list.find(mine) ?? list.find((x) => !x.projectPath) ?? list[0];
    if (!e) return [];
    const [name, marketplace] = id.split("@");
    const project = typeof e.projectPath === "string" ? e.projectPath : null;
    return [{
      id, name: name ?? id, marketplace: marketplace ?? "", version: typeof e.version === "string" ? e.version : null,
      enabled: enabledPlugins[id] === true && (!project || mine(e)), project, dir: typeof e.installPath === "string" ? e.installPath : null,
    }];
  });
}

const pluginCopies = (list: PluginEntry[]) => list.flatMap((p) => (p.enabled && p.dir ? copiesIn(path.join(p.dir, "skills"), "plugin", p.name, `${p.name}:`) : []));

/** Папки скиллов в общих папках агентов одного места — под всеми именами. */
export const agentsSkills = (root: string) => AGENTS_NAMES.map((name) => path.join(root, name, "skills"));

/** Личные скиллы: папка Claude Code, общие папки агентов, скиллы аккаунта (Claude Code складывает их в synced/<набор>) и плагины. */
export function personalCopies(home = paths.home): SkillCopy[] {
  const claude = path.join(home, ".claude", "skills");
  return [
    ...copiesIn(claude, "user", null),
    ...agentsSkills(home).flatMap((dir) => copiesIn(dir, "agents", null)),
    ...names(path.join(claude, "synced")).flatMap((b) => copiesIn(path.join(claude, "synced", b), "account", null, "anthropic-skills:")),
    ...pluginCopies(plugins(null, home)),
  ];
}

/**
 * Скиллы проекта: его .claude/skills, общие папки агентов — его и родителей до корня репозитория, ближняя сильнее, — и
 * плагины, поставленные только для него. Домашняя папка родителем не считается и под git: её скиллы — личные.
 */
export function projectCopies(cwd: string, home = paths.home, owner = path.basename(cwd)): SkillCopy[] {
  const roots = settingRoots(cwd).filter((r, i) => !i || normPath(r) !== normPath(home));
  return [
    ...copiesIn(path.join(cwd, ".claude", "skills"), "project", owner),
    ...roots.flatMap(agentsSkills).flatMap((dir) => copiesIn(dir, "project", owner)),
    ...pluginCopies(plugins(cwd, home).filter((p) => p.project)),
  ];
}

/** Путь для показа: домашняя папка — «~», косые прямые. */
export const shortPath = (p: string, home = paths.home) => (insideDir(p, home) ? `~${p.slice(home.length)}` : p).replace(/\\/g, "/");

/**
 * Копии в карточки по имени: главная — первая в списке, порядок задаёт вызывающий. Выключатель владельца (off) действует
 * на личные скиллы: свои скиллы проекта раздаются всегда.
 */
export function group(copies: readonly SkillCopy[], o: { off: readonly string[]; overrides?: Record<string, string>; home?: string }): Skill[] {
  const byName = new Map<string, SkillCopy[]>();
  for (const c of copies) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
  return [...byName.values()].map((list) => {
    const { real: _, ...main } = list[0]!;
    const uniq = list.filter((c, i) => list.findIndex((x) => x.real === c.real) === i);
    const differs = uniq.some((c) => c.hash !== main.hash);
    const by = o.overrides?.[main.name] ?? o.overrides?.[main.folder];
    const ownerOff = o.off.includes(main.name);
    const offBy = main.scope !== "project" && ownerOff ? ("jarvis" as const) : by === "off" || by === "user-invocable-only" ? ("claude" as const) : undefined;
    return {
      ...main,
      also: uniq.slice(1).map((c) => shortPath(path.dirname(c.path), o.home)),
      state: offBy ? "off" : differs ? "conflict" : "on",
      differs,
      ...(offBy ? { offBy } : {}),
      native: list.some(claudeSees),
      ownerOff,
      copies: list,
    };
  });
}

/**
 * Каталог для папки запуска: проект → ~/.claude/skills → ~/.agents/skills, дальше аккаунт и плагины (у них имена с
 * приставкой, с личными они не спорят). off — выключенные владельцем в Jarvis.
 */
export function catalog(cwd: string | null, off: readonly string[] = [], home = paths.home): Skill[] {
  return group([...(cwd ? projectCopies(cwd, home) : []), ...personalCopies(home)], { off, overrides: claudeSettings(home, cwd).skillOverrides, home });
}

/** Настройки skillOverrides Claude Code без проекта — для «Арсенала». */
export const userOverrides = (home = paths.home) => claudeSettings(home, null).skillOverrides;

/** Сколько раз Claude Code звал скилл: его собственный счёт в ~/.claude.json. */
export function skillUsage(home = paths.home): (name: string) => { uses: number; lastUsedAt: number | null } {
  const usage = (readJson(path.join(home, ".claude.json"))?.skillUsage ?? {}) as Json;
  return (name) => ({ uses: Number(usage[name]?.usageCount) || 0, lastUsedAt: usage[name]?.lastUsedAt ?? null });
}

/**
 * Попадает ли скилл в список программы без своего механизма скиллов Claude Code. Плагинам и скиллам аккаунта там не
 * место: они написаны под инструменты Claude Code.
 */
export const inIndex = (s: Skill) => s.state !== "off" && s.auto && (s.scope === "project" || s.scope === "user" || s.scope === "agents");

/** Описание скилла в списке и весь список, знаков: список читается в каждом ходе запуска. */
export const INDEX_DESC = 200;
export const INDEX_MAX = 6000;

const clip = (t: string, max: number) => (t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t);

/**
 * Список скиллов в рамку исполнителя программы, у которой скиллов Claude Code нет: свои скиллы проекта первыми, дальше
 * личные — чем чаще владелец ими пользуется, тем раньше. Что не влезло в потолок, названо числом: молчаливая обрезка
 * выглядела бы как полный список.
 */
export function skillIndex(skills: readonly Skill[], uses: (name: string) => number = () => 0): { note: string; listed: Skill[] } {
  const all = skills.filter(inIndex).sort((a, b) => Number(b.scope === "project") - Number(a.scope === "project") || uses(b.name) - uses(a.name) || a.name.localeCompare(b.name));
  if (!all.length) return { note: "", listed: [] };
  const head = "Скиллы — готовые инструкции владельца под вид работы: имя — описание — путь к SKILL.md. Прочитай файл целиком, когда задача подходит под описание; пути внутри него — от его папки.";
  const more = (n: number) => `Не вошло в список: ${n}. Они лежат в папках .claude/skills и .agents/skills — проекта и домашней.`;
  const listed: Skill[] = [];
  // Место под строку «не вошло» держится сразу: иначе она сама вышла бы за потолок
  let left = INDEX_MAX - head.length - more(all.length).length - 2;
  const lines: string[] = [];
  for (const s of all) {
    const line = `- ${s.name} — ${clip(s.description || "без описания", INDEX_DESC)} — ${s.path.replace(/\\/g, "/")}`;
    if (line.length + 1 > left) break;
    left -= line.length + 1;
    lines.push(line);
    listed.push(s);
  }
  return { note: [head, ...lines, ...(listed.length < all.length ? [more(all.length - listed.length)] : [])].join("\n"), listed };
}

/** Что запуск получает от каталога при подъёме процесса. */
export interface RunSkills {
  /** Список в системную приписку; пусто — программа находит скиллы сама. */
  note: string;
  /** Имена, которые Claude Code в этом запуске не показывает и не зовёт. */
  off: string[];
  /** Папки включённых скиллов: чтение внутри них — без карточки (skillRead). */
  dirs: string[];
}

/**
 * Набор запуска. native — Claude Code: свои папки он читает сам, ядро только называет выключенные. index — программа без
 * скиллов Claude Code: список идёт текстом.
 * Выключенное имя, у которого есть и личная копия, и копия проекта, у Claude Code гасится целиком: выбрать копию снаружи
 * нельзя, и без запрета он взял бы как раз выключенную. Папки для чтения у него — всех копий, которые он видит: какую из
 * них он загрузил, ядро не знает.
 */
export function runSkills(kind: "native" | "index", skills: readonly Skill[], uses?: (name: string) => number): RunSkills {
  if (kind === "index") return { note: skillIndex(skills, uses).note, off: [], dirs: skills.filter(inIndex).map((s) => path.dirname(s.path)) };
  const closed = (s: Skill) => s.offBy === "jarvis" || (s.ownerOff && claudeTakesPersonal(s));
  return {
    note: "",
    off: [...new Set(skills.filter(closed).flatMap((s) => [s.name, s.folder, ...s.copies.filter(claudeSees).map((c) => c.folder)]))],
    dirs: skills.filter((s) => s.state !== "off" && !closed(s)).flatMap((s) => s.copies.filter(claudeSees).map((c) => path.dirname(c.path))),
  };
}

/**
 * Выключенные владельцем скиллы — в параметры Claude Code. Список включённых (options.skills) не подходит: он прячет всё,
 * чего в нём нет, в том числе встроенные скиллы программы, которых на диске не видно. Поэтому выключенные называются
 * поимённо: skillOverrides убирает скилл из списка и закрывает вызов, но на скиллы плагинов и аккаунта (имя с двоеточием)
 * не действует — их вызов закрывает запрет инструмента.
 */
export function withoutSkills<T extends { settings?: unknown; disallowedTools?: string[] }>(options: T, off: readonly string[]): Pick<T, "settings" | "disallowedTools"> {
  if (!off.length) return {} as Pick<T, "settings" | "disallowedTools">;
  const base = options.settings && typeof options.settings === "object" ? (options.settings as Json) : {};
  const scoped = off.filter((n) => n.includes(":"));
  return {
    settings: { ...base, skillOverrides: { ...base.skillOverrides, ...Object.fromEntries(off.map((n) => [n, "off"])) } },
    ...(scoped.length ? { disallowedTools: [...(options.disallowedTools ?? []), ...scoped.map((n) => `Skill(${n})`)] } : {}),
  } as Pick<T, "settings" | "disallowedTools">;
}

const DEEP_MAX = 2000;

/** Есть ли в папке файл с секретным именем или ссылка: поиск по содержимому прочитал бы и его. Слишком большая — тоже «да». */
function unsafeTree(dir: string, secret: (p: string) => boolean): boolean {
  const queue = [dir];
  for (let seen = 0; queue.length; ) {
    for (const e of fs.readdirSync(queue.pop()!, { withFileTypes: true })) {
      const p = path.join(e.parentPath, e.name);
      if (++seen > DEEP_MAX || e.isSymbolicLink() || secret(p)) return true;
      if (e.isDirectory()) queue.push(p);
    }
  }
  return false;
}

/**
 * Можно ли прочитать путь без карточки: он внутри папки включённого скилла и по настоящему адресу (ссылка наружу не
 * проходит), а в пути нет секретного имени. deep — вызов читает содержимое всей папки: тогда секретов не должно быть
 * нигде внутри. isSecret — правило ядра о секретных путях (isSecretPath в core/policy.ts).
 */
export function skillRead(file: string, dirs: readonly string[] | undefined, isSecret: (p: string) => boolean, deep = false): boolean {
  if (!dirs?.length) return false;
  try {
    const real = fs.realpathSync(file);
    const root = dirs.map((d) => fs.realpathSync(d)).find((d) => insideDir(real, d));
    // Папка скилла, которая оказалась ссылкой на домашнюю или выше, открыла бы всё
    if (!root || insideDir(paths.home, root)) return false;
    const secret = (p: string) => isSecret(p) || secretName(path.basename(p));
    if (secret(file) || path.relative(root, real).split(/[\\/]/).some((seg) => seg !== "" && secret(path.join(root, seg)))) return false;
    return !deep || !fs.statSync(real).isDirectory() || !unsafeTree(real, secret);
  } catch {
    // нет такого файла — решает карточка
    return false;
  }
}
