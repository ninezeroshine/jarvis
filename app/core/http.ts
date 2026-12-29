// HTTP ядра: кто может спрашивать, тело запроса, таблица маршрутов, ответ и отказ. Сами маршруты — в core/routes/,
// собирает их core/main.ts. Здесь одно место, где проверяются Host, Origin и заголовок x-jarvis, и всё это — до маршрута:
// обработчик, до которого дошёл запрос, о допуске не думает.
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { DependenciesStuck } from "./dependencies.ts";
import { fail, failCode } from "./errors.ts";
import { PORT } from "./paths.ts";
import { maskDeep } from "./redact.ts";
import { panelCsp } from "./view-rules.ts";

// Только порт самого ядра и dev-сервера Vite (4781): иначе любой локальный vite --port N проксировал бы /api в живое ядро.
const HOST_OK = new RegExp(String.raw`^(127\.0\.0\.1|localhost):(${PORT}|4781)$`, "i");
const ORIGIN_OK = new RegExp(String.raw`^http://(127\.0\.0\.1|localhost):(${PORT}|4781)$`, "i");

export const KB = 1024;
export const MB = 1024 * KB;

/** Откуда запрос: с домашнего компьютера или через вход издалека (core/remote/). Решает слушатель, а не заголовки. */
export type From = "home" | "away";

/** Кто спрашивает. Издалека — ещё и pass: последнее слово входа перед обработчиком (права маршрута, подтверждение). */
export type Visitor =
  | { from: "home"; session: null; origin: string }
  | { from: "away"; session: string; origin: string; pass: (r: Route, c: Call) => Promise<Reply | null> };

/** Запрос, прошедший проверки. */
export interface Call {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** Скобки из образца адреса по порядку; незанятая — пустая строка. */
  at: [string, string];
  /** Тело: разобранный JSON-объект. Значения в нём — что прислали, проверяет их обработчик. */
  b: Record<string, unknown>;
  from: From;
  /** Сессия входа издалека; у домашней панели — null. */
  session: string | null;
  /** Адрес самого ядра, на который пришли, вместе со схемой. */
  origin: string;
}

/** Что издалека: open — как дома; confirm — после отпечатка или Face ID на это самое действие. */
export type Away = "open" | "confirm";

export interface Route {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** Адрес целиком: регулярное выражение без ^ и $. */
  path: string;
  /**
   * Кому отвечать без заголовка x-jarvis. Не названо — никому: простая форма и ссылка с чужого сайта такой заголовок не
   * пошлют, а запись, трата лимита и чтение кода, ключей и вложений — действия владельца. open — чтение для самой
   * панели, прошедшее Host и Origin. page — ещё и <img src> со страницы панели: sec-fetch-site ставит сам браузер.
   */
  need?: "open" | "page";
  /**
   * Можно ли издалека (docs/boundaries/remote.md). Не названо — нельзя: 403 до тела. Функция решает по запросу, её отказ —
   * исключение. ticket — страница в рамке просмотрщика: вместо входа её пускает билет в адресе.
   */
  away?: Away | "ticket" | ((c: Call) => Away);
  /** Предел JSON-тела, если 64 КБ мало. raw — тело читает сам обработчик, или его нет. */
  body?: number | "raw";
  /** Значение — тело ответа 200, Reply — ответ со своим кодом, исключение — отказ. Ответил сам (поток, файл) — ничего. */
  run: (c: Call) => unknown;
}

/** Ответ со своим кодом: отказ, к которому панели нужны ещё и данные. Обычный отказ — исключение fail. */
export class Reply {
  readonly code: number;
  readonly body: unknown;
  constructor(code: number, body: unknown) {
    this.code = code;
    this.body = body;
  }
}

/** Отказ издалека: маршрут не назван открытым. */
export const HOME_ONLY = "Это доступно только с домашнего компьютера";

/** Таблица маршрутов: допуск, тело, обработчик. Ответ ещё не отправлен и не замаскирован — это делает server. */
export function api(routes: readonly Route[]): (req: IncomingMessage, res: ServerResponse, url: URL, who?: Visitor) => Promise<Reply> {
  const table = routes.map((r) => ({ r, re: new RegExp(`^${r.path}$`) }));
  return async (req, res, url, who = { from: "home", session: null, origin: url.origin }) => {
    const method = req.method ?? "GET";
    const here = table.flatMap(({ r, re }) => {
      const m = re.exec(url.pathname);
      return m ? [{ r, m }] : [];
    });
    const hit = here.find(({ r }) => r.method === method);
    if (req.headers["x-jarvis"] !== "1") {
      if (hit?.r.need === "page") {
        if (req.headers["sec-fetch-site"] !== "same-origin") throw fail("Вложения открываются только из панели Jarvis", 403);
      } else if (hit ? hit.r.need !== "open" : method !== "GET") throw fail("Нет заголовка x-jarvis", 403);
    }
    if (!hit) throw here.length ? fail("Метод не поддерживается", 405) : fail("Нет такого адреса", 404);
    if (who.from === "away" && !hit.r.away) throw fail(HOME_ONLY, 403);
    const b = hit.r.body === "raw" || method === "GET" || method === "DELETE" ? {} : await readBody(req, hit.r.body);
    const c: Call = { req, res, url, at: [hit.m[1] ?? "", hit.m[2] ?? ""], b, from: who.from, session: who.session, origin: who.origin };
    const stop = who.from === "away" ? await who.pass(hit.r, c) : null;
    if (stop) return stop;
    const out = await hit.r.run(c);
    return out instanceof Reply ? out : new Reply(200, out);
  };
}

/** Тело запроса: только JSON-объект и не больше предела. POST запускает агентов и тратит лимит. */
export async function readBody(req: IncomingMessage, limit = 64 * KB): Promise<Record<string, unknown>> {
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) throw fail("Нужен JSON", 415);
  let size = 0;
  const chunks: Buffer[] = [];
  // Без destroyOnReturn: false отказ посреди тела рвёт соединение, и панель вместо причины видит сбой сети
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    size += (c as Buffer).length;
    if (size > limit) throw fail(`Запрос больше ${Math.round(limit / KB)} КБ. Длинный текст приложи файлом или вставь в поле — он станет вложением.`, 413);
    chunks.push(c as Buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    // Текст ошибки JSON.parse содержит кусок тела, а в теле /api/keys бывает значение ключа
    throw fail("Тело запроса — не JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw fail("Ожидался объект");
  return parsed as Record<string, unknown>;
}

/** Строка из тела запроса не длиннее max; не строка — пустая. */
export const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

/** Идентификаторы вложений из тела запроса; проверяет их уже Control вместе с лимитами сообщения. */
export const idList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 20) : []);

export function json(res: ServerResponse, code: number, body: unknown) {
  // История сессий (снимок, лента, итоги) может содержать значение ключа из транскрипта исполнителя
  const s = JSON.stringify(maskDeep(body));
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(s);
}

/** Кусок файла из заголовка Range; null — заголовка нет или он не наш (несколько кусков), "bad" — за концом файла. */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | "bad" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : "bad";
}

/** То же самое уже лежит у браузера (If-None-Match): ответ 304 без тела. */
export function unchanged(req: IncomingMessage, res: ServerResponse, etag: string, headers: Record<string, string>): boolean {
  const known = String(req.headers["if-none-match"] ?? "").split(",").map((t) => t.trim().replace(/^W\//, ""));
  if (!known.includes(etag)) return false;
  const { "content-disposition": _name, "content-type": _type, ...rest } = headers;
  res.writeHead(304, { ...rest, etag }).end();
  return true;
}

/**
 * Отдать файл потоком, целиком или куском: без Range видео в панели не перематывается. Клиент ушёл — файл закрывается.
 * Метка файла (ETag) — размер и время правки: повторное открытие байтов не качает, а куски старого и нового файла не смешиваются.
 */
export async function sendFile(req: IncomingMessage, res: ServerResponse, file: string, headers: Record<string, string>): Promise<void> {
  // Файл открывается до заголовков: занятый или исчезнувший — отказ словами, а не оборванный ответ
  const h = await fsp.open(file, "r");
  const { size, mtimeMs } = await h.stat();
  const etag = `"${size.toString(36)}-${Math.round(mtimeMs * 1000).toString(36)}"`;
  if (unchanged(req, res, etag, headers)) return void (await h.close());
  const since = req.headers["if-range"];
  const range = since === undefined || since === etag ? byteRange(req.headers.range, size) : null;
  if (range === "bad") return void (res.writeHead(416, { "content-range": `bytes */${size}` }).end(), await h.close());
  const { start, end } = range ?? { start: 0, end: size - 1 };
  res.writeHead(range ? 206 : 200, { ...headers, etag, "accept-ranges": "bytes", "content-length": String(end - start + 1), ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}) });
  if (!size) return void (res.end(), await h.close());
  await pipeline(h.createReadStream({ start, end }), res).catch(() => res.destroy());
}

/** Ошибка → ответ. Код и слова — у отказа (core/errors.ts); остальное — сбой ядра: подробности только в журнале. */
export function refusal(e: unknown, p: string): Reply {
  const code = failCode(e);
  const said = e instanceof Error ? e.message : "";
  if (code) return new Reply(code, { error: said });
  // Адрес с испорченным %-кодом или без пути — ошибка запроса, а не ядра
  if (e instanceof URIError || (e as { code?: unknown } | null)?.code === "ERR_INVALID_URL") return new Reply(400, { error: "Неверный адрес" });
  console.error("[http]", p, e);
  return new Reply(500, { error: "Внутренний сбой: подробности в логе ядра (значок Jarvis у часов → «Открыть лог ядра»)" });
}

/**
 * Занять порт, когда отвечать ещё нечем: запросы ждут, пока вызывающий не отдаст обработчик в serve. Порт занят другим
 * процессом — исключение.
 */
export async function hold(port: number, host: string): Promise<{ http: http.Server; serve: (answer: ReturnType<typeof server>) => void }> {
  const ready = Promise.withResolvers<ReturnType<typeof server>>();
  const s = http.createServer(async (req, res) => {
    // Отказ, прошедший мимо обработки ошибок сервера, закрывает один запрос: необработанный завершил бы ядро со всеми запусками
    try {
      const answer = await ready.promise;
      // Не дождался и ушёл: поток событий такому не открывают — закрытие уже прошло, и подписчик остался бы навсегда
      if (!res.destroyed) await answer(req, res);
    } catch (e) {
      console.error("[http]", (e as Error)?.message ?? e);
      res.destroy();
    }
  });
  await new Promise<void>((done, no) => s.once("error", no).listen(port, host, done));
  return { http: s, serve: ready.resolve };
}

/**
 * Ядро не стартовало и само не исправится: вместо панели — страница с причиной и одной кнопкой. Допуск тот же, данных
 * владельца здесь нет. Процесс не выходит: иначе владелец увидел бы только «ядро остановилось», а перезапуск шёл бы по кругу.
 */
export function stuckServer(e: DependenciesStuck, tray: boolean, exit: (code: number) => void): ReturnType<typeof server> {
  // Нужны руки владельца — перезапуск привёл бы сюда же, поэтому кнопка закрывает Jarvis и освобождает порт установщику
  const managed = tray && !e.steps.length;
  const after = managed ? "Перезапускаю, страница обновится сама." : e.steps.length ? "Jarvis закрыт. Теперь выполни команду." : "Jarvis закрыт. Запусти его снова.";
  const script = `const b=document.querySelector("button"),s=document.querySelector("[role=status]");b.onclick=async()=>{b.disabled=true;s.textContent="${after}";try{await fetch("/api/system/restart",{method:"POST",headers:{"x-jarvis":"1","content-type":"application/json"},body:"{}"})}catch{}${managed ? "setTimeout(()=>location.reload(),5000)" : ""}}`;
  const text = (s: string) => s.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
  const todo = e.steps.length
    ? `${e.steps.map((s) => `<p>${text(s.text)}</p><pre>${text(s.command)}</pre>`).join("")}<p>Настройки, разговоры и память целы.</p>`
    : "<p>Закрой редакторы и терминалы, открытые в папке Jarvis, и нажми кнопку: он продолжит с этого места. Настройки и разговоры целы.</p>";
  const page = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Jarvis не запустился</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090a;color:#ececef;font:16px/1.55 system-ui,sans-serif}main{max-width:34rem;padding:2rem}h1{font-size:1.4rem;margin:0 0 .75rem}p{color:#b4b4bb;margin:0 0 1rem}pre{margin:0 0 1rem;padding:.7rem .9rem;border-radius:10px;background:#17171a;font:14px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;user-select:all}button{font:inherit;font-weight:600;padding:.6rem 1.1rem;border:0;border-radius:10px;background:#c6f25a;color:#111;cursor:pointer}button:disabled{opacity:.6}button:focus-visible{outline:2px solid #fff;outline-offset:3px}</style><main><h1>Jarvis не запустился</h1><p>${text(e.message)}</p>${todo}<button>${managed ? "Перезапустить Jarvis" : "Закрыть Jarvis"}</button><p role="status"></p></main><script>${script}</script></html>`;
  const csp = `default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'; base-uri 'none'; frame-ancestors 'none'`;
  const leave = (code: number) => {
    setTimeout(() => exit(code), 200);
    return { ok: true, managed };
  };
  const routes: Route[] = [
    { method: "POST", path: "/api/system/restart", run: () => leave(managed ? 42 : 0) },
    { method: "POST", path: "/api/system/shutdown", run: () => leave(0) },
  ];
  return server(routes, (res) => void res.writeHead(503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": csp }).end(page));
}

/** Обработчик сервера: Host и Origin, затем /api по таблице или файлы панели (либо одна страница вместо них). */
export function server(routes: readonly Route[], webDist: string | ((res: ServerResponse) => void)): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const answer = api(routes);
  return async (req, res) => {
    // Ядро отдаёт историю сессий, где бывают секреты. Чужие сайты не должны её читать:
    // принимаем только Host 127.0.0.1/localhost (защита от DNS rebinding), чужой Origin — отказ, CORS не ставим.
    if (!HOST_OK.test(req.headers.host ?? "")) return json(res, 403, { error: "host" });
    const origin = req.headers.origin;
    if (origin && !ORIGIN_OK.test(origin)) return json(res, 403, { error: "origin" });

    let p = req.url ?? "/";
    let out: Reply;
    try {
      const own = `http://${req.headers.host}`;
      const url = new URL(p, own);
      p = url.pathname;
      if (!p.startsWith("/api/")) return typeof webDist === "function" ? webDist(res) : await serveStatic(res, p, webDist, panelCsp(own));
      out = await answer(req, res, url, { from: "home", session: null, origin: own });
    } catch (e) {
      // Ответ уже начат: второй заголовок не послать, обрыв скажет браузеру, что тело неполное
      if (res.headersSent) {
        console.error("[http]", p, e);
        return void res.destroy();
      }
      out = refusal(e, p);
    }
    if (res.headersSent || res.destroyed) return;
    // Непрочитанное тело дочитывается впустую: иначе клиент, который его ещё шлёт, увидит обрыв вместо ответа
    req.resume();
    json(res, out.code, out.body);
  };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json",
};

/**
 * Что внешний слушатель добавляет в страницу панели: метку, по которой она знает, что открыта издалека (web/src/lib/away.ts), и
 * значок для экрана «Домой» — файлы лежат у страницы входа (core/remote/page/), дома их нет.
 */
const AWAY_MARK = '<meta name="jarvis-away" /><link rel="manifest" href="/auth/manifest.json" /><link rel="apple-touch-icon" href="/auth/icon-full.png" />';

/** Файл сборки панели; csp — правила её страницы; away — отдаёт внешний слушатель. */
export async function serveStatic(res: ServerResponse, urlPath: string, webDist: string, csp: string, away = false) {
  const rel = decodeURIComponent(urlPath).replace(/^\/+/, "");
  let file = path.join(webDist, rel);
  // Файла прошлой сборки уже нет: страница вместо скрипта ломала бы вкладку, а с вечным кэшем — и после обновления
  if (rel.startsWith("assets/") && !(file.startsWith(webDist) && fs.existsSync(file))) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    return void res.end("Этого файла в сборке уже нет: обнови страницу");
  }
  // С разделителем: рядом лежат папки с тем же началом имени (dist-next)
  if (!file.startsWith(webDist + path.sep) || !rel || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(webDist, "index.html");
  try {
    let body: Buffer | string = await fsp.readFile(file);
    if (away && file.endsWith(".html")) body = body.toString("utf8").replace("<title>", `${AWAY_MARK}<title>`);
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
      "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      ...(file.endsWith(".html") ? { "content-security-policy": csp } : {}),
    });
    res.end(body);
  } catch {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    res.end("Интерфейс не собран: выполни `npm run build` в Jarvis/app или открой dev-сервер.");
  }
}
