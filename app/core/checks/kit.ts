// Общие заготовки самопроверок ядра: счётчик проверок, подменённые SDK, папка проекта, реплики модели.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { Control } from "../control.ts";
import { guardedMessage } from "../admission.ts";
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

const HOME = "JARVIS_CHECK_HOME";
/** Подменённая домашняя папка темы; нет — тема ещё не в своём процессе. */
export const ownHome = () => process.env[HOME];
/**
 * Тема своим процессом в пустой домашней папке: core/paths.ts считает пути от неё при загрузке, настоящая папка владельца в
 * проверку не попадает. Строки пройденных проверок повторяются здесь. env — что ещё подменить, по пути этой папки.
 */
export function inOwnHome(topic: string, env: (home: string) => NodeJS.ProcessEnv = () => ({})): void {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-home-")));
  // Рядом с домашней папкой бывают чужие, как в C:\Users
  const home = path.join(base, "me"), temp = path.join(home, "AppData", "Local", "Temp");
  fs.mkdirSync(temp, { recursive: true });
  try {
    const r = spawnSync(process.execPath, [path.join(CORE_DIR, "check.ts"), topic], {
      env: { ...process.env, USERPROFILE: home, HOME: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), TEMP: temp, TMP: temp, TMPDIR: temp, OneDrive: undefined, [HOME]: home, ...env(home) },
      encoding: "utf8", windowsHide: true, timeout: 120e3,
    });
    if (r.status !== 0) throw new Error(`${r.stdout}\n${r.stderr}`);
    for (const l of r.stdout.split(/\r?\n/)) if (l.startsWith("  ✓ ")) ok(l.slice(4), () => undefined);
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// ---------- Управление: протокол запусков на подменённом query, без модели ----------

export const tick = () => new Promise((r) => setTimeout(r, 5));
/** Дождаться события вместо счёта тактов: на занятой машине такта может не хватить. Не дождались — упадёт сама проверка. */
export async function until(done: () => boolean, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await tick();
}

export function code(fn: () => unknown) {
  try { fn(); return 0; }
  catch (e) { return (e as { code?: number }).code; }
}

function messages() {
  const queue: unknown[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  async function* read() {
    for (;;) {
      while (queue.length) {
        const m = queue.shift() as { crash?: string } | undefined;
        if (typeof m?.crash === "string") throw new Error(m.crash);
        yield m;
      }
      if (done) return;
      await new Promise<void>(r => (wake = r));
      wake = null;
    }
  }
  return { it: read(), push: (m: unknown) => { queue.push(m); wake?.(); }, end: () => { done = true; wake?.(); } };
}

export function engineInbox() {
  const { it, end, push } = messages();
  return {
    it, close: end,
    push: (content: unknown, uuid?: string, guard?: (pct?: number) => string | null) =>
      push(guardedMessage({ type: "user", message: { role: "user", content }, uuid } as Parameters<typeof guardedMessage>[0], guard)),
  };
}

export function watchEngine(session: AsyncIterable<unknown>) {
  const got: any[] = [];
  void (async () => {
    try {
      for await (const m of session) got.push(m);
      got.push({ type: "closed" });
    } catch (e) {
      got.push({ type: "thrown", message: (e as Error).message });
    }
  })();
  return { got, of: (type: string) => got.filter(m => m.type === type) };
}

/**
 * Вызов в канал инструментов ядра так, как его шлёт мост (engines/bridge.mjs): server — запись сервера ядра из
 * session/new программы (env — канал и ключ). Ответ ядра как есть.
 */
export function bridgeAsk(server: { env: { name: string; value: string }[] }, op: "list" | "call", extra: Record<string, unknown> = {}, token?: string): Promise<any> {
  const env = Object.fromEntries(server.env.map((e) => [e.name, e.value]));
  return pipeAsk(env.ENGINE_TOOLS_PIPE!, token ?? env.ENGINE_TOOLS_TOKEN!, { op, ...extra });
}

export function pipeAsk(pipe: string, token: string, request: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(pipe);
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
    sock.write(`${JSON.stringify({ id: 1, token, ...request })}\n`);
  });
}
export function fakeSdk() {
  const ctl = { push: (_m: unknown) => {}, end: () => {}, options: null as any, modes: [] as string[], prompts: [] as string[] };
  const q = (p: { prompt: AsyncIterable<any>; options: any }) => {
    ctl.options = p.options;
    const { it, push, end } = messages();
    Object.assign(ctl, { push, end });
    void (async () => {
      for await (const m of p.prompt) ctl.prompts.push(String(m.message.content));
    })();
    return Object.assign(it, { interrupt: async () => undefined, close: () => undefined, setPermissionMode: async (m: string) => void ctl.modes.push(m) }) as any;
  };
  return { q, ctl };
}

export const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-proj-"));
export const fakeProjects = [{ id: "doc:demo", name: "Demo", path: projDir }] as any[];
/** Заглушки для стендов, где не нужны снимок, поиск, сборка страниц и внешний учёт лимита. */
export const emptyServices = {
  liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
};

export function makeControl() {
  const sdk = fakeSdk();
  const events: { type: string; payload: any }[] = [];
  const c = new Control({
    emit: (type, payload) => void events.push({ type, payload }),
    projects: () => fakeProjects,
    ...emptyServices,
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
  /** UUID сообщений хода по порядку: следующий итог тестового движка (endTurn) назовёт их прочитанными. */
  attempts: string[];
  /** Содержимое сообщений как ушло в SDK: строка или блоки. */
  contents: unknown[];
  /** Метки происхождения сообщений: «human», «synthetic» (служебное) или пусто — ни той, ни другой. */
  stamps: string[];
  models: (string | undefined)[];
  /** Что ушло в слой настроек сессии (applyFlagSettings): смена уровня мышления на лету. */
  flags: unknown[];
  /** Что ядро остановило у программы: «interrupt» — ход, иначе номер фоновой задачи (stopTask). */
  halted: string[];
  /** Ядро сняло процесс (Query.close). Подменённый процесс после этого ещё может прислать события — как настоящий. */
  closed: boolean;
  push: (m: unknown) => void;
  end: () => void;
}
export function multiSdk() {
  const sessions: FakeSession[] = [];
  const q = (p: { prompt: AsyncIterable<any>; options: any }) => {
    const { it, push, end } = messages();
    const s: FakeSession = {
      options: p.options,
      prompts: [],
      attempts: [],
      contents: [],
      stamps: [],
      models: [],
      flags: [],
      halted: [],
      closed: false,
      push, end,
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
    return Object.assign(it, {
      interrupt: async () => void s.halted.push("interrupt"),
      stopTask: async (id: string) => void s.halted.push(id),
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

/**
 * Стенд разговоров на настоящих файлах памяти: проект P, «От тебя» в agent/TASKS.md, помощники и ящик отчётов на диске.
 * again — ядро перезапустилось: новое ядро на тех же файлах со снимками всех прежних запусков.
 */
export function desk(root: string, over: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(root, "desk-"));
  const [proj, agentDir] = [path.join(dir, "p"), path.join(dir, "agent")];
  for (const d of [proj, agentDir]) fs.mkdirSync(d);
  const tasks = path.join(agentDir, "TASKS.md");
  fs.writeFileSync(tasks, "# Задачи\n\n## Сейчас\n\n## Жду\n\n## Потом\n");
  const { sessions, q } = multiSdk();
  const settings = fakeSettings({ autoChainLimit: 10 }) as any;
  const notices: { title: string; detail?: string }[] = [];
  const cores: Control[] = [];
  const boot = (saved: unknown[] = []) => {
    const c = new Control({
      emit: () => undefined, projects: () => [{ id: "doc:p", name: "P", path: proj, kind: "documents", status: "active" }] as any[], ...emptyServices, settings: () => settings, onNotice: (n: any) => void notices.push(n),
      query: q, persist: false, reportGapMs: 0, agentDir, leadsFile: path.join(dir, "leads.json"), outboxFile: path.join(dir, "box.json"), resumePauseMs: 25, retryPauseMs: 25, bgWaitMs: 40, bgGraceMs: 20, ...over,
    } as any);
    tidiedToday(c);
    cores.push(c);
    if (saved.length) c.restoreAll(saved as any);
    return c;
  };
  /** Сессия, которой ушли эти слова: поднята и готова к ходу. */
  const session = async (words: string, from = 0): Promise<FakeSession> => {
    const find = () => sessions.slice(from).find((s) => JSON.stringify(s.contents).includes(words));
    await until(() => !!find());
    if (!find()) throw new Error(`слова «${words}» не ушли ни в одну сессию`);
    init(find()!, `s-${sessions.indexOf(find()!)}`);
    await tick();
    return find()!;
  };
  /** Ход Джарвиса с ответом. */
  const talk = async (c: Control, words: string, answer = "Принял.") => {
    c.sendJarvis(words);
    const s = await session(words);
    reply(s, say(answer));
    await endTurn(s);
    return s;
  };
  /** Исполнитель в работе: ход начат и не кончен. */
  const work = async (c: Control, task: string, more: Record<string, unknown> = {}) => {
    const r = c.startWorker({ projectId: "doc:p", task, model: "claude-opus-5-5", mode: "acceptEdits", role: "work", parentRunId: c.jarvis().id, ...more } as any);
    return { r, s: await session(task) };
  };
  const again = (c: Control) => {
    const saved = [...c.runs.values()].map(snap);
    c.shutdown?.();
    return boot(saved);
  };
  const stop = async () => {
    for (const c of cores) for (const r of c.runs.values()) r.stop();
    await tick();
  };
  return { boot, sessions, settings, notices, proj, agentDir, tasks, session, talk, work, again, stop };
}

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
