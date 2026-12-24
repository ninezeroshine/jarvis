// Общие заготовки самопроверок ядра: счётчик проверок, подменённые SDK, папка проекта, реплики модели.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { Control } from "../control.ts";
import { failCode } from "../errors.ts";
import { api, type Route } from "../http.ts";
import { autoRoles, type RoleId, type RolePick, type RolePicks } from "../roles.ts";
import { localDate } from "../schedule.ts";
import path from "node:path";
import { Readable, Writable } from "node:stream";

// Папка ядра: темы лежат в core/checks/, пути к файлам ядра считаются от неё.
export const CORE_DIR = path.resolve(import.meta.dirname, "..");

let n = 0;
export const count = () => n;
export const ok = (name: string, fn: () => void) => {
  fn();
  n++;
  console.log("  ✓", name);
};

// ---------- Управление: протокол запусков на подменённом query, без модели ----------

export const tick = () => new Promise((r) => setTimeout(r, 5));
/** Дождаться события вместо счёта тактов: на занятой машине такта может не хватить. Не дождались — упадёт сама проверка. */
export async function until(done: () => boolean, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await tick();
}

/**
 * Вызов в канал инструментов ядра так, как его шлёт мост (engines/bridge.mjs): server — запись сервера ядра из
 * session/new программы (env — канал и ключ). Ответ ядра как есть.
 */
export function bridgeAsk(server: { env: { name: string; value: string }[] }, op: "list" | "call", extra: Record<string, unknown> = {}, token?: string): Promise<any> {
  const env = Object.fromEntries(server.env.map((e) => [e.name, e.value]));
  return new Promise((resolve, reject) => {
    const sock = net.connect(env.ENGINE_TOOLS_PIPE!);
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (s: string) => {
      buf += s;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      sock.end();
      resolve(JSON.parse(buf.slice(0, i)));
    });
    sock.on("error", reject);
    sock.write(`${JSON.stringify({ id: 1, token: token ?? env.ENGINE_TOOLS_TOKEN, op, ...extra })}\n`);
  });
}
export function fakeSdk() {
  const ctl = { push: (_m: unknown) => {}, end: () => {}, options: null as any, modes: [] as string[], prompts: [] as string[] };
  const q = (p: { prompt: AsyncIterable<any>; options: any }) => {
    ctl.options = p.options;
    const queue: unknown[] = [];
    let wake: (() => void) | null = null;
    let done = false;
    ctl.push = (m) => (queue.push(m), wake?.());
    ctl.end = () => ((done = true), wake?.());
    void (async () => {
      for await (const m of p.prompt) ctl.prompts.push(String(m.message.content));
    })();
    const it = (async function* () {
      for (;;) {
        while (queue.length) yield queue.shift();
        if (done) return;
        await new Promise<void>((r) => (wake = r));
        wake = null;
      }
    })();
    return Object.assign(it, { interrupt: async () => undefined, close: () => undefined, setPermissionMode: async (m: string) => void ctl.modes.push(m) }) as any;
  };
  return { q, ctl };
}

export const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-proj-"));
export const fakeProjects = [{ id: "doc:demo", name: "Demo", path: projDir }] as any[];
export function makeControl() {
  const sdk = fakeSdk();
  const events: { type: string; payload: any }[] = [];
  const c = new Control({
    emit: (type, payload) => void events.push({ type, payload }),
    projects: () => fakeProjects,
    liveState: () => ({}),
    searchSessions: () => "",
    buildPages: async () => "",
    onRateLimit: () => undefined,
    query: sdk.q,
    persist: false, reportGapMs: 0,
  });
  return { c, sdk, events };
}

/**
 * Ядро с папкой памяти убирает её кодом с первым ходом дня (core/memory.ts) — по настоящей дате, и фикстура задач
 * «закрыто 2026-11-20» ушла бы в архив. Проверкам не про уборку день отмечается пройденным.
 */
export const tidiedToday = (c: Control) => void (c.tidy.tidyDay = localDate());

// Мульти-SDK: каждый вызов query — отдельная сессия в списке (Джарвис, исполнители, обход).
export interface FakeSession {
  options: any;
  prompts: string[];
  /** UUID входов с отчётами, которые следующий итог тестового движка подтвердит как разобранные. */
  attempts: string[];
  /** Содержимое сообщений как ушло в SDK: строка или блоки. */
  contents: unknown[];
  /** Метки происхождения сообщений: «human», «synthetic» (служебное) или пусто — ни той, ни другой. */
  stamps: string[];
  models: (string | undefined)[];
  /** Что ушло в слой настроек сессии (applyFlagSettings): смена уровня мышления на лету. */
  flags: unknown[];
  /** Ядро сняло процесс (Query.close). Подменённый процесс после этого ещё может прислать события — как настоящий. */
  closed: boolean;
  push: (m: unknown) => void;
  end: () => void;
}
export function multiSdk() {
  const sessions: FakeSession[] = [];
  const q = (p: { prompt: AsyncIterable<any>; options: any }) => {
    const queue: unknown[] = [];
    let wake: (() => void) | null = null;
    let done = false;
    const s: FakeSession = {
      options: p.options,
      prompts: [],
      attempts: [],
      contents: [],
      stamps: [],
      models: [],
      flags: [],
      closed: false,
      push: (m) => (queue.push(m), wake?.()),
      end: () => ((done = true), wake?.()),
    };
    sessions.push(s);
    void (async () => {
      for await (const m of p.prompt) {
        s.prompts.push(String(m.message.content));
        s.contents.push(m.message.content);
        s.stamps.push([m.origin?.kind, m.isSynthetic && "synthetic"].filter(Boolean).join("+"));
        if (m.uuid) s.attempts.push(m.uuid);
      }
    })();
    const it = (async function* () {
      for (;;) {
        while (queue.length) {
          const m = queue.shift() as { crash?: string } | undefined;
          // { crash: "текст" } — процесс Claude Code падает с этим текстом ошибки
          if (m && typeof m.crash === "string") throw new Error(m.crash);
          yield m;
        }
        if (done) return;
        await new Promise<void>((r) => (wake = r));
        wake = null;
      }
    })();
    return Object.assign(it, {
      interrupt: async () => undefined,
      close: () => void (s.closed = true),
      setPermissionMode: async () => undefined,
      setModel: async (m?: string) => void s.models.push(m),
      applyFlagSettings: async (x: unknown) => void s.flags.push(x),
      supportedModels: async () => [
        { value: "default", displayName: "По умолчанию", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
        { value: "claude-haiku-5-2", displayName: "Haiku 5.2", description: "быстрая", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
        { value: "claude-old-1", displayName: "Old 1", description: "без уровней мышления" },
      ],
    }) as any;
  };
  return { sessions, q };
}
// Реплики подменённой модели и доступ к инструментам Джарвиса для сценариев на мульти-SDK.
export const fakeMsg = { id: 0 };
export const say = (text: string) => ({ type: "text", text });
export const use = (id: string) => ({ type: "tool_use", id, name: "Read", input: { file_path: "C:\\a\\b.ts" } });
export const init = (s: FakeSession, id: string) => s.push({ type: "system", subtype: "init", session_id: id, apiKeySource: "none" });
export const reply = (s: FakeSession, ...content: unknown[]) => s.push({ type: "assistant", message: { id: `fm${++fakeMsg.id}`, content } });
export const endTurn = async (s: FakeSession) => {
  s.push({ type: "result", subtype: "success", duration_ms: 10, num_turns: 1, user_message_uuids: s.attempts.splice(0) });
  await tick();
};
export const words = (word: string, len: number) => `${word} `.repeat(Math.ceil(len / (word.length + 1))).slice(0, len).trim();
export const jarvisTools = (s: FakeSession) => s.options.mcpServers.jarvis.instance._registeredTools;
export const snap = (r: { snapshot(): unknown }) => JSON.parse(JSON.stringify(r.snapshot()));
/** Роли настроек: названное — выбор владельца, остальное — «авто». */
export const picks = (over: Partial<Record<RoleId, Partial<RolePick>>> = {}): RolePicks => {
  const out = autoRoles();
  for (const [id, p] of Object.entries(over)) Object.assign(out[id as RoleId], p);
  return out;
};
/** Один список резервов на все роли исполнителей: резерв запуска — его роли, а не вкладки ведущего. */
export const workSpare = (fallbacks: string[]) => ({ work: { fallbacks }, plan: { fallbacks }, inspect: { fallbacks } });
export const fakeSettings = (over: Record<string, unknown> = {}) =>
  ({ morning: { enabled: true, time: "09:00" }, lastMorning: null, mainEngine: "", setupDone: true, roles: picks({ lead: { model: "claude-opus-5-5" }, inspect: { model: "claude-haiku-5-5" } }), autonomy: "delegate", limitGuardPct: 85, jarvisAccess: "normal", normal: { autoApprove: true, servers: false, projectDeletes: false }, autoChainLimit: 2, projectStatus: {}, ...over }) as any;

/** Запрос через таблицу маршрутов (core/http.ts) без сокета: допуск, тело, обработчик. json — ответ до маскировки. */
export async function askRoutes(routes: Route[], method: string, target: string, headers: Record<string, string> = {}, body: Buffer[] = []) {
  const url = new URL(`http://127.0.0.1${target}`);
  const chunks: Buffer[] = [];
  const out = { code: 0, headers: {} as Record<string, string>, json: null as any, body: Buffer.alloc(0) };
  let raw = false;
  const res = Object.assign(new Writable({ write: (c, _e, cb) => (chunks.push(c), cb()) }), {
    writeHead: (c: number, h: Record<string, string>) => ((raw = true), (out.code = c), (out.headers = h)),
  });
  const done = new Promise<void>((r) => res.on("finish", r));
  try {
    const r = await api(routes)(Object.assign(Readable.from(body), { method, headers }) as any, res as any, url);
    if (raw) await done;
    else Object.assign(out, { code: r.code, json: JSON.parse(JSON.stringify(r.body ?? null)) });
  } catch (e) {
    const code = failCode(e);
    if (!code) throw e;
    Object.assign(out, { code, json: { error: (e as Error).message } });
  }
  out.body = Buffer.concat(chunks);
  return out;
}
