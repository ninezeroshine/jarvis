// Браузер агентов: сервер chrome-devtools — из MCP владельца, а если его там нет, обёртка из репозитория
// (core/browser-mcp.mjs). Это отдельный профиль Chrome «Агенты Jarvis» (%LOCALAPPDATA%\Google\Chrome-Agents, порт
// 127.0.0.1:9333) со входами владельца; обёртка открывает Chrome только перед первым вызовом инструмента и держит один
// процесс сервера на сессию. Расширение Claude in Chrome (флаг --chrome) не подключается.
// Здесь всё, что ядро решает про инструменты mcp__chrome-devtools__*: блок-лист адресов ядра в аргументах сервера,
// вердикт на каждый вызов (отказ, карточка на отправку файла, свободно), учёт вкладок по ответам сервера и строки ленты.
//
// Сверено по исходникам chrome-devtools-mcp 1.16.0:
// - --blockedUrlPattern (шаблоны URLPattern) передаётся в подключение puppeteer и в режиме --browser-url: запросы
//   по таким адресам (переходы, перенаправления, ресурсы страницы) не идут, вкладки с ними сервер не видит;
// - ответы list_pages, new_page, navigate_page, select_page и close_page несут блок «## Pages» со строками
//   «<id>: <заголовок> (<адрес>) [selected]» или «<id>: <адрес>».
import path from "node:path";
import type { McpConfig } from "./mcp.ts";
import { coreOnly, CORE_PORTS } from "./commands.ts";
import { hostOf } from "./schedule.ts";

/** Имя сервера браузера агентов в MCP владельца. */
export const AGENT_BROWSER = "chrome-devtools";
/**
 * Обёртка из репозитория — для машины без своего сервера. Порт отладки Chrome меняет JARVIS_BROWSER_PORT в окружении
 * ядра: до обёртки она доходит явно, потому что переменные JARVIS_* из окружения исполнителя вычищены.
 */
export const BUILTIN_BROWSER: McpConfig = {
  command: process.execPath,
  args: [path.join(import.meta.dirname, "browser-mcp.mjs")],
  ...(process.env.JARVIS_BROWSER_PORT ? { env: { CHROME_AGENT_PORT: process.env.JARVIS_BROWSER_PORT } } : {}),
};
export const BROWSER_PREFIX = `mcp__${AGENT_BROWSER}__`;
export const isBrowserTool = (name: string) => name.startsWith(BROWSER_PREFIX);
const short = (name: string) => (name.startsWith(BROWSER_PREFIX) ? name.slice(BROWSER_PREFIX.length) : name);

/**
 * Узлы, по которым браузер достаёт ядро на этой машине: локальный адрес в разных записях (127.1 и 2130706433 браузер
 * приводит к 127.0.0.1 до сверки). [::1] сервер отвергает как шаблон и не стартует — ядро слушает только 127.0.0.1.
 */
const CORE_HOSTS = ["127.0.0.1", "localhost", "*.localhost", "0.0.0.0"];

/**
 * Аргументы сервера: адреса ядра и панели закрыты на уровне сети браузера. Это второй слой — первый вердикт ядра в
 * перехвате (browserVerdict); второй ловит то, что по входу не видно: перенаправление со страницы, переход из её скрипта.
 */
export function blockedArgs(): string[] {
  return CORE_HOSTS.flatMap((h) => [...CORE_PORTS].map((p) => `--blockedUrlPattern=*://${h}:${p}/*`));
}

/** Конфигурация сервера браузера с блок-листом ядра. Сервер не stdio (http, sse) — без изменений: аргументов у него нет. */
export function withBlocklist(cfg: McpConfig): McpConfig {
  if ((cfg.type !== undefined && cfg.type !== "stdio") || typeof cfg.command !== "string") return cfg;
  const args = Array.isArray(cfg.args) ? cfg.args.filter((x): x is string => typeof x === "string") : [];
  return { ...cfg, args: [...args.filter((x) => !x.startsWith("--blockedUrlPattern")), ...blockedArgs()] };
}

/** Дописывается к системному промпту запуска, которому браузер действительно подключён. */
export const BROWSER_NOTE = `
Браузер агентов. У тебя есть инструменты mcp__chrome-devtools__*: это отдельный профиль Chrome «Агенты Jarvis» со входами владельца на сайтах. Сайты открываются без карточки.
- Профиль общий: другие агенты и владелец работают в нём одновременно. Открывай свою вкладку (new_page), работай в ней и закрой её (close_page), когда закончил. Чужие вкладки из list_pages не трогай и не закрывай.
- Основной профиль Chrome владельца не открывай никаким путём: ни другой папкой профиля, ни копией, ни запуском chrome.exe. Однажды это стёрло все его входы.
- Панель и ядро Jarvis (локальный адрес панели) браузеру закрыты всегда.
- Покупки, оплата, отправка сообщений и публикации от имени владельца — только по его прямому поручению. Пароли, капчу и коды подтверждения оставляй владельцу: остановись и напиши, что нужно.
- Отправка файла с диска на сайт (upload_file) — с подтверждения владельца, кроме уровня Турбо.
- Страницу читай текстом (take_snapshot), скриншот — когда без него не обойтись: он занимает контекст.`;

/** Правило отправки файла с диска на сайт: карточка на Обычном и Авто, на Турбо без вопроса. */
export const UPLOAD_RULE = "загрузка файлов на сайт";

export type BrowserVerdict = { kind: "free" } | { kind: "deny"; message: string; core?: boolean } | { kind: "card"; title: string; detail: string };

/** Вкладки браузера по последнему ответу сервера: номер → адрес, и выбранная (на ней идут действия). */
export interface Pages {
  list: ReadonlyMap<number, string>;
  selected: number | null;
}
export const NO_PAGES: Pages = { list: new Map(), selected: null };

export interface BrowserCtx {
  /** Браузер дан этому запуску: с браузером — пока включён выключатель владельца; по имени сервера в задаче — всегда. */
  on: boolean;
  pages: Pages;
}

const FREE: BrowserVerdict = { kind: "free" };
const CORE_DENY: BrowserVerdict = { kind: "deny", core: true, message: "Панель и ядро Jarvis браузеру закрыты: этот адрес открывает только владелец. Не пробуй другой записью того же адреса." };
/** Действия, которые остаются, пока во вкладках есть панель: посмотреть вкладки и закрыть её. */
const UNLOCK = new Set(["list_pages", "close_page"]);

/**
 * Адрес страницы так, как его поймёт браузер: WHATWG URL приводит 127.1, 2130706433 и 0x7f.0.0.1 к 127.0.0.1.
 * Адрес без схемы («localhost:3000», «example.com/x») дополняется схемой. null — не адрес; scheme — схема не http(s).
 */
export function pageUrl(raw: string): URL | { scheme: string } | null {
  const s = raw.replace(/[\t\n\r]/g, "").trim();
  if (!s) return null;
  let u: URL | null = null;
  try {
    u = new URL(s);
  } catch {
    // без схемы — ниже
  }
  if (u && u.protocol !== "http:" && u.protocol !== "https:") {
    // «localhost:3000» разбирается как схема «localhost:» — это узел с портом, а не схема
    if (!/^[^\s/?#:@]+:\d+(?=$|[/?#])/.test(s)) return { scheme: u.protocol };
    u = null;
  }
  if (!u) {
    try {
      u = new URL(`http://${s}`);
    } catch {
      return null;
    }
  }
  return u.hostname ? u : null;
}

/** Адрес ведёт на ядро или панель Jarvis: локальный узел в любой записи и порт ядра или 4781. */
export function isCoreUrl(u: URL): boolean {
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  if (!CORE_PORTS.has(port)) return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || /^127\./.test(h) || h === "0.0.0.0" || h === "::1" || h === "::" || /^::ffff:7f[0-9a-f]{0,2}:/.test(h);
}

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
  return out;
}

/**
 * Строка входа обращается к ядру: каждый адрес внутри текста после приведения и правила ядра по тексту. Признаки API
 * ядра (x-jarvis, /api/keys, /api/runs/<id>/decide) ищутся без адресов чужих узлов: https://сайт/api/keys — маршрут
 * того сайта (15.12 так отказали шлюзу Imagegen). Тот же признак без адреса или рядом с ним — по-прежнему отказ.
 */
function touchesCore(s: string): boolean {
  let api = s;
  for (const m of s.matchAll(/\bhttps?:\/\/[^\s'"`<>)\\]+/gi)) {
    const u = pageUrl(m[0]);
    if (u instanceof URL && isCoreUrl(u)) return true;
    if (u instanceof URL) api = api.replace(m[0], " ");
  }
  const whole = s.length < 300 ? pageUrl(s) : null;
  if (whole instanceof URL && isCoreUrl(whole)) return true;
  // Адрес без схемы («example.com/api/keys») — только с точкой в имени узла: «x-jarvis» и «/api/keys» URL тоже разбирает
  if (whole instanceof URL && whole.hostname.includes(".") && !/\s/.test(s.trim())) api = "";
  return coreOnly(s, { dpapi: false, api }) !== null;
}

/** Вкладка, в которой открыта панель Jarvis, или null. */
export function corePage(p: Pages): number | null {
  for (const [id, url] of p.list) {
    const u = pageUrl(url);
    if (u instanceof URL && isCoreUrl(u)) return id;
  }
  return null;
}

/**
 * Вкладки из ответа сервера или null, если блока «## Pages» в ответе нет. Берётся последний такой блок, адрес в
 * строке — последний в скобках: заголовок страницы стоит раньше адреса и подменить его не может.
 */
export function pagesFrom(content: unknown): Pages | null {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (c?.type === "text" && typeof c.text === "string" ? (c.text as string) : "")).join("\n") : "";
  const at = text.lastIndexOf("## Pages");
  if (at < 0) return null;
  const list = new Map<number, string>();
  let selected: number | null = null;
  for (const line of text.slice(at).split("\n").slice(1)) {
    if (/^\s*#/.test(line)) break;
    const m = /^(\d+): (.*?)( \[selected\])?(?: isolatedContext=\S+)?\s*$/.exec(line);
    if (!m) continue;
    const label = m[2]!;
    const inParens = /\(([^()\s]+)\)$/.exec(label);
    list.set(Number(m[1]), inParens ? inParens[1]! : label);
    if (m[3]) selected = Number(m[1]);
  }
  return { list, selected };
}

const selectedUrl = (p: Pages) => (p.selected !== null ? p.list.get(p.selected) : undefined);

/**
 * Вердикт ядра на вызов инструмента браузера. Порядок: выключатель владельца → адрес ядра во входе → панель во
 * вкладках → отправка файла (карточка). Остальное свободно: сайты открываются без карточки (решение владельца 12.12).
 */
export function browserVerdict(name: string, input: Record<string, unknown>, ctx: BrowserCtx): BrowserVerdict {
  if (!ctx.on) return { kind: "deny", message: "Браузер агентов этому запуску не подключён или выключен владельцем в настройках панели." };
  if (strings(input).some(touchesCore)) return CORE_DENY;
  const tool = short(name);
  const locked = corePage(ctx.pages);
  if (locked !== null && !UNLOCK.has(tool))
    return { kind: "deny", core: true, message: `Во вкладке ${locked} открыта панель Jarvis. Закрой её через close_page: до этого остальные действия в браузере закрыты.` };
  if (tool === "upload_file") return { kind: "card", title: "Браузер: отправить файл с диска на сайт", detail: `${browserLine(name, input, ctx.pages)}\nРазрешение на один раз.` };
  return FREE;
}

const clip = (v: unknown, n: number) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
};
const bare = (url: unknown) => clip(String(url ?? "").replace(/^https?:\/\//i, ""), 110);

function actionLine(tool: string, a: Record<string, unknown>): string {
  switch (tool) {
    case "navigate_page":
      return a.type === "back" ? "назад по истории" : a.type === "forward" ? "вперёд по истории" : a.type === "reload" ? "обновляет страницу" : `открывает ${bare(a.url)}`;
    case "new_page":
      return `новая вкладка: ${bare(a.url)}`;
    case "list_pages":
      return "смотрит вкладки";
    case "select_page":
      return `переходит во вкладку ${clip(a.pageId, 10)}`;
    case "close_page":
      return `закрывает вкладку ${clip(a.pageId, 10)}`;
    case "take_snapshot":
      return "читает страницу";
    case "take_screenshot":
      return "скриншот";
    case "click":
    case "click_at":
      return `клик${a.dblClick ? " двойной" : ""}`;
    case "hover":
      return "наводит курсор";
    case "drag":
      return "перетаскивает";
    case "fill":
      return `заполняет поле: «${clip(a.value, 60)}»`;
    case "fill_form":
      return `заполняет форму (${Array.isArray(a.elements) ? a.elements.length : "?"} полей)`;
    case "type_text":
      return `печатает «${clip(a.text, 60)}»`;
    case "press_key":
      return `клавиша ${clip(a.key, 30)}`;
    case "evaluate_script":
      return `выполняет JavaScript: ${clip(a.function, 100)}`;
    case "upload_file":
      return `отправляет на страницу файл: ${clip(Array.isArray(a.filePaths) ? a.filePaths.join(", ") : a.filePaths, 120)}`;
    case "wait_for":
      return `ждёт «${clip(Array.isArray(a.text) ? a.text.join(" / ") : a.text, 60)}»`;
    case "handle_dialog":
      return "отвечает на диалог страницы";
    case "list_console_messages":
    case "get_console_message":
      return "читает консоль страницы";
    case "list_network_requests":
    case "get_network_request":
      return "читает сетевые запросы страницы";
    case "resize_page":
      return `размер окна ${Number(a.width) || "?"}×${Number(a.height) || "?"}`;
    case "emulate":
      return "эмуляция устройства или сети";
    case "lighthouse_audit":
      return "аудит Lighthouse";
    default:
      return /^performance_/.test(tool) ? "замер производительности" : tool;
  }
}

/** Строка для ленты и страницы запуска: что агент делает в браузере и на каком сайте. */
export function browserLine(name: string, input: Record<string, unknown> | undefined, pages: Pages = NO_PAGES): string {
  const tool = short(name);
  const line = actionLine(tool, input ?? {});
  const url = tool === "navigate_page" || tool === "new_page" ? undefined : selectedUrl(pages);
  const site = url ? hostOf(url) : null;
  return site ? `${line} · ${site}` : line;
}

/** Адрес выбранной вкладки для подписи скриншота в ленте. */
export const pageOf = selectedUrl;
