// Движок Claude Code: неизменённый Claude Code из Agent SDK на подписке владельца. Всё, что знает именно о нём, —
// здесь: какие имена моделей его, откуда список моделей и уровней, как сменить уровень мышления живому процессу.
// Окружение без ключей API и предохранитель apiKeySource остаются в runner.ts: их видит каждый запуск.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { query as sdkQuery, type Options, type Query, type SDKUserMessage, type SpawnOptions, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { cleanEnv, cliEnv, onPath } from "../env.ts";
import { paths } from "../paths.ts";
import type { Capture } from "../capabilities.ts";
import { EFFORTS, validEffort } from "../effort.ts";
import { deepMode, extraMode, levelModes } from "./modes.ts";
import { SignInError, signInText } from "./signin.ts";
import type { Tier } from "./tiers.ts";
import type { QuotaSignal, QuotaWindow } from "../quota.ts";
import type { Engine, EngineAsk, EngineEvent, EngineLive, EngineModel, EngineProcHooks, EngineSession, EngineStatus, LiveMethod } from "./types.ts";

/** Хвост stderr процесса, который дописывается к ошибке сессии: со своим порождением SDK его больше не собирает. */
const STDERR_TAIL = 4000;

/**
 * Порождение Claude Code ядром (Options.spawnClaudeCodeProcess) — как штатное у SDK: те же команда, аргументы, папка,
 * окружение и сигнал, без окна. Ради одного: PID корня дерева процессов запуска для учёта ресурсов (core/resources.ts).
 * stderr читается здесь (непрочитанная труба остановила бы процесс), его хвост уходит в текст ошибки сессии.
 */
export function spawnTracked(hooks: EngineProcHooks, tail: { text: string }): (o: SpawnOptions) => SpawnedProcess {
  return (o) => {
    const child = spawn(o.command, o.args, { cwd: o.cwd, env: o.env, signal: o.signal, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (s: string) => (tail.text = (tail.text + s).slice(-STDERR_TAIL)));
    child.stderr.on("error", () => undefined);
    const pid = child.pid;
    if (pid !== undefined) {
      hooks.spawned(pid);
      child.once("exit", () => hooks.exited(pid));
    }
    return child;
  };
}

export interface ClaudeDeps {
  /** Подмена Agent SDK в проверках: настоящий Claude Code из core/check.ts не запускается. */
  query?: (p: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;
  /** Окружение, в PATH которого ищется команда claude для входа. Подмена в проверках. */
  env?: () => Record<string, string>;
}

/** Подписка в словах для владельца. */
const SUBSCRIPTION = "Claude";
/** Вход делает сам Claude Code в терминале: Jarvis входа claude.ai у себя не заводит и токенов не касается (правила Anthropic). */
const SETUP = { install: "npm install -g @anthropic-ai/claude-code", login: "claude auth login" };

/** Версия Claude Code внутри Agent SDK — та, на которой идут запуски: SDK называет её в своём package.json. */
function bundledVersion(): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "..", "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json"), "utf8")) as { claudeCodeVersion?: unknown };
    return typeof pkg.claudeCodeVersion === "string" ? pkg.claudeCodeVersion : null;
  } catch {
    return null;
  }
}

/**
 * Семьи моделей Claude — единственное место ядра, где они названы. Объявление по семье, а не по версии: «opus»,
 * «claude-opus-5-5» и будущая «claude-opus-6-0» — одна семья, уровень у новой версии тот же без правки кода. Модель
 * уровня — псевдоним первой семьи этого уровня: его Claude Code сам ведёт к свежей версии. ownLimit — имя своего
 * недельного лимита, как его называют замеры подписки (core/limits.ts), window — окно этого лимита в rate_limit_event
 * («Fable limit» в сообщениях Claude Code о лимите, сверено по 2.1.327). Новая семья — строка здесь; семья без строки
 * запускается, но уровень у неё не объявлен (core/engines/tiers.ts).
 */
const FAMILIES: readonly { family: string; tier: Tier; ownLimit?: string; window?: string; hint: string }[] = [
  { family: "fable", tier: "top", ownLimit: "Fable", window: "seven_day_overage_included", hint: "трудное: архитектура, тяжёлые баги, приёмка; свой недельный лимит" },
  { family: "opus", tier: "mid", hint: "глубокий разбор и сложные задачи" },
  { family: "sonnet", tier: "low", hint: "быстрее и экономнее по лимиту" },
  { family: "haiku", tier: "low", hint: "лёгкие и быстрые задачи" },
];
/**
 * Тариф, в который модель со своим лимитом не входит: на Pro она идёт только за отдельные кредиты, и программа без своего
 * окна согласия спишет их без вопроса (code.claude.com/docs/en/model-config, сверено 2026-12-23). На Max и Ultra — входит.
 */
const NO_TOP_PLAN = /\bpro\b/i;
/** Свои лимиты моделей в событии лимита: окно rate_limit_event → имя лимита. Читает claudeQuota. */
export const OWN_LIMIT_WINDOWS: Readonly<Record<string, string>> = Object.fromEntries(FAMILIES.filter((f) => f.window && f.ownLimit).map((f) => [f.window!, f.ownLimit!]));
/** Окна Claude Code под общими именами ядра (QUOTA_WINDOWS в core/quota.ts): по ним ядро знает длину окна. */
const WINDOW_IDS: Readonly<Record<string, string>> = { five_hour: "5h", seven_day: "weekly" };

type RawWindow = { status?: unknown; utilization?: unknown; resetsAt?: unknown };
/** Срок Claude Code — секунды Unix; ноль, мусор и его отсутствие — срок неизвестен. */
const secMs = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v * 1000 : null);

/**
 * Сигнал квоты из rate_limit_event (SDKRateLimitInfo; unifiedWindows в публичном типе SDK нет, его поля читаются
 * осторожно). Что отклонено: общий отказ события (status rejected) закрывает подписку, а если его rateLimitType — окно
 * своего лимита модели из реестра, то только этот лимит. Срок — сброс отклонённого окна: окна rateLimitType (или общий
 * resetsAt события, он про то же окно), иначе позднее из окон со статусом rejected, иначе общий resetsAt; ничего нет —
 * null, срок выберет ядро. Отклонённое окно при разрешённом запросе подписку не закрывает (приёмка 06.12). own —
 * подмена реестра в проверках.
 */
export function claudeQuota(info: unknown, own: Readonly<Record<string, string>> = OWN_LIMIT_WINDOWS): QuotaSignal {
  const ev = (info ?? {}) as RawWindow & { rateLimitType?: unknown; unifiedWindows?: Record<string, RawWindow | undefined> };
  const raw = ev.unifiedWindows && typeof ev.unifiedWindows === "object" ? ev.unifiedWindows : {};
  const type = typeof ev.rateLimitType === "string" ? ev.rateLimitType : null;
  const windows: QuotaWindow[] = Object.entries(raw).flatMap(([id, w]) => {
    if (!w || typeof w !== "object") return [];
    const used = typeof w.utilization === "number" && Number.isFinite(w.utilization) ? Math.round(w.utilization * 1000) / 10 : null;
    return [{ id: WINDOW_IDS[id] ?? id, ...(own[id] ? { own: own[id] } : {}), usedPct: used, resetsAtMs: secMs(w.resetsAt), rejected: w.status === "rejected" }];
  });
  const rejected = ev.status === "rejected";
  const ownName = rejected && type ? (own[type] ?? null) : null;
  let untilMs: number | null = null;
  if (rejected) {
    const marked = Object.values(raw).filter((w) => w?.status === "rejected").map((w) => secMs(w!.resetsAt)).filter((t): t is number => t !== null);
    untilMs = (type ? (secMs(raw[type]?.resetsAt) ?? secMs(ev.resetsAt)) : null) ?? (marked.length ? Math.max(...marked) : null) ?? secMs(ev.resetsAt);
  }
  return { rejected, scope: ownName ? { own: ownName } : "all", untilMs, windows };
}

/** Что движок узнаёт о подписке и моделях из хода. */
interface Notes {
  signedIn(yes: boolean): void;
  window(model: string, tokens: number): void;
}

/** Что реплика говорит о входе: false — не вошёл, true — ответила модель, null — ничего (сбой запроса, реплика самой программы). */
function signInWord(e: { error?: unknown; isApiErrorMessage?: unknown; message?: { model?: unknown } }): boolean | null {
  if (e.error === "authentication_failed") return false;
  return !e.error && !e.isApiErrorMessage && typeof e.message?.model === "string" && e.message.model !== "<synthetic>" ? true : null;
}

/**
 * Отказ по правилам Anthropic. Claude Code присылает его сбоем запроса («API Error: … safeguards flagged this session»), а
 * саму причину кладёт в stop_reason и stop_details ответа (запись 2026-12-10). null — сбой другой или отказ субагенту.
 */
function policyOf(e: { error?: unknown; isApiErrorMessage?: unknown; parent_tool_use_id?: unknown; message?: { stop_reason?: unknown; stop_details?: unknown } }): EngineEvent | null {
  if (!(e.error || e.isApiErrorMessage) || e.parent_tool_use_id || e.message?.stop_reason !== "refusal") return null;
  const d = (e.message.stop_details ?? {}) as { category?: unknown; explanation?: unknown };
  return { type: "failure", kind: "policy", text: typeof d.explanation === "string" ? d.explanation : "", ...(typeof d.category === "string" ? { category: d.category } : {}) };
}

/**
 * Поток Claude Code на языке шва, одно событие — одно или два: rate_limit_event становится сигналом квоты; перед репликой
 * «не вошёл» и отказом по правилам идёт причина failure; перед итогом хода — окно контекста, если программа назвала его
 * впервые или оно другое. Остальное — как есть.
 */
function translator(notes: Notes): (m: unknown) => EngineEvent[] {
  /** Модель основного разговора: в расходе итога рядом лежат модели субагентов, их окно — не окно разговора. */
  let main = "";
  let known = 0;
  return (m) => {
    const e = m as { type?: unknown; rate_limit_info?: unknown; error?: unknown; isApiErrorMessage?: unknown; parent_tool_use_id?: unknown; message?: { model?: unknown; stop_reason?: unknown; stop_details?: unknown }; modelUsage?: Record<string, { contextWindow?: unknown } | undefined> };
    if (e?.type === "rate_limit_event" && e.rate_limit_info && typeof e.rate_limit_info === "object") return [{ type: "quota", signal: claudeQuota(e.rate_limit_info) }];
    const same = m as EngineEvent;
    if (e?.type === "assistant") {
      const word = signInWord(e);
      if (word !== null) notes.signedIn(word);
      if (word === false) return [{ type: "failure", kind: "auth", text: signInText(SUBSCRIPTION) }, same];
      if (word && !e.parent_tool_use_id) main = String(e.message!.model);
      const policy = policyOf(e);
      if (policy) return [policy, same];
    }
    if (e?.type === "result" && e.modelUsage && typeof e.modelUsage === "object") {
      let own = 0;
      for (const [model, u] of Object.entries(e.modelUsage)) {
        const w = u?.contextWindow;
        if (typeof w !== "number" || !(w > 0)) continue;
        notes.window(model, w);
        if (main && (model === main || model.replace(SUFFIX, "") === main)) own = w;
      }
      if (own && own !== known) {
        known = own;
        return [{ type: "window", window: own }, same];
      }
    }
    return [same];
  };
}
/** Псевдонимы, которые Claude Code понимает сам. Пишутся строчными: «Opus» от Джарвиса приводится к «opus». */
const ALIASES: readonly string[] = ["default", ...FAMILIES.map((f) => f.family)];
/** Хвост варианта модели в скобках («opus[1m]» — окно в миллион): на семью и уровень не влияет. */
const SUFFIX = /\[[a-z0-9]+\]$/i;
/** Полный id модели Claude: семья — второе слово. Семья не из списка тоже годится: Claude Code знает больше, чем ядро. */
const MODEL_RE = /^claude-([a-z]+)-[a-z0-9._-]+$/i;
/** Модель запасной пробы лимита (core/limits.ts): самая лёгкая из объявленных. */
export const PROBE_MODEL = FAMILIES.findLast((f) => f.tier === "low")!.family;
/** Запасной список, если Claude Code не отдал свой (supportedModels): псевдонимы семей. */
const FALLBACK: EngineModel[] = [
  { id: "default", title: "По умолчанию", hint: "основная модель Claude Code", tier: null },
  ...FAMILIES.map((f) => ({ id: f.family, title: f.family[0]!.toUpperCase() + f.family.slice(1), hint: f.hint, tier: f.tier, ...(f.ownLimit ? { ownLimit: f.ownLimit } : {}) })),
].map((m) => ({ ...m, efforts: [...EFFORTS] }));

/** Семья по имени модели: псевдоним или полный id, без регистра и хвоста в скобках. «default» и незнакомое имя — null. */
function familyOf(model: string): string | null {
  const m = model.trim().toLowerCase().replace(SUFFIX, "");
  if (m !== "default" && ALIASES.includes(m)) return m;
  return MODEL_RE.exec(m)?.[1] ?? null;
}

/**
 * Ссылка на уровень для разового переезда настроек и профилей (core/schedule.ts, core/leads.ts), когда списка Claude
 * Code ещё нет: «opus» и «claude-opus-5-5» → «tier:mid». Только если семья модели — та, которой уровень ведётся: «haiku»
 * не становится «tier:low» (там Sonnet) и остаётся как есть (приёмка 06.12). «default», чужое имя и семья без
 * объявления — null: значение остаётся.
 */
export function claudeTierRef(model: string): string | null {
  const fam = familyOf(model);
  const f = fam ? FAMILIES.find((x) => x.family === fam) : undefined;
  return f && FAMILIES.find((x) => x.tier === f.tier) === f ? `tier:${f.tier}` : null;
}

/** Запуск Agent SDK. Единственное место ядра, где он импортируется: замер лимита (core/limits.ts) берёт его отсюда. */
export const sdk = sdkQuery;
export type SdkQuery = (p: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options }) => Query;

/**
 * Служебный процесс Claude Code без сообщения: модель не вызывается, процесс отвечает на служебные запросы
 * (список моделей, использование подписки). Без CLAUDE.md, MCP и инструментов. close — конец ввода и прерывание.
 */
export async function serviceProcess<T>(raw: SdkQuery, ask: (q: Query) => Promise<T>, timeoutMs: number, timeoutText: string): Promise<T> {
  let close!: () => void;
  const done = new Promise<void>((r) => (close = r));
  async function* idle(): AsyncGenerator<SDKUserMessage> {
    await done;
  }
  let timer: NodeJS.Timeout | undefined;
  let q: Query | undefined;
  try {
    q = raw({ prompt: idle(), options: { cwd: paths.data, env: cleanEnv(), settingSources: [], strictMcpConfig: true, mcpServers: {}, tools: [], persistSession: false } });
    return await Promise.race([ask(q), new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(timeoutText)), timeoutMs)))]);
  } finally {
    clearTimeout(timer);
    close();
    void q?.interrupt().catch(() => undefined);
    // Зависший процесс на конец ввода и прерывание не ответит: снимается сам
    q?.close?.();
  }
}

/** Имя служебного вызова, которым Claude Code отдаёт ответ по схеме: это сам ответ, а не инструмент. */
const ANSWER_TOOL = "StructuredOutput";

/** Служебный вызов (Engine.ask): схему держит сам Claude Code. Его слова о входе помнит готовность, как и слова хода. */
async function askClaude(raw: SdkQuery, o: EngineAsk, notes: Notes): Promise<unknown> {
  o.signal.throwIfAborted();
  const abort = new AbortController();
  const stop = () => abort.abort();
  o.signal.addEventListener("abort", stop, { once: true });
  let q: Query | undefined;
  try {
    q = raw({
      prompt: o.prompt,
      options: {
        cwd: o.cwd, model: o.model, env: cleanEnv(), settingSources: [], strictMcpConfig: true, mcpServers: {}, tools: [], skills: [], persistSession: false, maxTurns: 3,
        systemPrompt: o.system, outputFormat: { type: "json_schema", schema: o.schema as Record<string, unknown> }, abortController: abort, ...(o.effort ? { effort: o.effort as Options["effort"] } : {}),
      },
    });
    for await (const m of q) {
      const e = m as Record<string, any>;
      if (e.type === "system" && e.subtype === "init" && e.apiKeySource && e.apiKeySource !== "none") throw new Error("запуск пошёл бы через ключ API — остановлен");
      if (e.type === "assistant") {
        const blocks: { type?: string; name?: string; text?: string }[] = Array.isArray(e.message?.content) ? e.message.content : [];
        const said = blocks.map((b) => b.text ?? "").join(" ").trim().slice(0, 300);
        const word = signInWord(e);
        if (word !== null) notes.signedIn(word);
        if (word === false) throw new SignInError(SUBSCRIPTION);
        if (e.error || e.isApiErrorMessage) throw new Error(`Claude Code не ответил: ${said || e.error}`);
        const tool = blocks.find((b) => b.type === "tool_use" && b.name !== ANSWER_TOOL);
        if (tool) throw new Error(`модель попыталась вызвать инструмент ${String(tool.name).slice(0, 60)}: служебный вызов идёт без инструментов`);
      }
      if (e.type === "result") {
        if (e.is_error || !e.structured_output || typeof e.structured_output !== "object") throw new Error(`модель не вернула ответ по схеме (${e.subtype})`);
        return e.structured_output;
      }
    }
    throw new Error("ответ оборвался");
  } catch (e) {
    // Отмена приходит ошибкой SDK: наружу — причина отмены, одна у всех программ
    o.signal.throwIfAborted();
    throw e;
  } finally {
    o.signal.removeEventListener("abort", stop);
    q?.close?.();
  }
}

/** Процесс Claude Code как сессия движка. Подмена в проверках части методов не имеет — как и раньше, это не ошибка. */
function session(q: Query, notes: Notes, tail?: { text: string }): EngineSession {
  return {
    [Symbol.asyncIterator]: () => {
      const it = q[Symbol.asyncIterator]();
      const translate = translator(notes);
      /** Второе событие того же сообщения: уходит следующим, до нового сообщения программы. */
      const rest: EngineEvent[] = [];
      const next = async (): Promise<IteratorResult<EngineEvent>> =>
        rest.length ? { done: false, value: rest.shift()! } : it.next().then(
          (r) => {
            if (r.done) return r;
            const [first, ...more] = translate(r.value);
            rest.push(...more);
            return { done: false, value: first! };
          },
          // Сбой процесса: к словам SDK — хвост stderr, как было при штатном порождении
          (e: unknown) => {
            const t = tail?.text.trim();
            if (t && e instanceof Error && !e.message.includes(t.slice(-200))) e.message = `${e.message}\n${t.slice(-1500)}`;
            throw e;
          },
        );
      return { ...(it.return ? { return: it.return.bind(it) } : {}), next };
    },
    interrupt: async () => void (await q.interrupt()),
    close: () => q.close(),
    setPermissionMode: async (mode) => (await q.setPermissionMode(mode))?.mode,
    ...(q.setModel ? { setModel: async (model?: string) => void (await q.setModel(model)) } : {}),
    // Живому процессу — через слой настроек сессии, только в режиме потокового ввода. Уровень и Ultra Code — всегда вместе:
    // уровень без ключа ultracode выключает режим (проба 2026-12-26)
    setModes: async (m) => void (await q.applyFlagSettings?.({ effortLevel: m.effort, ...ultra(m.on, m.word) } as Parameters<Query["applyFlagSettings"]>[0])),
    // Действующее — после файлов настроек, окружения и понижения под модель. Просьбу включить ultracode программа принимает и у
    // модели, где его нет, поэтому верить можно только этому ответу. Подмена в проверках метода не имеет
    ...((q as SettingsQuery).getSettings
      ? {
          modesNow: async () => {
            const now = (await (q as SettingsQuery).getSettings!())?.applied;
            return { effort: now?.effort ?? null, on: now?.ultracode === true ? [ULTRA] : [], ...(now?.ultracodeAvailable === false ? { why: "у этой модели или в этой программе его нет" } : {}) };
          },
        }
      : {}),
    // Субагенты с их моделями (проба 2026-12-06: у каждого model — псевдоним, полный id, inherit или нет поля)
    agents: async () => (await q.supportedAgents?.()) ?? [],
    stopTask: async (id) => void (await q.stopTask(id)),
    ...live(q),
  };
}

/** getSettings есть в коде пакета, а в типах SDK 0.3.358 его нет. */
type SettingsQuery = Query & { getSettings?: () => Promise<{ applied?: { effort?: string | null; ultracode?: boolean; ultracodeAvailable?: boolean } } | null> };

const ULTRA = "ultracode";
/**
 * Ключи Ultra Code. Слово «ultracode» в тексте само включает Workflow на ход, а в Jarvis текст бывает и чужим: отчёт, файл,
 * задача ведущего. Поэтому слово работает, только когда его написал владелец (null — как в его настройках программы).
 */
const ultra = (on: readonly string[], word = false) => ({ ultracode: on.includes(ULTRA), workflowKeywordTriggerEnabled: word ? null : false });

/** Настройки запуска вместе с ключами Ultra Code: процесс поднимается сразу с тем, что видит владелец. */
const started = (p: Parameters<Engine["query"]>[0]): Options => {
  const s = p.options.settings;
  if (typeof s === "string" || !p.run) return p.options;
  return { ...p.options, settings: { ...s, ...ultra(p.run.modes ?? []) } as Options["settings"] };
};

/** Просьбы EngineLive и методы SDK, которые их исполняют. compact здесь нет: своего метода у SDK нет, это команда разговора. */
const LIVE = {
  backgroundTasks: "backgroundTasks",
  rewindFiles: "rewindFiles",
  // В типах SDK 0.3.357 метода нет, в коде пакета есть
  cancelMessage: "cancelAsyncMessage",
  supportedCommands: "supportedCommands",
  mcpServerStatus: "mcpServerStatus",
  reconnectMcpServer: "reconnectMcpServer",
  getContextUsage: "getContextUsage",
} as const satisfies Partial<Record<LiveMethod, string>>;

/** Метода в пакете нет — просьбы у сессии тоже нет, и панель о ней не узнает (RunView.can). */
function live(q: Query): Partial<EngineLive> {
  const sdk = q as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>;
  return Object.fromEntries(Object.entries(LIVE).flatMap(([ours, theirs]) => (typeof sdk[theirs] === "function" ? [[ours, (...a: unknown[]) => sdk[theirs]!(...a)]] : [])));
}

export function claude(d: ClaudeDeps = {}): Engine {
  const raw = d.query ?? sdkQuery;
  let capture: Capture | undefined;
  /** resolved — во что Claude Code раскрывает строку списка (resolvedModel): по нему узнаётся семья «default». */
  let cache: { at: number; list: (EngineModel & { resolved?: string; fast?: boolean })[] } | null = null;
  // Хвост варианта в скобках («fable[1m]») имени не меняет: семья, уровень и свой лимит — как у модели без него
  const known = (m: string) => {
    const base = m.replace(SUFFIX, "");
    return ALIASES.includes(base) || MODEL_RE.test(base) || !!cache?.list.some((x) => x.id === m || x.id === base);
  };
  const familyNow = (model: string): string | null => familyOf(model) ?? familyOf(cache?.list.find((x) => x.id === model || x.id === model.replace(SUFFIX, ""))?.resolved ?? "");
  /**
   * Строка списка про эту модель: своя, та, что раскрывается в неё, а псевдониму семьи («haiku») — строка его семьи, даже
   * когда программа назвала её полным id. Полный id другой версии чужих уровней не берёт.
   */
  const rowOf = (model: string) => {
    const base = model.replace(SUFFIX, "");
    const list = cache?.list ?? [];
    return list.find((x) => x.id === model) ?? list.find((x) => x.id === base || x.resolved === base)
      ?? (ALIASES.includes(base) && base !== "default" ? list.find((x) => familyNow(x.id) === base) : undefined);
  };
  const declared = (model: string) => {
    const fam = familyNow(model);
    return fam ? FAMILIES.find((f) => f.family === fam) : undefined;
  };
  // Семья не объявлена — null; «default» без списка Claude Code — тоже null: что за ним стоит, ядро не знает
  const tierOf = (model: string): Tier | null => declared(model)?.tier ?? null;
  /** Окна моделей, которые программа назвала в расходе ходов: полный id → токены. */
  const windows = new Map<string, number>();
  /** Тариф, как его называет программа («Claude Pro»); null — ещё не спрошен или она не ответила. */
  let plan: string | null = null;
  /** Последнее, что программа сказала о входе: false — не вошла. */
  let signedIn = true;
  const notes: Notes = { signedIn: (yes) => (signedIn = yes), window: (model, tokens) => void windows.set(model, tokens) };
  const withWindow = <M extends EngineModel & { resolved?: string }>(list: M[]) => list.map((m) => ({ ...m, window: windows.get(m.resolved ?? m.id) ?? null }));
  /** Идущий вопрос о списке: одновременные вызовы ждут его, а не поднимают процесс каждый. */
  let refreshing: Promise<void> | null = null;
  const refresh = () =>
    (refreshing ??= serviceProcess(raw as SdkQuery, async q => {
      // Тариф и список команд из того же ответа инициализации. Устаревший тариф не подтверждает вход.
      const list = await q.supportedModels();
      const account = await Promise.resolve(q.accountInfo?.()).catch(() => undefined);
      plan = account?.subscriptionType ?? plan;
      const mapped = list.map((m) => ({
        id: m.value, title: m.displayName || m.value, hint: m.description || "", efforts: m.supportsEffort ? (m.supportedEffortLevels ?? []).filter(validEffort) : [],
        ...(m.resolvedModel ? { resolved: m.resolvedModel } : {}), fast: m.supportsFastMode === true,
      }));
      if (!mapped.length) return;
      cache = { at: Date.now(), list: mapped };
      // уровень и свой лимит — после записи кэша: «default» узнаётся по resolvedModel из этого же списка
      for (const m of mapped) Object.assign(m, { tier: tierOf(m.id) }, declared(m.id)?.ownLimit ? { ownLimit: declared(m.id)!.ownLimit } : {});
      if (account?.subscriptionType && (!account.apiKeySource || account.apiKeySource === "none") && (!account.apiProvider || account.apiProvider === "firstParty")) {
        await capture?.(bundledVersion(), async () => {
          const commands = await q.supportedCommands();
          if (!commands?.length || !list.every((m, i) => m.supportsEffort === undefined || m.supportsEffort === false ||
            (m.supportsEffort && mapped[i]!.efforts.length && m.supportedEffortLevels?.length === mapped[i]!.efforts.length))) return null;
          return {
            models: mapped.map(m => ({ id: m.id, title: m.title, resolved: m.resolved, levels: m.efforts, speeds: m.fast ? ["fast"] : [] })),
            commands: commands.map(c => c.name), methods: [],
          };
        });
      }
    }, 25e3, "timeout")
      // Claude Code не отдал список: прежний или запасной
      .catch(() => undefined)
      .finally(() => (refreshing = null)));
  let asking: Promise<EngineStatus> | null = null;
  const readStatus = async (): Promise<EngineStatus> => {
    const out: EngineStatus = {
      installed: onPath("claude", d.env?.() ?? cliEnv()), setup: SETUP, version: bundledVersion(), account: null, problem: null, auth: null, login: { pending: false, error: null },
      windows: [], warning: null, sandbox: null, models: cache?.list.map((m) => m.title) ?? [], at: Date.now(),
    };
    try {
      const a = await serviceProcess(raw as SdkQuery, (q) => q.accountInfo(), 20e3, "нет ответа за 20 секунд");
      const key = a.apiKeySource && a.apiKeySource !== "none" ? a.apiKeySource : null;
      if (a.apiProvider && a.apiProvider !== "firstParty") out.problem = `Claude Code настроен на другого поставщика (${a.apiProvider}), а не на подписку: Jarvis так не работает.`;
      else if (key) out.problem = `Claude Code вошёл ключом API (${key.slice(0, 60)}): так он тратил бы деньги по счёту, а не подписку. Войди по подписке: команда ${SETUP.login} в терминале.`;
      else if (a.subscriptionType) {
        // Вход уже есть — команда в терминале для работы не нужна: запуски ведёт Claude Code внутри Agent SDK
        out.installed = true;
        out.account = { kind: "claude.ai", email: a.email ?? null, plan: a.subscriptionType };
        plan = a.subscriptionType;
      } else if (a.email) out.problem = "Claude Code вошёл в аккаунт без подписки Claude: Jarvis работает только на подписке.";
      // Ответила, а подписки за входом нет, какой бы ни была причина: поможет вход. «Не ответила» — в catch, там о входе не известно ничего
      if (!out.account) out.auth = signInText(SUBSCRIPTION);
      signedIn = !out.auth;
    } catch (e) {
      out.problem = `Claude Code не ответил: ${(e as Error).message.slice(0, 300)}`;
    }
    return out;
  };
  return {
    id: "claude",
    watchCapabilities: fn => void (capture = fn),
    title: "Claude",
    about:
      "Подписка Claude через Claude Code: Джарвис, помощники, исполнители, «коротко» по проектам, утренний обход и замер лимита. " +
      "Выключенный не вызывается вовсе — ни для разговора, ни для списка моделей, ни для лимита; сводки и утренний обход ждут его.",
    // Нет записи владельца — включён: так было до выключателя (Settings.engines)
    defaultOn: true,
    metered: true,
    traits: { classifier: true, browser: true, subagents: true, transcript: true, plan: true, readOnly: true, lead: true, worker: true, ownerMcp: true, nativePdf: true, skills: "native", projectRules: true, live: [...Object.keys(LIVE) as LiveMethod[], "compact", "compactHint", "branch"] },
    advice: {
      lead: { effort: "medium", why: "Джарвис раздаёт работу, а не копает сам" },
      work: { effort: "medium", why: "с него Anthropic советует начинать работу с кодом" },
      plan: { effort: "high", why: "ошибка в плане дороже токенов" },
      inspect: { effort: "medium", why: "работа с чёткими границами" },
      review: { effort: "high", why: "проверкам и крайним случаям нужна глубина" },
      consult: { effort: "high", why: "зовут редко и на самое трудное" },
      service: { effort: "low", why: "короткая сводка по готовым данным" },
      morning: { effort: "medium", why: "сводит картину по проектам, а не копает" },
    },
    resolve(name) {
      // Псевдоним — без регистра: «Sonnet» от Джарвиса или из описания субагента — это «sonnet» (приёмка 06.12)
      const tail = SUFFIX.exec(name)?.[0] ?? "";
      const base = tail ? name.slice(0, -tail.length) : name;
      const alias = ALIASES.find((a) => a === base.toLowerCase());
      const model = alias ? alias + tail.toLowerCase() : name;
      return known(model) ? model : null;
    },
    family: familyNow,
    // Подпись модели без строки в списке Claude Code: семья с заглавной и версия из полного id («claude-fable-5-2» →
    // «Fable 5.2»), у псевдонима — без версии («fable» → «Fable»): во что он раскроется, знает только Claude Code
    modelTitle(model) {
      const base = model.replace(SUFFIX, "");
      const fam = familyOf(base);
      if (!fam) return null;
      const v = /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(base);
      const tail = SUFFIX.exec(model)?.[0] ?? "";
      return `${fam[0]!.toUpperCase()}${fam.slice(1)}${v ? ` ${v[1]}${v[2] ? `.${v[2]}` : ""}` : ""}${tail ? ` ${tail}` : ""}`;
    },
    tierOf,
    tierModel: (tier) => FAMILIES.find((f) => f.tier === tier)?.family ?? null,
    ownLimit: (model) => declared(model)?.ownLimit ?? null,
    paid(model) {
      const own = declared(model)?.ownLimit;
      return own && plan && NO_TOP_PLAN.test(plan) ? `${own} не входит в тариф ${/claude/i.test(plan) ? plan : `Claude ${plan}`}: расход списал бы отдельные деньги` : null;
    },
    /**
     * Список моделей — у самого Claude Code (supportedModels), а не из кода: новые модели появятся в панели сами,
     * вместе со своими уровнями мышления. Кэш на сутки.
     */
    async models(force = false) {
      if (force || !cache || Date.now() - cache.at >= 86400e3) await refresh();
      return withWindow(cache?.list ?? FALLBACK);
    },
    /**
     * Про модель не из списка (полный id или список ещё не пришёл) ядро не знает: тогда допустим любой уровень SDK,
     * а недоступный Claude Code сам понизит до ближайшего.
     */
    efforts(model) {
      return rowOf(model)?.efforts ?? EFFORTS;
    },
    /**
     * Ultracode — свойство запуска на модели с уровнем xhigh. Быстрый режим есть не у каждой модели и списывает деньги сверх
     * подписки (документация Claude Code, fast mode): он виден с причиной, но не включается никем.
     */
    modes(model) {
      if (!cache) return null;
      const row = rowOf(model);
      const levels = row?.efforts ?? EFFORTS;
      return [
        ...levelModes(levels),
        deepMode(levels),
        ...(row ? [extraMode("fast", { money: "yes", off: row.fast ? "списывает деньги сверх подписки, поэтому Jarvis его не включает" : "у этой модели быстрого режима нет" })] : []),
        ...(levels.includes("xhigh") ? [extraMode("ultracode")] : []),
      ];
    },
    async available() {
      return signedIn ? { ok: true } : { ok: true, auth: signInText(SUBSCRIPTION) };
    },
    /** Вход и тариф — у самого Claude Code (accountInfo), модель не вызывается. Почта уходит только в ответ, не в журнал. */
    status() {
      asking ??= readStatus().finally(() => (asking = null));
      return asking;
    },
    ask: (o) => askClaude(raw as SdkQuery, o, notes),
    // Учёт процесса — только настоящему Claude Code: подменённый SDK в проверках процессов не порождает
    query: (p) => {
      const options = started(p);
      if (!p.proc || d.query) return session(raw({ ...p, options }), notes);
      const tail = { text: "" };
      return session(raw({ prompt: p.prompt, options: { ...options, spawnClaudeCodeProcess: spawnTracked(p.proc, tail) } }), notes, tail);
    },
  };
}
