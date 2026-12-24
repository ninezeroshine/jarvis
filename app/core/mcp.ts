// MCP-серверы исполнителя по делу. Без выбора каждая сессия поднимает все глобальные MCP владельца: два десятка сессий —
// это сотни процессов и гигабайты памяти. Ядро само выбирает набор запуска и передаёт его строгим списком
// (strictMcpConfig): ~/.claude.json владельца не правится, его десктоп живёт по-прежнему. Источников два — ~/.claude.json
// и ~/.jarvis/mcp.json (серверы только для Jarvis, он сильнее). Выбор — чистая функция pickMcp; чтение — ownerMcp и projectMcp.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Конфигурация одного сервера как её пишет Claude Code (stdio, http, sse); ядро её не разбирает, только передаёт. */
export type McpConfig = Record<string, unknown>;
export type McpSet = Record<string, McpConfig>;

/** Серверы браузера: их процесс поднимает Chromium или цепляется к браузеру. Только по имени в задаче или явному запросу. */
const BROWSER = /chrome|browser|playwright|puppeteer/i;
/** Документы проекта, где он называет свои инструменты: из них ядро узнаёт, что исполнителю проекта нужен сервер. */
const PROJECT_DOCS = ["CLAUDE.md", "AGENTS.md", path.join(".claude", "CLAUDE.md")];
const DOC_MAX = 200_000;

export interface McpPick {
  /** Набор для Options.mcpServers без встроенного сервера ядра owner (его ядро добавляет само). */
  servers: McpSet;
  /** Имена с причиной для ленты запуска: «bencho (проект)», «chrome-devtools (браузер)». */
  why: string[];
}

/**
 * Варианты имени сервера для поиска в тексте: «gemini-notebook-mcp» → «gemini-notebook-mcp», «gemini-notebook»,
 * «gemini notebook». Короче трёх знаков не ищем — «x» нашёлся бы везде.
 */
function nameForms(name: string): string[] {
  const base = name.toLowerCase().replace(/[-_ ]?mcp$/, "");
  const forms = new Set([name.toLowerCase(), base, base.replace(/[-_]+/g, " ")]);
  return [...forms].filter((f) => f.length >= 3);
}

/**
 * Сервер назван в тексте отдельным словом (без учёта регистра; дефис и пробел — одно). Суффикс «-mcp» после имени
 * не мешает: в конфиге владельца сервер «chrome-devtools», а в задачах пишут «chrome-devtools-mcp» (так зовётся пакет).
 */
export function mentions(text: string, name: string): boolean {
  const t = text.toLowerCase();
  return nameForms(name).some((f) => {
    const re = new RegExp(`(^|[^a-z0-9_-])${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "[-_ ]")}([-_ ]mcp)?($|[^a-z0-9_-])`);
    return re.test(t);
  });
}

/** Браузерный сервер: его процесс поднимает Chromium или цепляется к браузеру владельца. */
export const isBrowserMcp = (name: string) => BROWSER.test(name);

/** Вид подключения сервера: stdio, http, sse. */
export function transport(cfg: McpConfig): string {
  if (typeof cfg.type === "string") return cfg.type;
  return cfg.command ? "stdio" : cfg.url ? "http" : "?";
}

/** Почему программа не примет сервер: MCP владельца ей не передаются вовсе или вид подключения не её. null — примет. */
export function mcpRefusal(e: { title: string; traits: { ownerMcp: boolean }; mcpKinds?: readonly string[] }, cfg: McpConfig): string | null {
  if (!e.traits.ownerMcp) return `${e.title} не принимает MCP владельца`;
  return !e.mcpKinds || e.mcpKinds.includes(transport(cfg)) ? null : `${e.title} не принимает серверы вида ${transport(cfg)}`;
}

/** Явно запрошенные имена против доступных: текст ошибки со списком доступных или null. */
export function mcpAskProblem(names: readonly string[], available: readonly string[]): string | null {
  const bad = names.filter((n) => !available.includes(n));
  if (!bad.length) return null;
  return `MCP-сервер${bad.length > 1 ? "ы" : ""} ${bad.map((n) => `«${n}»`).join(", ")} не найден${bad.length > 1 ? "ы" : ""} в настройках владельца. Доступны: ${available.length ? available.join(", ") : "нет ни одного"}.`;
}

/**
 * Файл запуска stdio-сервера, которого нет на диске: «cmd /c C:\…\x.cmd» или абсолютный путь в command. Такой сервер
 * не стартует — исполнитель его не получает, лента называет причину. Путь не абсолютный (npx, node) — не проверяем.
 */
export function missingLauncher(cfg: McpConfig, exists: (p: string) => boolean = fs.existsSync): string | null {
  if (typeof cfg.command !== "string" || (cfg.type !== undefined && cfg.type !== "stdio")) return null;
  const args = Array.isArray(cfg.args) ? cfg.args.filter((x): x is string => typeof x === "string") : [];
  const viaCmd = /^cmd(\.exe)?$/i.test(path.basename(cfg.command));
  const file = viaCmd ? args.find((x) => !/^\/[a-z]$/i.test(x)) : cfg.command;
  if (!file || !(path.isAbsolute(file) || /^[a-z]:[\\/]/i.test(file))) return null;
  return exists(file) ? null : file;
}

/**
 * Набор MCP исполнителя. null — набор не выбирается (ручная сессия владельца живёт по его настройкам Claude Code).
 * - ask — явно запрошенные ведущим (параметр mcp у dispatch_worker и propose_session): любой роли, имена проверены заранее;
 * - разведка — кроме запрошенных, без серверов: она только читает код (Read, Glob, Grep);
 * - план — свои серверы проекта и названные в задаче, без браузерных: правок и действий у плана нет;
 * - работа — свои серверы проекта, серверы «каждому» из настроек владельца (always, по умолчанию документация
 *   библиотек), глобальные, которые проект называет в своих правилах (CLAUDE.md, AGENTS.md), и названные в задаче;
 *   браузерные — только по имени в задаче, а не по правилам проекта. Браузер агентов по browser: true (chrome-devtools)
 *   набор не даёт: его добавляет сам запуск при подъёме процесса, пока включён выключатель владельца (Run.start).
 * own — свои серверы проекта (.mcp.json и локальные в ~/.claude.json): они его, по ним решение не нужно. task — задача
 * вместе с заголовком и мини-ТЗ. named — прежние имена восстановленного запуска («имя (причина)»): берутся те, что ещё есть.
 * Сервер, который подошёл, но не даётся, остаётся в why с причиной «не дан: …»: выключен владельцем (off), программа его
 * не принимает (refuses) или пропал файл запуска (missingLauncher).
 */
export function pickMcp(a: {
  role: "inspect" | "plan" | "work" | null; delegated: boolean; global: McpSet; own: McpSet; docs: string; task: string;
  ask?: readonly string[]; named?: readonly string[]; always?: readonly string[]; off?: readonly string[];
  refuses?: (cfg: McpConfig) => string | null; exists?: (p: string) => boolean;
}): McpPick | null {
  if (!a.delegated) return null;
  const servers: McpSet = {};
  const why: string[] = [];
  const dead = new Set<string>();
  const add = (name: string, cfg: McpConfig | undefined, reason: string) => {
    if (!cfg || name in servers || name === "owner" || dead.has(name)) return;
    const gone = missingLauncher(cfg, a.exists);
    const refusal = a.off?.includes(name) ? "выключен в Арсенале" : (a.refuses?.(cfg) ?? (gone ? `нет файла запуска ${gone}` : null));
    if (refusal) {
      dead.add(name);
      why.push(`${name} (не дан: ${refusal})`);
      return;
    }
    servers[name] = cfg;
    why.push(`${name} (${reason})`);
  };
  for (const name of a.ask ?? []) add(name, a.own[name] ?? a.global[name], "запрошен");
  const back = () => {
    // Браузер из прежних журналов сюда не входит: его даёт сам запуск по выключателю владельца (Run.start)
    for (const label of a.named ?? []) {
      const m = /^(.*?)\s*\((.*)\)$/.exec(label);
      if (m && !/^(?:не дан:|браузер$)/.test(m[2]!)) add(m[1]!, a.own[m[1]!] ?? a.global[m[1]!], m[2]!);
    }
    return { servers, why };
  };
  if (a.role === "inspect") return back();
  for (const [name, cfg] of Object.entries(a.own)) if (a.role !== "plan" || !BROWSER.test(name)) add(name, cfg, "проект");
  for (const [name, cfg] of Object.entries(a.global)) {
    const named = mentions(a.task, name);
    if (a.role === "plan") {
      if (named && !BROWSER.test(name)) add(name, cfg, "в задаче");
      continue;
    }
    if (BROWSER.test(name)) {
      if (named) add(name, cfg, "в задаче");
      continue;
    }
    if (named) add(name, cfg, "в задаче");
    else if ((a.always ?? ["context7"]).includes(name)) add(name, cfg, "каждому");
    else if (mentions(a.docs, name)) add(name, cfg, "правила проекта");
  }
  return back();
}

/** Ключ папки для сравнения: прямые косые, без регистра на Windows, без косой в конце. */
function dirKey(p: string): string {
  const k = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? k.toLowerCase() : k;
}

const asSet = (v: unknown): McpSet =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, c]) => !!c && typeof c === "object" && !Array.isArray(c))) as McpSet : {};

/** Свои серверы Jarvis: формат тот же, что у .mcp.json. В env бывают ключи, поэтому файл закрыт как секретный (isSecretPath). */
export const JARVIS_MCP = path.join(os.homedir(), ".jarvis", "mcp.json");

/** Файл настроек владельца читается заново, только когда он изменился. */
let ownerCache: { file: string; mtime: number; global: McpSet; local: Map<string, { servers: McpSet; disabled: string[] }> } | null = null;

/** Серверы файла вида { "mcpServers": {…} }. Нет файла или он битый — пусто. */
export function mcpFile(file: string): McpSet {
  try {
    return asSet((JSON.parse(fs.readFileSync(file, "utf8")) as { mcpServers?: unknown }).mcpServers);
  } catch {
    return {};
  }
}

/**
 * MCP владельца: глобальные (mcpServers) и локальные по папкам (projects[путь].mcpServers и отключённые серверы .mcp.json
 * этой папки) из ~/.claude.json и серверы только для Jarvis из own (~/.jarvis/mcp.json) — при совпадении имён побеждает
 * он. Сбой чтения — пусто: исполнитель стартует без серверов, а не падает.
 */
export function ownerMcp(file = path.join(os.homedir(), ".claude.json"), own?: string): { global: McpSet; jarvis: McpSet; local: (cwd: string) => { servers: McpSet; disabled: string[] } } {
  let mtime = -1;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    // нет файла — нет серверов
  }
  if (!ownerCache || ownerCache.file !== file || ownerCache.mtime !== mtime) {
    const local = new Map<string, { servers: McpSet; disabled: string[] }>();
    let global: McpSet = {};
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8")) as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown; disabledMcpjsonServers?: unknown }> };
      global = asSet(j.mcpServers);
      for (const [dir, p] of Object.entries(j.projects ?? {})) {
        const disabled = Array.isArray(p?.disabledMcpjsonServers) ? p.disabledMcpjsonServers.filter((x): x is string => typeof x === "string") : [];
        local.set(dirKey(dir), { servers: asSet(p?.mcpServers), disabled });
      }
    } catch {
      // битый или чужой формат: без серверов
    }
    ownerCache = { file, mtime, global, local };
  }
  const c = ownerCache;
  // Файл маленький: ~/.claude.json кэшируется из-за размера, а этот читается каждый раз
  const jarvis = own ? mcpFile(own) : {};
  return { global: { ...c.global, ...jarvis }, jarvis, local: (cwd) => c.local.get(dirKey(cwd)) ?? { servers: {}, disabled: [] } };
}

/**
 * Свои серверы проекта: его .mcp.json (без отключённых владельцем для этой папки) и локальные из ~/.claude.json.
 * ${VAR} и ${VAR:-по умолчанию} раскрываются из env, как это делает Claude Code при чтении .mcp.json: строгий список
 * передаётся мимо файла, и раскрыть их больше некому.
 */
export function projectMcp(cwd: string, local: { servers: McpSet; disabled: string[] }, env: Record<string, string | undefined>): McpSet {
  const fromFile = mcpFile(path.join(cwd, ".mcp.json"));
  for (const name of local.disabled) delete fromFile[name];
  return Object.fromEntries(Object.entries({ ...fromFile, ...local.servers }).map(([k, v]) => [k, expandVars(v, env) as McpConfig]));
}

function expandVars(v: unknown, env: Record<string, string | undefined>): unknown {
  if (typeof v === "string") return v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, k: string, d?: string) => env[k] ?? d ?? "");
  if (Array.isArray(v)) return v.map((x) => expandVars(x, env));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandVars(x, env)]));
  return v;
}

/** Правила проекта одним текстом (CLAUDE.md, AGENTS.md, .claude/CLAUDE.md): по ним ищутся названные серверы. */
export function projectDocs(cwd: string): string {
  return PROJECT_DOCS.map((f) => {
    try {
      return fs.readFileSync(path.join(cwd, f), "utf8").slice(0, DOC_MAX);
    } catch {
      return "";
    }
  }).join("\n");
}
