// HTTP ядра: кто может спрашивать, тело запроса, таблица маршрутов, ответ и отказ. Сами маршруты — в core/routes/,
// собирает их core/main.ts. Здесь одно место, где проверяются Host, Origin и заголовок x-jarvis, и всё это — до маршрута:
// обработчик, до которого дошёл запрос, о допуске не думает.
import fs from "node:fs";
import fsp from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fail, failCode } from "./errors.ts";
import { PORT } from "./paths.ts";
import { maskDeep } from "./redact.ts";

// Только порт самого ядра и dev-сервера Vite (4781): иначе любой локальный vite --port N проксировал бы /api в живое ядро.
const HOST_OK = new RegExp(String.raw`^(127\.0\.0\.1|localhost):(${PORT}|4781)$`, "i");
const ORIGIN_OK = new RegExp(String.raw`^http://(127\.0\.0\.1|localhost):(${PORT}|4781)$`, "i");

export const KB = 1024;
export const MB = 1024 * KB;

/** Запрос, прошедший проверки. */
export interface Call {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** Скобки из образца адреса по порядку; незанятая — пустая строка. */
  at: [string, string];
  /** Тело: разобранный JSON-объект. Значения в нём — что прислали, проверяет их обработчик. */
  b: Record<string, unknown>;
}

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

/** Таблица маршрутов: допуск, тело, обработчик. Ответ ещё не отправлен и не замаскирован — это делает server. */
export function api(routes: readonly Route[]): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<Reply> {
  const table = routes.map((r) => ({ r, re: new RegExp(`^${r.path}$`) }));
  return async (req, res, url) => {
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
    const b = hit.r.body === "raw" || method === "GET" || method === "DELETE" ? {} : await readBody(req, hit.r.body);
    const out = await hit.r.run({ req, res, url, at: [hit.m[1] ?? "", hit.m[2] ?? ""], b });
    return out instanceof Reply ? out : new Reply(200, out);
  };
}

/** Тело запроса: только JSON-объект и не больше предела. POST запускает агентов и тратит лимит. */
async function readBody(req: IncomingMessage, limit = 64 * KB): Promise<Record<string, unknown>> {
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

function json(res: ServerResponse, code: number, body: unknown) {
  // История сессий (снимок, лента, итоги) может содержать значение ключа из транскрипта исполнителя
  const s = JSON.stringify(maskDeep(body));
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(s);
}

/** Ошибка → ответ. Код и слова — у отказа (core/errors.ts); остальное — сбой ядра: подробности только в журнале. */
function refusal(e: unknown, p: string): Reply {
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

/** Обработчик сервера: Host и Origin, затем /api по таблице или файлы панели. */
export function server(routes: readonly Route[], webDist: string): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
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
      const url = new URL(p, `http://${req.headers.host}`);
      p = url.pathname;
      if (!p.startsWith("/api/")) return await serveStatic(res, p, webDist);
      out = await answer(req, res, url);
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

async function serveStatic(res: ServerResponse, urlPath: string, webDist: string) {
  const rel = decodeURIComponent(urlPath).replace(/^\/+/, "");
  let file = path.join(webDist, rel);
  if (!file.startsWith(webDist) || !rel || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(webDist, "index.html");
  try {
    const body = await fsp.readFile(file);
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
      "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.end(body);
  } catch {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    res.end("Интерфейс не собран: выполни `npm run build` в Jarvis/app или открой dev-сервер.");
  }
}
