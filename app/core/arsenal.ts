// Арсенал: карточки скиллов, агентов, MCP-серверов и плагинов для панели. Отдаём только имена, описания, вид и область.
// Команды, аргументы, env и заголовки MCP наружу не уходят: там бывают ключи.
// Что из этого получит запуск, решают core/skills.ts и core/mcp.ts; здесь те же правила показаны владельцу.
import fs from "node:fs";
import path from "node:path";
import type { Engine } from "./engines/types.ts";
import { isBrowserMcp, mcpFile, mcpRefusal, missingLauncher, transport, type McpConfig, type McpSet } from "./mcp.ts";
import { AGENT_BROWSER } from "./browser.ts";
import { normPath, paths } from "./paths.ts";
import { worktreeMain } from "./projects.ts";
import type { ArsenalPrefs } from "./schedule.ts";
import {
  catalog, claudeTakesPersonal, frontmatter, group, inIndex, INDEX_MAX, personalCopies, plugins, projectCopies, readJson, shortPath, skillIndex, skillUsage, userOverrides,
  type Skill, type SkillScope,
} from "./skills.ts";

export interface SkillCard {
  name: string;
  description: string;
  scope: SkillScope;
  /** Проект или плагин. */
  owner: string | null;
  /** Папка главной копии и остальные места того же имени; домашняя папка — «~». */
  place: string;
  also: string[];
  state: Skill["state"];
  differs: boolean;
  offBy?: Skill["offBy"];
  /** Модель берёт скилл сама; false — его зовёт только человек. */
  auto: boolean;
  /** Программы, чьи исполнители его получат. */
  programs: string[];
  /** Личный скилл выключен, а у этих проектов есть своя копия: там её получат программы из programs. */
  keptIn: string[];
  uses: number;
  lastUsedAt: number | null;
}
export interface Agent {
  name: string;
  description: string;
  model: string | null;
}
export interface McpCard {
  name: string;
  transport: string;
  scope: "jarvis" | "user" | "local" | "project" | "desktop" | "builtin";
  owner: string | null;
  also: string[];
  /** dead — нет файла запуска: сервер не получит никто. */
  state: "on" | "off" | "dead";
  /** Даётся каждому исполнителю с ролью «работа», а не по делу; null — так его дать нельзя (браузер, Claude Desktop). */
  always: boolean | null;
  programs: string[];
}
export interface Plugin {
  id: string;
  name: string;
  marketplace: string;
  version: string | null;
  enabled: boolean;
  /** Проект, только для которого плагин поставлен; null — для всех. */
  project: string | null;
  uses: number;
  lastUsedAt: number | null;
}
/** Сколько знаков личные скиллы занимают в списке программы и её потолок; cut — сколько не влезло. */
export interface Listing {
  title: string;
  chars: number;
  cap: number;
  cut: number;
}
export interface Arsenal {
  skills: SkillCard[];
  agents: Agent[];
  mcp: McpCard[];
  plugins: Plugin[];
  listing: Listing[];
  /** Что почистить руками: ядро в чужих папках ничего не удаляет. */
  advice: string[];
}

export interface ArsenalSources {
  /** Папки проектов. Рабочие копии git отсеиваются здесь: это тот же проект, а не ещё одно место. */
  projects: readonly { name: string; path: string }[];
  /** Включённые программы исполнителей. */
  engines: readonly Pick<Engine, "title" | "traits" | "mcpKinds">[];
  prefs: ArsenalPrefs;
  home?: string;
  /** Серверы MCP только для Jarvis. */
  mcpOwn?: string;
  desktopConfig?: string;
  /** Обёртка браузера агентов из репозитория. */
  builtinBrowser?: McpConfig;
}

/** Описание скилла в списке Claude Code обрезается на стольких знаках. */
const CLAUDE_DESC = 1536;
/** Потолок списка скиллов Claude Code при доле окна по умолчанию (skillListingBudgetFraction 0.01): измерен, примерный. */
const CLAUDE_LIST = 30_000;
const CLAUDE_FRACTION = 0.01;

/** Имена через запятую, не длиннее строки: дальше — числом. */
const some = (names: readonly string[], max = 6) => names.slice(0, max).join(", ") + (names.length > max ? ` и ещё ${names.length - max}` : "");

/** Каталог читается с диска синхронно: между проектами отдаём ход, чтобы панель не замирала. */
const breathe = () => new Promise<void>((r) => setImmediate(r));

function agentsIn(dir: string): Agent[] {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => {
      const fm = frontmatter(fs.readFileSync(path.join(dir, f), "utf8"));
      return { name: fm.name || f.replace(/\.md$/, ""), description: fm.description ?? "", model: fm.model ?? null };
    });
  } catch {
    return [];
  }
}

export async function readArsenal(src: ArsenalSources): Promise<Arsenal> {
  const home = src.home ?? paths.home;
  const { prefs } = src;
  const claudeJson = readJson(path.join(home, ".claude.json")) ?? {};
  const settings = readJson(path.join(home, ".claude", "settings.json")) ?? {};
  const projects = src.projects.filter((p) => worktreeMain(p.path) === null);

  // ---------- Скиллы ----------
  const copies = personalCopies(home);
  for (const p of projects) {
    copies.push(...projectCopies(p.path, home, p.name));
    await breathe();
  }
  const usage = skillUsage(home);
  const overrides = userOverrides(home);
  const native = src.engines.filter((e) => e.traits.skills !== "index").map((e) => e.title);
  const index = src.engines.filter((e) => e.traits.skills === "index").map((e) => e.title);
  // Влезает ли личный скилл в список программы, решает тот же код, что собирает список запуску
  const personal = catalog(null, prefs.skillsOff, home);
  const { note, listed } = skillIndex(personal, (n) => usage(n).uses);
  const inList = new Set(listed.map((s) => s.name));
  const receivers = (s: Skill, claude: boolean) => (s.state === "off" || !s.auto ? [] : [...(claude ? native : []), ...(inIndex(s) && (s.scope === "project" || inList.has(s.name)) ? index : [])]);
  // Выключатель гасит личный скилл, копия проекта под тем же именем остаётся (runSkills): карточка обязана её назвать
  const kept = (s: Skill): Pick<SkillCard, "programs" | "keptIn"> => {
    const own = s.copies.filter((c) => c.scope === "project" && c.auto);
    const [left] = s.offBy === "jarvis" ? group(own, { off: [], overrides, home }) : [];
    const programs = left ? receivers(left, left.native && !claudeTakesPersonal(s)) : [];
    return { programs, keptIn: programs.length ? [...new Set(own.map((c) => c.owner ?? ""))] : [] };
  };
  const skills = group(copies, { off: prefs.skillsOff, overrides, home }).map((s): SkillCard => ({
    name: s.name, description: s.description, scope: s.scope, owner: s.owner, place: shortPath(path.dirname(s.path), home), also: s.also,
    state: s.state, differs: s.differs, ...(s.offBy ? { offBy: s.offBy } : {}), auto: s.auto,
    ...(s.state === "off" ? kept(s) : { programs: receivers(s, s.native), keptIn: [] }),
    ...usage(s.name),
  }));
  skills.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.name.localeCompare(b.name));

  const seen = personal.filter((s) => s.native && s.auto && s.state !== "off");
  const fraction = Number(settings.skillListingBudgetFraction) || CLAUDE_FRACTION;
  const listing: Listing[] = [
    ...(native.length
      ? [{
          title: native.join(", "), cap: Math.round((CLAUDE_LIST * fraction) / CLAUDE_FRACTION), cut: 0,
          chars: seen.reduce((sum, s) => sum + s.name.length + 4 + ((overrides[s.name] ?? overrides[s.folder]) === "name-only" ? 0 : Math.min(s.description.length, CLAUDE_DESC)), 0),
        }]
      : []),
    ...(index.length ? [{ title: index.join(", "), cap: INDEX_MAX, chars: note.length, cut: personal.filter(inIndex).length - listed.length }] : []),
  ];

  // ---------- MCP ----------
  const found: { name: string; cfg: McpConfig; scope: McpCard["scope"]; owner: string | null }[] = [];
  const take = (set: McpSet, scope: McpCard["scope"], owner: string | null = null) => {
    for (const [name, cfg] of Object.entries(set)) found.push({ name, cfg, scope, owner });
  };
  if (src.mcpOwn) take(mcpFile(src.mcpOwn), "jarvis");
  take(mcpFile(path.join(home, ".claude.json")), "user");
  const local = new Map(Object.entries((claudeJson.projects ?? {}) as Record<string, { mcpServers?: McpSet }>).map(([dir, p]) => [normPath(dir), p?.mcpServers ?? {}]));
  for (const p of projects) {
    take(local.get(normPath(p.path)) ?? {}, "local", p.name);
    take(mcpFile(path.join(p.path, ".mcp.json")), "project", p.name);
  }
  if (src.desktopConfig) take(mcpFile(src.desktopConfig), "desktop");
  if (src.builtinBrowser && !found.some((s) => s.name === AGENT_BROWSER && (s.scope === "user" || s.scope === "jarvis"))) take({ [AGENT_BROWSER]: src.builtinBrowser }, "builtin");
  const where: Record<McpCard["scope"], string> = { jarvis: "~/.jarvis/mcp.json", user: "~/.claude.json", local: "~/.claude.json, проект", project: ".mcp.json, проект", desktop: "Claude Desktop", builtin: "Jarvis" };
  const place = (s: (typeof found)[number]) => `${where[s.scope]}${s.owner ? ` ${s.owner}` : ""}`;
  const mcp = [...new Set(found.map((s) => s.name))].map((name): McpCard => {
    const [main, ...rest] = found.filter((s) => s.name === name) as [(typeof found)[number], ...typeof found];
    const state = prefs.mcpOff.includes(name) ? "off" : missingLauncher(main.cfg) ? "dead" : "on";
    return {
      name, transport: transport(main.cfg), scope: main.scope, owner: main.owner, also: rest.map(place), state,
      always: isBrowserMcp(name) || main.scope === "desktop" ? null : prefs.mcpAlways.includes(name),
      // Серверы Claude Desktop запускам ядра не достаются
      programs: state !== "on" || main.scope === "desktop" ? [] : src.engines.filter((e) => !mcpRefusal(e, main.cfg)).map((e) => e.title),
    };
  });

  // ---------- Плагины ----------
  const pluginUsage = (claudeJson.pluginUsage ?? {}) as Record<string, { usageCount?: number; lastUsedAt?: number }>;
  const list = plugins(null, home).map((p): Plugin => ({
    id: p.id, name: p.name, marketplace: p.marketplace, version: p.version,
    enabled: p.project ? plugins(p.project, home).some((x) => x.id === p.id && x.enabled) : p.enabled,
    project: p.project ? path.basename(p.project) : null, uses: pluginUsage[p.id]?.usageCount ?? 0, lastUsedAt: pluginUsage[p.id]?.lastUsedAt ?? null,
  }));

  // ---------- Что почистить ----------
  const same = skills.filter((s) => s.also.length && !s.differs);
  const differ = skills.filter((s) => s.differs);
  const dead = found.filter((s) => s.scope !== "builtin" && missingLauncher(s.cfg));
  const deadAt = [...new Set(dead.map(place))].map((p) => `${some(dead.filter((s) => place(s) === p).map((s) => s.name))} (${p})`);
  const advice = [
    ...(differ.length ? [`Под одним именем разное содержание: ${some(differ.map((s) => s.name))}. Запуск берёт копию проекта, а без неё — личную; Claude Code — наоборот. Оставь одну версию.`] : []),
    ...(same.length ? [`Одинаковые копии в нескольких местах: ${some(same.map((s) => s.name))}. Лишние можно удалить или заменить ссылкой: Jarvis раздаёт скилл всем программам из любой папки.`] : []),
    ...(deadAt.length ? [`Серверы MCP без файла запуска: ${deadAt.join("; ")}. Их не получит никто — убери запись или верни программу.`] : []),
    ...listing.filter((l) => l.cut > 0).map((l) => `Список скиллов для ${l.title} полон: не вошло ${l.cut}. Выключи лишние — их место займут нужные.`),
    ...listing.filter((l) => !l.cut && l.chars > l.cap).map((l) => `Описания скиллов для ${l.title} — около ${Math.round(l.chars / 1000)} тыс. знаков при потолке около ${Math.round(l.cap / 1000)} тыс.: часть описаний программа отбросит. Выключи лишние.`),
  ];

  return { skills, agents: agentsIn(path.join(home, ".claude", "agents")), mcp, plugins: list, listing, advice };
}
