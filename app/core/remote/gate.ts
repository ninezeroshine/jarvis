// Внешний слушатель: кто вошёл, что ему можно и чем кончается отзыв. Домашний допуск — core/http.ts, он от этого не зависит.
// Без сессии отвечают только страница входа и /auth/…: всё остальное даёт один и тот же отказ, до маршрутов дело не доходит.
// X-Forwarded-* и адрес клиента здесь ничего не решают. Правила — docs/boundaries/remote.md.
import fsp from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fail } from "../errors.ts";
import { KB, Reply, api, json, readBody, refusal, serveStatic, type Call, type Route } from "../http.ts";
import { panelCsp } from "../view-rules.ts";
import { COOKIE, type Entry, type Login } from "./login.ts";

export interface GateDeps {
  /** Адрес панели в интернете со схемой: Host и Origin сверяются с ним целиком. */
  origin: string;
  login: Login;
  routes: readonly Route[];
  webDist: string;
  /** Чья страница в рамке просмотра: id сессии, которой выдан билет (Viewer.awayHolder). */
  holder: (ticket: string) => string | null;
  /** Сколько ждать тело до входа, мс: в проверках меньше. */
  authMs?: number;
}

export interface Gate {
  answer: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** Эти сессии кончились или заперты: их открытые ответы (поток событий, видео, файлы) рвутся сразу. */
  cut: (sessions: readonly string[]) => void;
}

/** До входа тело не больше этого и приходит не дольше. */
const AUTH_BODY = 8 * KB, AUTH_MS = 5e3;
/** Запросов входа разом. */
const AUTH_MAX = 64;

const PAGE_DIR = path.join(import.meta.dirname, "page");
const FONTS = path.join(import.meta.dirname, "../../node_modules/@fontsource-variable/geist/files");
const PAGE: Record<string, [file: string, type: string]> = {
  "/auth/": [path.join(PAGE_DIR, "login.html"), "text/html; charset=utf-8"],
  "/auth/login.js": [path.join(PAGE_DIR, "login.js"), "text/javascript; charset=utf-8"],
  "/auth/login.css": [path.join(PAGE_DIR, "login.css"), "text/css; charset=utf-8"],
  "/auth/latin.woff2": [path.join(FONTS, "geist-latin-wght-normal.woff2"), "font/woff2"],
  "/auth/cyrillic.woff2": [path.join(FONTS, "geist-cyrillic-wght-normal.woff2"), "font/woff2"],
  // Значок на экране «Домой» и в уведомлении: телефон берёт их без cookie и под замком
  "/auth/manifest.json": [path.join(PAGE_DIR, "manifest.json"), "application/manifest+json"],
  ...Object.fromEntries(["icon-192.png", "icon-512.png", "icon-full.png", "badge.png"].map((f) => [`/auth/${f}`, [path.join(PAGE_DIR, f), "image/png"]])),
};
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

/**
 * Ответ тому, кто не внутри, по состоянию входа и один на все адреса. Кончился — 401: панель стирает свои данные. Ждёт или
 * заперт — 423 с состоянием: вход ещё откроется, поэтому черновики в браузере остаются.
 */
const SHUT = {
  out: new Reply(401, { error: "Нужен вход" }),
  waits: new Reply(423, { error: "Нажми «Это я» на домашнем компьютере", state: "waits" }),
  locked: new Reply(423, { error: "Вход заперт: подтверди отпечатком или Face ID", state: "locked" }),
} satisfies Record<Exclude<Entry["state"], "in">, Reply>;
const FORGET = `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
/** Вход кончился этим ответом: браузер забывает cookie, а черновики и картинки ленты не остаются в чужих руках и там, где страница уже закрыта. */
const forget = (res: ServerResponse) => (res.setHeader("set-cookie", FORGET), res.setHeader("clear-site-data", '"cache", "storage"'));

export function gate(d: GateDeps): Gate {
  const { login, origin } = d;
  const host = new URL(origin).host;
  const run = api(d.routes);
  /** Ответы, которые ещё идут, по сессиям. */
  const open = new Map<string, Map<ServerResponse, string>>();
  let entering = 0;

  const track = (session: string, p: string, res: ServerResponse) => {
    const mine = open.get(session) ?? new Map<ServerResponse, string>();
    open.set(session, mine.set(res, p));
    res.once("close", () => {
      mine.delete(res);
      if (!mine.size && open.get(session) === mine) open.delete(session);
    });
  };

  /** Отказ до входа: всегда один и тот же, что бы ни спрашивали. Тело не дочитывается, соединение закрывается. */
  const stranger = (req: IncomingMessage, res: ServerResponse, state: keyof typeof SHUT = "out") => {
    if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0)) res.setHeader("connection", "close");
    json(res, SHUT[state].code, SHUT[state].body);
  };

  const enter = async (req: IncomingMessage, res: ServerResponse, p: string): Promise<unknown> => {
    const { headers } = req;
    if (headers.origin !== origin || (headers["sec-fetch-site"] ?? "same-origin") !== "same-origin") throw fail("Вход открывается только со своей страницы", 403);
    const slow = setTimeout(() => req.destroy(), d.authMs ?? AUTH_MS);
    const b = await readBody(req, AUTH_BODY).finally(() => clearTimeout(slow));
    const letIn = (cookies: string[]) => (res.setHeader("set-cookie", cookies), { ok: true });
    switch (p) {
      case "/auth/passkey/options": return login.passkeyOptions();
      case "/auth/passkey": return letIn(await login.passkey(b, headers.cookie));
      case "/auth/register/options": return login.registerOptions(b);
      case "/auth/register": return letIn(await login.register(b, headers.cookie));
      case "/auth/password": return letIn(await login.password(b, headers.cookie));
      case "/auth/logout": {
        forget(res);
        login.logout(headers.cookie);
        return { ok: true };
      }
      case "/auth/unlock/options": return login.unlockOptions(headers.cookie);
      case "/auth/unlock": return login.unlock(b, headers.cookie).then(() => ({ ok: true }));
      // Отметка касания живёт среди адресов входа, а не под /api: запрос панели час не продлевает ни один
      case "/auth/touch": {
        const at = login.touch(headers.cookie);
        return at === "in" ? { ok: true } : SHUT[at];
      }
    }
  };
  const ENTER = new Set([
    "/auth/passkey/options", "/auth/passkey", "/auth/register/options", "/auth/register", "/auth/password", "/auth/logout", "/auth/unlock/options", "/auth/unlock", "/auth/touch",
  ]);

  const auth = async (req: IncomingMessage, res: ServerResponse, p: string): Promise<void> => {
    if (req.method === "GET" && p === "/auth/state") {
      const e = login.entry(req.headers.cookie);
      return json(res, 200, { in: e.state === "in", state: e.state, ...(e.state === "waits" ? { name: e.device.name } : e.state === "locked" && !e.session.device ? { by: "password" } : {}) });
    }
    const page = PAGE[p];
    if (req.method === "GET" && page) {
      const body = await fsp.readFile(page[0]).catch(() => null);
      if (!body) return json(res, 404, { error: "Файла страницы входа нет" });
      res.writeHead(200, { "content-type": page[1], "cache-control": "no-cache", "content-security-policy": PAGE_CSP });
      return void res.end(body);
    }
    if (req.method !== "POST" || !ENTER.has(p)) return stranger(req, res);
    if (entering >= AUTH_MAX) return res.setHeader("connection", "close"), json(res, 503, { error: "Слишком много запросов сразу: подожди минуту" });
    entering++;
    let out: Reply;
    try {
      const got = await enter(req, res, p);
      out = got instanceof Reply ? got : new Reply(200, got);
    } catch (e) {
      out = refusal(e, p);
      res.setHeader("connection", "close");
    } finally {
      entering--;
    }
    if (!res.destroyed) json(res, out.code, out.body);
  };

  /** Последнее слово перед обработчиком: сессию могли отозвать или запереть, пока читалось тело. */
  const pass = (session: string, byTicket: boolean) => async (r: Route, c: Call): Promise<Reply | null> => {
    const at = login.at(session);
    if (at !== "in") return SHUT[at];
    if ((r.away === "ticket") !== byTicket) return SHUT.out;
    const away = typeof r.away === "function" ? r.away(c) : r.away;
    return away === "confirm" ? login.confirm(c) : null;
  };

  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("strict-transport-security", "max-age=31536000");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "same-origin");
    const { headers } = req, method = req.method ?? "GET";
    const url = URL.parse(req.url ?? "/", origin);
    if (headers.host?.toLowerCase() !== host || !url || url.origin !== origin) return stranger(req, res);
    const p = url.pathname;
    if (p.startsWith("/auth/")) return auth(req, res, p);
    // Адрес набрали руками без черты на конце
    if (method === "GET" && p === "/auth") return void res.writeHead(302, { location: "/auth/", "cache-control": "no-store" }).end();

    // Страница в рамке просмотра cookie входа не несёт (у рамки нет своего источника). Её пускает билет, пока открыта сессия,
    // которой он выдан; вместе с билетом нужна его собственная cookie, её сверяет сам просмотрщик (page в core/viewer.ts)
    const ticket = method === "GET" ? /^\/api\/files\/site\/([a-f0-9]{32})\//.exec(p)?.[1] : undefined;
    const entry = ticket ? null : login.entry(headers.cookie), held = ticket ? (d.holder(ticket) ?? "") : "";
    const state = entry?.state ?? login.at(held);
    if (state !== "in") {
      if (method === "GET" && p === "/") return void res.writeHead(302, { location: "/auth/", "cache-control": "no-store" }).end();
      return stranger(req, res, state);
    }
    const x = entry?.state === "in" ? entry.session : null, session = x?.id ?? held;
    const mark = x && login.markLive(x, headers.cookie);
    if (mark) res.setHeader("set-cookie", mark);
    track(session, p, res);

    let out: Reply;
    try {
      if (!ticket) {
        // Соседний поддомен для браузера «тот же сайт», cookie он бы донёс: поэтому только свой источник. Открыть саму панель можно и по ссылке
        const from = headers["sec-fetch-site"], page = method === "GET" && !p.startsWith("/api/") && headers["sec-fetch-mode"] === "navigate";
        if ((headers.origin ?? (method === "GET" ? origin : "")) !== origin || (from && from !== "same-origin" && !page)) throw fail("Запрос не со страницы панели", 403);
      }
      if (!p.startsWith("/api/")) {
        if (method !== "GET") throw fail("Метод не поддерживается", 405);
        return await serveStatic(res, p, d.webDist, panelCsp(origin), true);
      }
      out = await run(req, res, url, { from: "away", session, origin, pass: pass(session, !!ticket) });
    } catch (e) {
      if (res.headersSent) return void res.destroy();
      out = refusal(e, p);
    }
    if (res.headersSent || res.destroyed) return;
    req.resume();
    // «Выключить», «Выйти везде» и отключение своего же устройства кончают и этот вход
    if (!ticket && login.at(session) === "out") forget(res);
    json(res, out.code, out.body);
  };

  return {
    answer,
    cut(sessions) {
      for (const id of sessions) {
        const locked = login.at(id) === "locked";
        for (const [res, p] of [...(open.get(id) ?? [])]) {
          // Ответ на сам отзыв ещё должен дойти; он короткий, а начатых ответов под /api/remote не бывает. У запертого
          // договаривает и начатое действие: без ответа панель сочла бы его невыполненным
          if (p.startsWith("/api/remote") || (locked && res.req.method !== "GET")) continue;
          res.destroy();
        }
      }
    },
  };
}
