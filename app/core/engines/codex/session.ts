// Один процесс «codex app-server» как сессия движка: вход, разговор (thread), ходы (turn), сообщение посреди хода,
// прерывание, запросы одобрения, лимит перед ходом. Наружу — сообщения Agent SDK, которыми говорит Run, плюс события
// quota, failure и delivery. На каждый запрос одобрения зовётся options.canUseTool — тот же decideTool, что у Claude Code.
// Что во что переводится — translate.ts.
//
// Устройство (план «Jarvis на трёх подписках», раздел 3), сверено по схеме протокола codex-cli 0.177.3:
// - до первого хода — account/read: вход не через ChatGPT — запуск не начат (как apiKeySource у Claude Code);
// - ведущий — песочница read-only, approvalPolicy untrusted и approvalsReviewer user: запись и сеть держит ОС, каждый
//   запрос расширения (команда, правка, права) идёт в ядро; неполный запрос — отказ. Ответ «можно» — только на это
//   действие (accept), никогда на всю сессию. Программа назвала другого проверяющего — запуск не начат;
// - исполнитель (решение владельца 12.12: максимум возможностей программы) — approvalPolicy on-request; работа —
//   workspace-write с сетью, без готовой песочницы Windows — danger-full-access, свои субагенты программы; разведка и
//   план — read-only (без готовой песочницы программа спрашивает ядро о каждой команде). Веб-поиск — всем. Каждый вызов
//   исполнителя проходит перехват ядра — хук preToolUse (gateHook в program.ts) с тем же PreToolUse запуска, что у
//   Claude Code (правила ядра, хранилище, предохранители, уровни допуска); «спросить» перехвата — решение запуска
//   (canUseTool), и одобрение того же вызова потом не спрашивается второй раз;
// - перед каждым ходом — account/rateLimits/read: лимит исчерпан — ход не начат, сигнал квоты и сбой quota;
// - сообщение посреди хода — turn/steer с expectedTurnId, а не второй turn/start; не принято (ход кончился) — уходит
//   следующим ходом. Вход с отчётом при неясном результате остаётся на ручную сверку;
// - turn/interrupt ждёт turn/completed. Даже после подтверждения снимаем дерево вместе с помощниками до итога;
// - thread/resume в новом процессе поднимает разговор по id из system/init (Run передаёт его в options.resume).
import { tempEnv } from "../../run-temp.ts";
import { randomUUID } from "node:crypto";
import { turnProblem } from "../../admission.ts";
import { compactRequests, mcpReason } from "../../session-tools.ts";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { BRIDGE, toolPipe, type PipeDecision, type PipeKey } from "../../tools/pipe.ts";
import { Channel } from "../channel.ts";
import { coreToolsOf } from "../coretools.ts";
import { ordinaryEffort } from "../../effort.ts";
import { SignInError, signInText } from "../signin.ts";
import { parseTier, type Tier } from "../tiers.ts";
import type { DeliveryEvent, EngineEvent, EngineProcHooks, EngineRunInfo, EngineSession } from "../types.ts";
import type { AcpError } from "../antigravity/acp.ts";
import { fastOff, readLimits, type CodexLimits } from "./limits.ts";
import { gateHook, NO_SHELL, startServer, type CodexDeps } from "./program.ts";
import { CodexRpc, listModels } from "./rpc.ts";
import { stopTree } from "./stop.ts";
import { questionsOf } from "./questions.ts";
import { accountOf, commandAsk, failureOf, Feed, fileAsks, hookCalls, inputOf, obj, permissionsAsk, quotaOf, rejectedQuota, stepOf, type Ask } from "./translate.ts";

export interface SessionCtx {
  d: CodexDeps;
  home: string;
  /** Родной codex.exe (program.ts). */
  exe: string;
  /**
   * Готова ли песочница Windows: нет — процесс ведущего стартует без оболочки (NO_SHELL), исполнитель — с полным доступом.
   * Узнать не удалось — ошибка, а не «нет»: по молчанию программы полный доступ не выдаётся.
   */
  sandboxReady(): Promise<boolean>;
  effectiveEffort(model: string | null, value: string | null): string | null;
  /**
   * Уровень мышления модели по умолчанию из каталога движка; list — свежий ответ model/list. null — программа его не
   * назвала, undefined — модели в каталоге нет (или каталога ещё нет).
   */
  defaultEffort(model: string, list?: unknown): string | null | undefined;
  hasPersistent(model: string): boolean;
  hasFast(model: string): boolean;
  /**
   * Модель уровня по каталогу движка; list — свежий ответ model/list, которым каталог сначала обновляется. null — у
   * аккаунта нет модели этого уровня или каталога ещё нет.
   */
  tierModel(tier: Tier, list?: unknown): string | null;
  /** Замер лимита, который сессия получила от программы: движок отдаёт его в общий учёт (watchLimits). */
  onLimits(lim: CodexLimits): void;
  /** Последний замер лимита: срок отказа, когда ход упал по лимиту без нового замера. */
  lastLimits(): CodexLimits | null;
  /** Программа сказала, вошла ли она в ChatGPT: движок помнит это для готовности. */
  signedIn(yes: boolean): void;
  /** Программа назвала окно контекста модели (tokenUsage.modelContextWindow), токенов. */
  onWindow(model: string, tokens: number): void;
  /** Сколько ждать конца хода после turn/interrupt, прежде чем закрыть его самим. Подмена в проверках. */
  cancelWaitMs?: number;
}

/** Сколько ждать ответа на служебный запрос разговора (старт, продолжение, начало хода). Сам ход идёт без срока. */
const CALL_MS = 60e3;
const ACCEPT = { decision: "accept" };
const DECLINE = { decision: "decline" };
const CANCEL = { decision: "cancel" };
/** Отказ на запрос прав: ничего не выдано, только на этот ход. */
const NO_PERMISSIONS = { permissions: {}, scope: "turn" };
/**
 * Сколько программа ждёт ответа инструмента ядра, с. Вызов ждёт и карточку владельца (поручение исполнителю, правка
 * настроек), а владелец может ответить через часы: срок программы не должен обрывать вызов раньше него.
 */
const CORE_TOOL_WAIT_S = 86400;

/**
 * MCP-серверы ядра (инструменты ведущего) программе уходят мостом (engines/bridge.mjs) в thread/start.config: по stdin
 * сервера протокола, ключ запуска — в окружении моста, в командной строке его нет. required — мост не поднялся, разговор
 * не начат; default_tools_approval_mode approve — своего запроса одобрения на инструмент ядра программа не шлёт: решение
 * и карточку даёт ядро, когда мост принесёт вызов в канал, двух карточек на один вызов нет. Серверы не ядра (MCP
 * владельца и браузер агентов) уходят программе как есть, только когда у сессии есть перехват ядра (gated): каждый их
 * вызов судит хук, поэтому своего запроса одобрения программа на них тоже не шлёт.
 */
async function coreServers(options: Options, gated: boolean, open: (server: string, tools: NonNullable<ReturnType<typeof coreToolsOf>>) => Promise<PipeKey>) {
  const config: Record<string, unknown> = {};
  const declared = new Map<string, string[]>();
  const keys: PipeKey[] = [];
  for (const [name, cfg] of Object.entries(options.mcpServers ?? {})) {
    const own = coreToolsOf(cfg);
    if (!own) {
      const other = gated && /^[A-Za-z0-9_-]{1,64}$/.test(name) ? ownerServer(cfg as Record<string, unknown>) : null;
      if (other) config[name] = other;
      continue;
    }
    if (!/^[a-z][a-z0-9]{0,30}$/.test(name)) continue;
    const key = await open(name, own);
    keys.push(key);
    declared.set(name, own.map((t) => t.name));
    config[name] = { command: process.execPath, args: [BRIDGE], env: key.env, required: true, default_tools_approval_mode: "approve", tool_timeout_sec: CORE_TOOL_WAIT_S };
  }
  return { config, declared, keys };
}

/**
 * Сервер владельца (запись ~/.claude.json или .mcp.json проекта) в запись mcp_servers программы: stdio — команда,
 * аргументы, окружение; http — адрес и заголовки. Другой вид (sse) — null: программа его не принимает.
 * ponytail: подстановки ${VAR} в записи владельца Claude Code раскрывает сам, Codex — нет; такой сервер уйдёт как записан.
 */
function ownerServer(cfg: Record<string, unknown>): Record<string, unknown> | null {
  const base = { default_tools_approval_mode: "approve", tool_timeout_sec: OWNER_TOOL_WAIT_S };
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const map = (v: unknown) => Object.fromEntries(Object.entries(obj(v) ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
  if ((cfg.type === undefined || cfg.type === "stdio") && typeof cfg.command === "string") return { command: cfg.command, args: strs(cfg.args), env: map(cfg.env), ...base };
  if ((cfg.type === undefined || cfg.type === "http") && typeof cfg.url === "string") return { url: cfg.url, ...(cfg.headers ? { http_headers: map(cfg.headers) } : {}), ...base };
  return null;
}

/** Настройка разговора, с которой программа не перечисляет модели ни найденные на диске, ни свои встроенные скиллы. */
export const NO_SKILLS = { skills: { include_instructions: false, bundled: { enabled: false } } };

/** Сколько программа ждёт ответа инструмента MCP владельца, с: браузер и документация отвечают за секунды, не за часы. */
const OWNER_TOOL_WAIT_S = 600;

/**
 * Почему мост у разговора не годится (ответ mcpServerStatus/list), или null. Сервер должен быть подключён и показать
 * все инструменты, которые ядро объявило: иначе ведущий без части своих инструментов, и запуск не начинается.
 */
export function bridgeProblem(name: string, want: string[], status: unknown): string | null {
  const s = (Array.isArray(obj(status)?.data) ? (obj(status)!.data as unknown[]) : []).map(obj).find((x) => x?.name === name);
  if (!s) return `программа не показала сервер ${name}`;
  if (typeof s.toolsError === "string" && s.toolsError) return `сервер ${name} не отдал инструменты: ${mcpReason(s.toolsError)}`;
  if (s.runtimeStatus != null && s.runtimeStatus !== "connected") return `сервер ${name} в состоянии ${String(s.runtimeStatus).slice(0, 40)}`;
  const have = Object.keys(obj(s.tools) ?? {});
  const lost = want.filter((t) => !have.includes(t));
  return lost.length ? `у сервера ${name} нет инструментов ${lost.slice(0, 5).join(", ")}${lost.length > 5 ? " и других" : ""}` : null;
}

/**
 * Почему хук перехвата ядра у разговора не годится (ответ hooks/list с threadId), или null: хук с этой командой есть,
 * включён и доверен. Иначе вызовы исполнителя шли бы мимо ядра, и запуск не начинается.
 */
export function hookProblem(command: string, listed: unknown): string | null {
  const hooks = (Array.isArray(obj(listed)?.data) ? (obj(listed)!.data as unknown[]) : []).flatMap((e) => (Array.isArray(obj(e)?.hooks) ? (obj(e)!.hooks as unknown[]) : [])).map(obj);
  const mine = hooks.find((h) => h?.eventName === "preToolUse" && h.command === command);
  if (!mine) return "программа не показала хук preToolUse";
  if (mine.enabled !== true) return "хук выключен";
  if (mine.trustStatus !== "trusted" && mine.trustStatus !== "managed") return `хук без доверия (${String(mine.trustStatus).slice(0, 20)}): отпечаток записи не совпал`;
  return null;
}

export function openSession(p: { prompt: AsyncIterable<SDKUserMessage>; options: Options; proc?: EngineProcHooks; run?: EngineRunInfo }, ctx: SessionCtx): EngineSession {
  const { options } = p;
  const cwd = options.cwd ?? process.cwd();
  /** Исполнитель (не ведущий): свой режим песочницы по роли, on-request, субагенты и оболочка всегда. */
  const worker = p.run?.kind === "worker";
  /** Роль только на чтение: песочница read-only. */
  const reads = worker && (p.run?.role === "inspect" || p.run?.role === "plan");
  /** Перехват ядра до инструмента: у запуска есть PreToolUse (исполнитель; ведущий — только с браузером). */
  const pre = options.hooks?.PreToolUse ?? [];
  const gated = pre.some((g) => g.hooks.length > 0);
  /** Вызовы, которые перехват пропустил (у разведки и плана — которые разрешило решение запуска): одобрение того же вызова — без второго вопроса. */
  const cleared = new Set<string>();
  /** Серверы, отданные программе: по ним перехват узнаёт имя инструмента MCP. */
  let servers: string[] = [];
  /** Команда хука ядра в этой сессии: по ней сверяется hooks/list. */
  let hookCommand = "";
  const maxSteps = options.maxTurns ?? 150;
  const out = new Channel<EngineEvent>();
  const emit = (m: Record<string, unknown>) => out.push(m as unknown as EngineEvent);
  const feed = new Feed(emit);

  let rpc: CodexRpc | null = null;
  let pid: number | undefined;
  let exited = false;
  let spawnedAt = 0;
  let childExited = () => exited;
  let stopping: Promise<string | null> | undefined;
  const note = (text: string) => p.run?.note?.(text);
  let threadId = "";
  let model: string | null = options.model || null;
  /** Уровень мышления, который назвало ядро (setModes); null — «по умолчанию». */
  let picked: string | null = options.effort ?? null;
  /** Скорость на ход, который сейчас начнётся; начавшийся ход её забирает. */
  let speed: string | undefined;
  /** Уровень текущей модели по умолчанию. Уходит в ход явно: пропущенное поле программа наследует от прошлого хода. */
  let own: string | null = null;
  const effort = () => ctx.effectiveEffort(model, picked ?? own);
  /**
   * Уровень по умолчанию для хода: каталог (base; undefined — модели в нём нет), без него — тот, с которым разговор
   * поднялся (inherited). Сам собой в ход идёт только обычный уровень: Ultra, Persistent и незнакомый разговор мог
   * унаследовать от прошлой программы, их включает только владелец. null — у модели уровней нет.
   */
  const ownLevel = (base: string | null | undefined, inherited?: unknown): string | null => {
    const id = base ?? (typeof inherited === "string" && inherited ? inherited : null);
    return ordinaryEffort(id) ? id : null;
  };
  /** Окно контекста, которое программа назвала последним; 0 — ещё не называла. */
  let window = 0;
  /** Разговор поднят: сообщения можно отправлять. */
  let ready = false;
  /** Процесс снят или снимается: дальше ничего не отправляется и не отдаётся. */
  let dead = false;
  let inputDone = false;
  /** Сообщения запуску, которые модель ещё не получила: каждое — вход одного сообщения. */
  type Queued = { blocks: Record<string, unknown>[]; message?: SDKUserMessage };
  let queue: Queued[] = [];
  /** Сообщения, которые прервали до готовности разговора: модели они не уходят, ход закрывается после подъёма. */
  let dropped: Queued[] = [];
  let turnAttempts: string[] = [];
  let preflight: string[] = [];
  let turnSeq = 0;
  const ids = (batch: Queued[]) => batch.flatMap((b) => b.message?.uuid ? [b.message.uuid] : []);
  const delivery = (attempts: string[], state: "accepted" | "rejected" | "uncertain", more: Pick<DeliveryEvent, "declined" | "effort"> = {}) => {
    if (attempts.length && !dead) emit({ type: "delivery", attempts, state, ...more });
  };
  /** Идёт ход: начат, итога по нему Run ещё не получил. */
  let active = false;
  /** id идущего хода; null — turn/start ещё не ответил. */
  let turnId: string | null = null;
  let starting = false;
  let compacting = false;
  // Несколько строк могут прийти в одном чтении stdout раньше, чем продолжится await turn/start.
  const pendingEvents: [string, Record<string, unknown>][] = [];
  /** Закрытые ходы (итогом программы или самим движком после отмены без ответа): их поздние события — не этот ход. */
  const stale = new Set<string>();
  let steering = false;
  let declinedSteer: string | null = null;
  let turnStarted = 0;
  let steps = 0;
  /** Лимит шагов исчерпан: ход прерван движком. */
  let over = false;
  /** Ход прерван снаружи (interrupt). */
  let cancelled = false;
  let limitReason = "";
  let threshold = false;
  let previousPct = -1;
  let admitted: SDKUserMessage[] = [];
  let cancelTimer: NodeJS.Timeout | null = null;
  /** Элементы хода по id: запрос одобрения правки берёт правки из своего элемента fileChange. */
  const items = new Map<string, Record<string, unknown>>();
  /** Открытые запросы одобрения и идущие вызовы инструментов ядра: остановка и отмена снимают их отказом. */
  const asking = new Set<AbortController>();
  const questions = new Map<unknown, AbortController>();
  const asyncCards = new Set<AbortController>();
  let waitingForAnswer = false;
  /** Ключи запуска в канале ядра (мост): отзываются вместе с процессом. */
  let keys: PipeKey[] = [];

  const stopAsking = () => {
    for (const a of asking) a.abort();
  };
  /** Процессы, которые команды Codex отпустили работать отдельно и которые пережили остановку. */
  let left: string[] = [];
  /** Только доказанное: про процесс, чей родитель вышел раньше остановки, движок сам не знает. */
  const stoppedWords = () =>
    `Остановлено. Codex и видимые дочерние процессы завершены.${left.length ? ` Запущенное отдельно работает дальше: ${left.join(", ")}. Не нужно — останови сам.` : ""} В фоне могли остаться процессы, которые команды запустили отдельно между проверками.`;
  // Пока снимается дерево, старый мост уже закрыт, новый процесс этого запуска ждёт проверки.
  const shutdown = () => {
    if (stopping) return stopping;
    ready = false;
    stopAsking();
    for (const key of keys) key.revoke();
    keys = [];
    if (cancelTimer) clearTimeout(cancelTimer);
    const client = rpc;
    rpc = null;
    // Отпущенное узнаётся по живому дереву, поэтому спрашивается вместе с его снятием
    const loose = pid && !exited ? p.run?.loose?.().catch(() => []) : undefined;
    stopping = (pid && !exited ? stopTree(ctx.d, pid, childExited, p.run?.shutdown, spawnedAt) : Promise.resolve(null))
      .catch(() => "Не удалось проверить остановку Codex.")
      .then(async (problem) => {
        client?.end();
        left = (await loose) ?? [];
        if (problem) note(problem);
        else if (dead && cancelled) note(stoppedWords());
        return problem;
      });
    if (p.run?.shutdown && pid) p.run.shutdown.pending = stopping;
    return stopping;
  };
  /** Снять процесс и закончить поток: штатно или с ошибкой, которую Run покажет как падение сессии. */
  const finish = (error?: Error) => {
    if (dead) return;
    // Эти входы за пределы адаптера ещё не выходили (в том числе при отказе на этапе запуска).
    delivery([...preflight, ...ids(dropped), ...ids(queue)], "rejected");
    dead = true;
    void shutdown();
    out.end(error);
  };
  const fatal = (message: string) => finish(new Error(message));

  /** Итог хода для Run; дальше — следующий ход из очереди или конец работы. */
  const result = (subtype: "success" | "error_max_turns" | "error_during_execution", error?: string, declined = false) => {
    compacting = false;
    waitingForAnswer = false;
    stopAsking();
    cleared.clear();
    if (cancelTimer) clearTimeout(cancelTimer);
    cancelTimer = null;
    feed.settle(subtype === "success" ? "Ход закончен: программа не дала ответа на этот шаг" : "Шаг отменён");
    emit({ type: "result", subtype, declined, is_error: subtype !== "success" || !!error, ...(error ? { result: error } : {}), ...(limitReason ? { limitReason, threshold } : {}),
      duration_ms: Date.now() - turnStarted, num_turns: steps, session_id: threadId, usage: { output_tokens: feed.turnOutput() }, ...(turnAttempts.length ? { user_message_uuids: turnAttempts } : {}) });
    turnAttempts = [];
    // Ход закрыт: его поздние события (итог отменённого хода, хвост элементов) следующий ход своими не примет
    if (turnId) stale.add(turnId);
    active = false;
    turnId = null;
    steps = 0;
    over = false;
    cancelled = false;
    limitReason = "";
    threshold = false;
    admitted = [];
    items.clear();
    if (stopping || (inputDone && !queue.length)) finish();
    else pump();
  };

  /**
   * Ход не удался: причина для маршрута (failure), отказ квоты, если причина в лимите, и прежняя форма для Run —
   * реплика «API Error» и итог хода с пометкой ошибки.
   */
  const failTurn = (error: unknown, declined = false) => {
    const f = failureOf(error);
    if (f.kind === "auth") {
      ctx.signedIn(false);
      f.text = `${signInText("ChatGPT")}. ${f.text}`;
    }
    emit({ type: "failure", kind: f.kind, text: f.text, ...(f.category ? { category: f.category } : {}) });
    if (f.kind === "quota") emit({ type: "quota", signal: rejectedQuota(ctx.lastLimits()) });
    const text = `API Error: ${f.text}`;
    feed.closeText();
    emit({ type: "assistant", isApiErrorMessage: true, message: { id: `codex-error-${Date.now()}`, content: [{ type: "text", text }] } });
    result("success", text, declined);
  };

  const noteLimits = (lim: CodexLimits) => {
    ctx.onLimits(lim);
    const signal = quotaOf(lim);
    // Уведомление лишь о неизвестной группе не доказывает, что прошлый отказ по обычной квоте снят.
    if (!dead && (signal.rejected || signal.windows.length)) emit({ type: "quota", signal });
    return signal;
  };

  /** Начать ход: сначала лимит (исчерпан — хода нет), потом turn/start со всем, что накопилось. */
  const startTurn = async () => {
    active = true;
    const afterCard = waitingForAnswer;
    if (!waitingForAnswer) turnStarted = Date.now();
    waitingForAnswer = false;
    turnId = null;
    // Вход хода забирается сразу: ход, который не начался (лимит, отмена), кончается итогом, и то же сообщение не
    // начинает его снова. Пришедшее за время проверки лимита уйдёт в ход через turn/steer
    const mine = ++turnSeq;
    const input = queue.flatMap((b) => b.blocks);
    const messages = queue.flatMap((b) => b.message ? [b.message] : []);
    admitted = messages;
    previousPct = -1;
    const attempts = ids(queue);
    preflight = attempts;
    queue = [];
    const lim = await rpc!.call("account/rateLimits/read", undefined).then(readLimits, () => null);
    if (dead || stopping || !active || mine !== turnSeq) return;
    preflight = [];
    if (cancelled || over) {
      delivery(attempts, "rejected", { declined: { reason: over ? "исчерпан предел шагов" : "ход прерван" } });
      return completeStop(false);
    }
    const signal = lim && noteLimits(lim);
    if (lim && signal?.rejected) {
      // Хода не было: набранное владельцем возвращается в поле вместе с выбором на этот ход
      const reason = `лимит подписки ChatGPT исчерпан${lim.reached ? ` (${lim.reached})` : ""}`;
      p.run?.job?.sample(lim);
      delivery(attempts, "rejected", { declined: { reason } });
      return failTurn({ message: reason, codexErrorInfo: "usageLimitExceeded" }, true);
    }
    // Уведомление о лимитах приходит в общее хранилище асинхронно. Для этого хода доступен уже новый замер.
    const fresh = signal?.windows.map((w) => w.usedPct).filter((pct) => pct !== null);
    if (fresh?.length) previousPct = Math.max(...fresh);
    const job = p.run?.job;
    const refusal = (job ? job.admit(lim, effort(), speed === "fast", afterCard) : effort() === "persistent" ? "Нужна долгая работа" : null)
      ?? turnProblem(messages, fresh?.length ? Math.max(...fresh) : undefined);
    if (refusal) {
      delivery(attempts, "rejected", { declined: { reason: refusal } });
      return failTurn({ message: refusal, codexErrorInfo: null }, true);
    }
    const selected = effort();
    if (!selected) {
      delivery(attempts, "rejected");
      return failTurn({ message: "У модели нет обычного уровня мышления.", codexErrorInfo: null }, true);
    }
    const fast = speed === "fast";
    speed = undefined;
    // В 0.180.0 пропуск поля наследует тариф потока. Только serviceTierForTurn не меняет следующий ход.
    let serviceTierForTurn = "default";
    if (fast) {
      const why = !model || !ctx.hasFast(model) ? "модель больше не предлагает ускорение"
        : fastOff(lim) ?? (!fresh?.length ? "нет свежего замера лимита"
        : (p.run?.guardPct?.() ?? 100) - previousPct < 10 ? "до порога расхода меньше 10 процентных пунктов" : null);
      if (why) note(`«Быстро» выключено: ${why}. Этот ход идёт с обычной скоростью.`);
      else serviceTierForTurn = "priority";
    }
    turnAttempts.push(...attempts);
    if (messages.some(m => compactRequests.has(m))) {
      if (messages.length !== 1) return failTurn({ message: "Сжатие требует отдельного хода", codexErrorInfo: null });
      // RPC возвращает {}, id приходит только в turn/started, иногда раньше ответа.
      compacting = true;
      try {
        await rpc!.call("thread/compact/start", { threadId }, CALL_MS);
      } catch (e) {
        if (dead || stopping || !active || mine !== turnSeq) return;
        if (!(e as AcpError).rpc || turnId) return completeStop(true);
        return failTurn({ message: "Codex отказал в сжатии", codexErrorInfo: null });
      }
      return;
    }
    let res: Record<string, unknown>;
    starting = true;
    try {
      res = await rpc!.call("turn/start", { threadId, input, serviceTierForTurn, ...(model ? { model } : {}), effort: selected }, CALL_MS);
    } catch (e) {
      starting = false;
      if (dead || stopping || !active || mine !== turnSeq) return;
      // Программа ответила отказом — вход не принят; молчание до срока этого не доказывает
      const refused = !!(e as AcpError).rpc;
      if (refused && !pendingEvents.length && !cancelled && !over) {
        turnAttempts = [];
        // Вернуть ли прежний уровень, решает Run: сессия называет тот, с которым ход не приняли
        const reason = (e as Error).message;
        delivery(attempts, "rejected", { declined: { reason }, effort: selected });
        return failTurn({ message: reason, codexErrorInfo: null }, true);
      }
      delivery(attempts, refused ? "rejected" : "uncertain");
      if (refused) turnAttempts = [];
      for (const [method, event] of pendingEvents.splice(0)) if (method === "turn/started") notify(method, event);
      return completeStop(!refused);
    }
    const id = String(obj(res?.turn)?.id ?? "");
    starting = false;
    if (dead || stopping || !active || mine !== turnSeq) return;
    turnId = id;
    if (!turnId) return completeStop(true);
    if (serviceTierForTurn === "priority") note("Codex принял ход с ускорением. Следующий ход — с обычной скоростью.");
    delivery(attempts, "accepted", { effort: selected });
    for (const [method, event] of pendingEvents.splice(0)) notify(method, event);
    if (stopping || dead || !active || mine !== turnSeq) return;
    // Отмена пришла, пока ход начинался: теперь его есть чем прервать
    if (cancelled || over) return void sendInterrupt();
    pump();
  };

  /**
   * Сообщение посреди хода. Программа ответила отказом (ход уже кончился) — вся пачка уходит следующим ходом. Ответа нет —
   * сам движок повторяет только подсказку ядра (у неё нет message). Сообщение с номером получает «неизвестно»: отчёт
   * сверяет Lead, реплику Run отдаёт со следующим сообщением и помечает «могло не дойти».
   */
  const steer = () => {
    const batch = queue;
    const attempts = ids(batch);
    const input = batch.flatMap((b) => b.blocks);
    queue = [];
    steering = true;
    const expected = turnId!;
    rpc!.call("turn/steer", { threadId, input, expectedTurnId: expected }, CALL_MS).then(
      (response) => {
        steering = false;
        if (obj(response)?.turnId === expected && turnId === expected) {
          turnAttempts.push(...attempts);
          feed.acceptedSteer(attempts);
          delivery(attempts, "accepted");
        } else delivery(attempts, "uncertain");
        pump();
      },
      (e: AcpError) => {
        steering = false;
        if (dead) return;
        declinedSteer = expected;
        if (e.rpc) queue.unshift(...batch);
        else {
          // Нет гарантии, что запрос не дошёл: второй раз вслепую его не шлём
          delivery(attempts, "uncertain");
          queue.unshift(...batch.filter((b) => !b.message));
        }
        pump();
      },
    );
  };

  /** Отправить накопленное: вне хода — новый ход, в ходе — turn/steer. */
  function pump() {
    if (!ready || dead || stopping || waitingForAnswer || !queue.length || steering || over || cancelled) return;
    if (!active) void startTurn().catch((e: Error) => fatal(`Сбой сессии Codex: ${e.message}`));
    else if (!compacting && turnId && turnId !== declinedSteer) steer();
  }

  const sendInterrupt = () => {
    if (rpc && turnId) void rpc.call("turn/interrupt", { threadId, turnId }, CALL_MS).catch(() => undefined);
  };

  const completeStop = async (forced: boolean) => {
    if (dead || stopping) return;
    if (forced) note("Codex не подтвердил остановку. Снимаю процесс вместе с помощниками.");
    const problem = await shutdown();
    if (dead) return;
    if (problem) return fatal(problem);
    note(stoppedWords());
    if (!active) return finish();
    result(over ? "error_max_turns" : "error_during_execution");
  };

  const cancelTurn = () => {
    if (!active || stopping || cancelTimer) return;
    note("Останавливаю ход Codex и помощников.");
    stopAsking();
    if (waitingForAnswer) return void completeStop(false);
    sendInterrupt();
    cancelTimer = setTimeout(() => void completeStop(true), ctx.cancelWaitMs ?? 20e3);
    cancelTimer.unref();
  };

  /** Новый шаг хода: счёт до предела шагов. */
  const stepped = (fresh: boolean) => {
    if (!fresh) return;
    steps++;
    if (steps > maxSteps && !over) {
      over = true;
      cancelTurn();
    }
  };

  /**
   * Подсказка у лимита ходов: Run отдаёт её перехватом PostToolUse (сейчас только исполнителю), программе она уходит
   * сообщением в идущий ход (turn/steer) — как у Antigravity. Нет перехвата — ничего не происходит.
   */
  const afterTool = async (id: string, name: string) => {
    for (const group of options.hooks?.PostToolUse ?? []) {
      for (const hook of group.hooks) {
        const made = await hook({ hook_event_name: "PostToolUse", tool_name: name, tool_input: {}, session_id: threadId, cwd } as never, id, { signal: new AbortController().signal }).catch(() => null);
        const extra = (made as { hookSpecificOutput?: { additionalContext?: unknown } } | null)?.hookSpecificOutput?.additionalContext;
        if (typeof extra === "string" && extra && !dead) {
          queue.push({ blocks: inputOf(extra) });
          pump();
        }
      }
    }
  };

  /**
   * Вызов инструмента ядра из канала: тот же canUseTool, что у любого действия программы (decideTool запуска). Отказ
   * модель получает результатом вызова и продолжает ход сама.
   */
  const decideCore = async (name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<PipeDecision> => {
    if (!active || !turnId || dead || stopping || cancelled || over || !options.canUseTool) return { behavior: "deny", message: "Ход оборван или запуск остановлен: вызов не выполнен." };
    const res = await options.canUseTool(name, input, { signal, toolUseID: randomUUID() } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
    if (!signal.aborted && res?.behavior === "allow") return { behavior: "allow", ...(res.updatedInput ? { updatedInput: res.updatedInput } : {}) };
    return { behavior: "deny", message: res?.behavior === "deny" && res.message ? res.message : "Действие отклонено ядром Jarvis." };
  };
  /** Пока вызов ядра идёт (в том числе ждёт карточку), отмена хода и остановка его обрывают. */
  const holdCall = (abort: AbortController) => {
    asking.add(abort);
    return () => {
      asking.delete(abort);
      pump();
    };
  };

  /**
   * Перехват до инструмента (хук preToolUse через мост): тот же PreToolUse запуска, что у Claude Code (gateHook в
   * core/runner.ts — правила ядра, хранилище, предохранители, тормоз памяти, браузер). Отказ — отказ хука с причиной;
   * «спросить» — решение запуска (canUseTool: карточка или исход уровня допуска), шаг в ленте открывается до карточки.
   * Вызов из субагента программы (другой разговор) идёт с agent_id: то, что ждёт клика, ему закрыто, как субагенту Claude.
   */
  const gate = async (event: Record<string, unknown>, signal: AbortSignal): Promise<{ deny?: string }> => {
    if (!active || !turnId || dead || stopping || cancelled || over || !options.canUseTool) return { deny: "Ход оборван или запуск остановлен: вызов не выполнен." };
    let reason = "";
    const calls = hookCalls(event, cwd, servers, reads, why => { reason = why; });
    if (reason) return { deny: "Только чтение. Команда отклонена — " + reason };
    if (!calls) return { deny: "Ядро Jarvis не разобрало этот вызов (нет команды или файлов патча): он не выполнен." };
    const id = typeof event.tool_use_id === "string" && event.tool_use_id ? event.tool_use_id.slice(0, 200) : randomUUID();
    const from = typeof event.session_id === "string" ? event.session_id : "";
    const sub = !!from && !!threadId && from !== threadId;
    if (!sub && event.turn_id && event.turn_id !== turnId) return { deny: "Вызов не относится к текущему ходу." };
    let asked = false;
    for (const [i, c] of calls.entries()) {
      // 0.180.0 соединяет имя пространства и инструмента в PreToolUse без точки.
      if (/^(?:collaboration\.?)?spawn_agent$/.test(c.name)) {
        const requested = c.input.reasoning_effort;
        const target = typeof c.input.model === "string" ? c.input.model : model;
        if (requested != null && (!ordinaryEffort(requested) || ctx.effectiveEffort(target, requested) !== requested))
          return { deny: "Оставь reasoning_effort субагента незаданным. Уровень выберет Jarvis." };
      }
      for (const group of pre) {
        for (const hook of group.hooks) {
          const made = (await hook({ hook_event_name: "PreToolUse", tool_name: c.name, tool_input: c.input, tool_use_id: id, session_id: threadId, cwd, ...(sub ? { agent_id: from } : {}) } as never, id, { signal })) as {
            hookSpecificOutput?: { permissionDecision?: unknown; permissionDecisionReason?: unknown };
          };
          if (signal.aborted) return { deny: "Ход прерван." };
          const out = made?.hookSpecificOutput;
          const reason = typeof out?.permissionDecisionReason === "string" ? out.permissionDecisionReason : "";
          if (out?.permissionDecision === "deny") return { deny: reason || "Действие отклонено ядром Jarvis." };
          if (out?.permissionDecision !== "ask") continue;
          if (!sub) stepped(feed.start(id, c));
          if (signal.aborted) return { deny: "Ход прерван." };
          const res = await options.canUseTool(c.name, c.input, { signal, toolUseID: calls.length > 1 ? `${id}#${i}` : id } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
          if (dead || signal.aborted) return { deny: "Вызов отменён: ход оборван или запуск остановлен." };
          if (res?.behavior !== "allow") return { deny: res?.behavior === "deny" && res.message ? res.message : "Действие отклонено ядром Jarvis." };
          asked = true;
        }
      }
    }
    // Вызов прошёл перехват: своё одобрение того же вызова (проверка «опасной команды» самой программы, выход из песочницы)
    // ядро не спрашивает второй раз. У разведки и плана — только после решения запуска: запись там судит оно, а не перехват
    if (!reads || asked) cleared.add(id);
    return {};
  };

  /** Только ответ на наш turn/start определяет id хода. */
  const ours = (params: Record<string, unknown>): boolean => {
    if (dead || stopping || !active || params.threadId !== threadId) return false;
    const id = typeof params.turnId === "string" ? params.turnId : String(obj(params.turn)?.id ?? "");
    if (!id || stale.has(id)) return false;
    return id === turnId;
  };

  const askOwner = async (card: NonNullable<ReturnType<typeof questionsOf>>, id: string, abort: AbortController) => {
    asking.add(abort);
    try {
      const res = await options.canUseTool!("AskUserQuestion", card.input, { signal: abort.signal, toolUseID: id } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
      return !abort.signal.aborted && res?.behavior === "allow" ? res.updatedInput?.answers : null;
    } finally {
      asking.delete(abort);
    }
  };

  // Пока есть вопросы Astra, итог успешного turn не заканчивает работу Run.
  // Поздние ответы идут следующим turn того же разговора, с общим счётчиком шагов.
  const asyncQuestions = async (item: Record<string, unknown>) => {
    if (!Array.isArray(item.questions) || !item.id || !options.canUseTool) return;
    const card = questionsOf(item.questions.map((q, i) => ({
      id: String(i), question: obj(q)?.title,
      options: Array.isArray(q?.options) ? q.options.map((label: unknown) => ({ label })) : [],
    })), note);
    if (!card) return;
    const expectedTurnId = turnId;
    const abort = new AbortController();
    asyncCards.add(abort);
    try {
      const answers = await askOwner(card, String(item.id), abort);
      if (abort.signal.aborted || !rpc || cancelled || over || dead || stopping) return;
      const answer = answers ? JSON.stringify(answers) : "Владелец отменил вопрос.";
      const blocks = inputOf("Ответ на вопросы: " + answer);
      if (!waitingForAnswer && expectedTurnId === turnId) {
        try {
          await rpc.call("turn/steer", { threadId, expectedTurnId, input: blocks }, CALL_MS);
          return;
        } catch (e) {
          if (!(e as AcpError).rpc) throw e;
        }
      }
      queue.push({ blocks });
    } catch {
      if (!abort.signal.aborted) note("Codex не подтвердил получение ответа на вопрос.");
    } finally {
      asyncCards.delete(abort);
      if (waitingForAnswer && !asyncCards.size && !dead && !stopping && !cancelled && !over) {
        if (queue.length) void startTurn().catch((e: Error) => fatal(e.message));
        else result("success");
      }
    }
  };

  const notify = (method: string, params: Record<string, unknown>) => {
    if (dead || stopping) return;
    if (method === "serverRequest/resolved" && params.threadId === threadId) {
      questions.get(params.requestId)?.abort();
      return;
    }
    if (starting && params.threadId === threadId && (method === "turn/started" || method === "turn/completed")) {
      pendingEvents.push([method, params]);
      return;
    }
    if (method === "turn/started" && (!active || params.threadId === threadId)) {
      const id = obj(params.turn)?.id;
      if (compacting && active && !turnId && typeof id === "string" && id && !stale.has(id)) {
        turnId = id;
        if (cancelled || over) sendInterrupt();
        return;
      }
      if (id === turnId && active && turnId) return;
      note("Codex начал ход без команды Jarvis. Останавливаю его и помощников.");
      cancelled = true;
      if (id && rpc) void rpc.call("turn/interrupt", { threadId: params.threadId, turnId: id }, CALL_MS).catch(() => undefined);
      void completeStop(false);
      return;
    }
    // Лимит программа шлёт и между ходами: это замер подписки, а не событие хода
    if (method === "account/rateLimits/updated") {
      const lim = readLimits(params);
      if (active && !cancelled) p.run?.job?.sample(lim, true);
      if (lim.windows.length || lim.reached) {
        const signal = noteLimits(lim);
        const used = Math.max(...signal.windows.map((w) => w.usedPct ?? -1));
        const guard = p.run?.guardPct?.() ?? 100;
        const crossing = previousPct < guard && used >= guard;
        if (used >= 0) previousPct = used;
        if (active && !cancelled && (signal.rejected || (crossing && turnProblem(admitted, used, true)))) {
          threshold = !signal.rejected;
          limitReason = threshold ? `Расход дошёл до порога ${guard} % (ChatGPT, сейчас ${used} %).` : "Лимит подписки ChatGPT исчерпан.";
          cancelled = true;
          over = false;
          cancelTurn();
        }
      }
      return;
    }
    // Упавший хук программа не считает отказом и пускает вызов дальше (проба 12.12): перехват ядра не сработал — запуск
    // снимается, что бы это ни был за разговор процесса (свой или субагент). «stopped» — хук снят прерыванием хода, не сбой
    const hook = method === "hook/completed" ? obj(params.run) : null;
    if (gated && hook?.eventName === "preToolUse" && hook.status === "failed")
      return fatal(`Перехват ядра Jarvis у Codex не сработал (хук: ${String(hook.status)}): вызов мог пройти без решения ядра, поэтому запуск остановлен. Продолжить — новым сообщением.`);
    if (!ours(params)) return;
    if (compacting && method.startsWith("item/") && obj(params.item)?.type !== "contextCompaction") {
      note("Вместо сжатия Codex начал другое действие. Останавливаю.");
      cancelled = true;
      return cancelTurn();
    }
    if (cancelled || over) {
      if (method === "turn/completed") void completeStop(false);
      return;
    }
    if (method === "item/agentMessage/delta") feed.delta(String(params.itemId ?? ""), typeof params.delta === "string" ? params.delta : "");
    else if (method === "item/reasoning/summaryTextDelta") feed.think(String(params.itemId ?? ""), typeof params.delta === "string" ? params.delta : "", params.summaryIndex);
    else if (method === "turn/plan/updated") feed.plan(params.plan);
    else if (method === "item/started" || method === "item/completed") {
      const item = obj(params.item);
      if (!item) return;
      if (item.type === "sleep") {
        p.run?.job?.sleep(method === "item/started" ? Number(item.durationMs) : 0);
        return;
      }
      if (method === "item/completed" && item.type === "agentMessage" && item.delivery === "async") void asyncQuestions(item);
      if (typeof item.id === "string") items.set(item.id, item);
      stepped(method === "item/started" ? feed.started(item) : feed.completed(item));
      const step = method === "item/completed" ? stepOf(item) : null;
      if (step && typeof item.id === "string") void afterTool(item.id, step.name);
    } else if (method === "thread/tokenUsage/updated") {
      const usage = obj(params.tokenUsage);
      const used = obj(usage?.last)?.inputTokens;
      feed.context(used);
      if (typeof used === "number" && used > 0) emit({ type: "context", used });
      feed.spent(obj(usage?.total)?.outputTokens, obj(usage?.last)?.outputTokens);
      const size = usage?.modelContextWindow;
      if (typeof size === "number" && size > 0 && size !== window) {
        window = size;
        if (model) ctx.onWindow(model, window);
        emit({ type: "window", window });
      }
      p.run?.usage?.(threadId, obj(usage?.total));
    }
    else if (method === "turn/completed") {
      const turn = obj(params.turn) ?? {};
      if (turn.status === "completed" && asyncCards.size) {
        waitingForAnswer = true;
        if (turnId) stale.add(turnId);
        turnId = null;
        for (const a of asking) if (!asyncCards.has(a)) a.abort();
      } else if (turn.status === "completed") result("success");
      else if (turn.status === "failed") failTurn(turn.error);
      else result(over ? "error_max_turns" : "error_during_execution");
    }
  };

  /** Решение ядра по одному вызову: allow, deny (с причиной) или отмена (остановка, отмена хода). */
  const decide = async (ask: Ask, id: string, abort: AbortController): Promise<"allow" | "cancel" | string> => {
    const res = await options.canUseTool!(ask.name, ask.input, { signal: abort.signal, toolUseID: id } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
    if (dead || cancelled || over || abort.signal.aborted) return "cancel";
    if (res?.behavior === "allow") return "allow";
    return res?.behavior === "deny" && res.message ? res.message : "действие отклонено";
  };

  /**
   * Встречный запрос программы. Одобрение — только для идущего хода и только с полным запросом; остальные запросы
   * (MCP, обновление токенов, старые виды одобрения) — отказ протокола.
   */
  const request = async (method: string, params: Record<string, unknown>, requestId: unknown): Promise<unknown> => {
    if (compacting) throw new Error("Во время сжатия инструменты закрыты");
    if (method === "item/tool/requestUserInput") {
      const empty = { answers: {} };
      if (!ours(params) || cancelled || over || !params.itemId || !options.canUseTool) return empty;
      const card = questionsOf(params.questions, note);
      if (!card) return empty;
      const abort = new AbortController();
      questions.set(requestId, abort);
      try {
        return card.reply(await askOwner(card, String(params.itemId), abort));
      } catch {
        return empty;
      } finally {
        questions.delete(requestId);
      }
    }
    const perms = method === "item/permissions/requestApproval";
    const no = perms ? NO_PERMISSIONS : DECLINE;
    if (!["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"].includes(method)) throw new Error("не поддерживается");
    if (!ours(params)) return perms ? NO_PERMISSIONS : CANCEL;
    if (cancelled || over) return perms ? NO_PERMISSIONS : CANCEL;
    const itemId = String(params.itemId ?? "");
    const asks =
      method === "item/commandExecution/requestApproval"
        ? [commandAsk(params, cwd, reads)]
        : method === "item/fileChange/requestApproval"
          ? (fileAsks(items.get(itemId) ?? null, params) ?? [null])
          : [permissionsAsk(params)];
    // Неполный запрос — отказ без карточки: ядро не судит то, чего не видит целиком
    if (!itemId || !options.canUseTool || asks.some((a) => !a)) return no;
    // Тот же вызов перехват уже отдал решению запуска, и оно разрешило: второй карточки нет. Права песочницы так не выдаются
    if (!perms && cleared.delete(itemId) && !(reads && asks[0]?.name === "CodexCommand")) return ACCEPT;
    const abort = new AbortController();
    asking.add(abort);
    try {
      // Шаг в ленте до решения: карточка владельца показывает действие, которое уже видно в ленте
      stepped(feed.start(itemId, asks[0]!));
      if (abort.signal.aborted) return perms ? NO_PERMISSIONS : CANCEL;
      for (const [i, ask] of (asks as Ask[]).entries()) {
        const said = await decide(ask, asks.length > 1 ? `${itemId}#${i}` : itemId, abort);
        if (said === "cancel") return perms ? NO_PERMISSIONS : CANCEL;
        if (said !== "allow") {
          // Отказ ядра модель узнаёт сообщением в тот же ход: решение протокола причины не несёт
          queue.push({ blocks: inputOf(`Сообщение ядра Jarvis, а не новое поручение. Действие отклонено и не выполнено: ${said}\nНе повторяй его и не обходи другим способом. Продолжай задачу без него; если без него нельзя — закончи и назови в отчёте, что отклонено.`) });
          return no;
        }
      }
      if (!perms) return ACCEPT;
      const want = obj(params.permissions) ?? {};
      return { permissions: { ...(want.network ? { network: want.network } : {}), ...(want.fileSystem ? { fileSystem: want.fileSystem } : {}) }, scope: "turn" };
    } catch {
      // Сбой обработчика отказа не ослабляет
      return no;
    } finally {
      asking.delete(abort);
      pump();
    }
  };

  /** Начало разговора и каждая смена уровня: панель показывает уровень, с которым ходы идут на самом деле. */
  const announce = () => emit({ type: "system", subtype: "init", session_id: threadId, apiKeySource: "none", effort: effort() });

  const boot = async () => {
    const barrier = p.run?.shutdown;
    if (barrier?.pending) {
      let problem = await barrier.pending;
      if (problem && barrier.recheck) problem = await (barrier.pending = barrier.recheck());
      if (problem) throw new Error(problem);
      barrier.pending = barrier.recheck = undefined;
    }
    if (dead) return;
    const sandbox = await ctx.sandboxReady().catch((e: Error) => {
      throw new Error(`не удалось узнать, готова ли песочница Windows (${e.message}). Без ответа ядро не решает, какой доступ дать: запуск не начат. Отправь сообщение ещё раз.`);
    });
    if (dead) return;
    const pipe = ctx.d.pipe ?? toolPipe;
    // Ключ перехвата — в окружение процесса: команду хука программа запускает с окружением своей сессии (проба 12.12)
    const gateKey = gated ? await pipe.open({ server: "gate", tools: [], decide: decideCore, hold: holdCall, gate }) : null;
    if (gateKey) keys.push(gateKey);
    if (dead) return void gateKey?.revoke();
    // Ведущий без готовой песочницы — без оболочки, как было; исполнитель оболочку получает всегда (разведке и плану без
    // песочницы программа спрашивает ядро о каждой команде)
    spawnedAt = Date.now() - 1000;
    const child = startServer(ctx.d, ctx.exe, ctx.home, sandbox || worker ? [] : NO_SHELL, { ...gateKey?.env, ...tempEnv(options.env?.TEMP) });
    childExited = () => exited || child.exitCode != null || child.signalCode != null;
    pid = child.pid;
    if (pid) p.proc?.spawned(pid);
    rpc = new CodexRpc(child, {
      notify,
      request,
      exit: (code, stderr) => {
        if (!exited && pid) p.proc?.exited(pid);
        exited = true;
        if (stopping) return;
        const tail = stderr.replace(/\s+/g, " ").trim().slice(-240);
        finish(new Error(`Программа Codex завершилась посреди работы (код выхода ${code ?? "нет"}).${tail ? ` Её слова: ${tail}` : ""}`));
      },
    });
    await rpc.call("initialize", { clientInfo: { name: "jarvis", title: "Jarvis", version: "1" }, capabilities: null }, 20e3);
    rpc.notice("initialized");
    // Вход проверяется до запроса к модели: не ChatGPT — запуск не начат, Run останавливает его по apiKeySource
    const { account, problem } = accountOf(await rpc.call("account/read", { refreshToken: false }, 20e3));
    if (dead) return;
    ctx.signedIn(!!account);
    if (!account) {
      emit({ type: "failure", kind: "auth", text: signInText("ChatGPT") });
      return finish(new SignInError("ChatGPT", "Профиль Codex у Jarvis не вошёл в ChatGPT: запуск не начат."));
    }
    if (problem) {
      emit({ type: "system", subtype: "init", session_id: options.resume ?? "", apiKeySource: `Codex: вход ${account.kind}, а не ChatGPT` });
      return finish();
    }
    // Ссылка на уровень («tier:mid») доходит сюда, когда ядро стартовало и каталога ещё не спрашивало: модель уровня
    // берётся из каталога аккаунта, а не уходит программе сырой (она отклонила бы ход как неизвестную модель)
    const tier = model ? parseTier(model) : null;
    if (tier) {
      model = ctx.tierModel(tier) ?? ctx.tierModel(tier, await listModels(rpc, CALL_MS));
      if (dead) return;
      if (!model) throw new Error(`У аккаунта ChatGPT нет модели для уровня ${tier}: запуск не начат. Выбери модель в настройках ведущего.`);
    }
    const append = typeof options.systemPrompt === "object" && options.systemPrompt && "append" in options.systemPrompt && typeof options.systemPrompt.append === "string" ? options.systemPrompt.append.trim() : "";
    // Уровень субагента нужен уже в thread/start и thread/resume, включая холодный старт.
    let base = model ? ctx.defaultEffort(model) : undefined;
    if (model && base === undefined) {
      base = ctx.defaultEffort(model, await listModels(rpc, CALL_MS).catch(() => null));
      if (dead) return;
    }
    const subLevel = worker && !reads ? ctx.effectiveEffort(model, null) : null;
    const instructions = subLevel ? [append, `При spawn_agent оставляй reasoning_effort пустым. Jarvis задаёт субагентам уровень ${subLevel}. Не понижай его и не включай платные режимы.`].filter(Boolean).join("\n") : append;
    const made = await coreServers(options, gated, (server, tools) => pipe.open({ server, tools, decide: decideCore, hold: holdCall }));
    keys.push(...made.keys);
    // Процесс сняли, пока открывался канал: ключи — сразу в отзыв, finish уже прошёл
    if (dead || stopping) return void keys.forEach((k) => k.revoke());
    servers = Object.keys(made.config);
    const hook = gated ? gateHook(process.execPath, BRIDGE, ctx.home) : null;
    hookCommand = hook?.command ?? "";
    const mode = !worker || reads ? "read-only" : sandbox ? "workspace-write" : "danger-full-access";
    const config: Record<string, unknown> = {
      web_search: "live",
      // Свои субагенты программы — исполнителю с правками (решение владельца 12.12); у ведущего и ролей на чтение их нет
      ...(subLevel ? { agents: { enabled: true, max_concurrent_threads_per_session: 4, max_depth: 1, default_subagent_reasoning_effort: subLevel } } : {}),
      ...(mode === "workspace-write" ? { sandbox_workspace_write: { network_access: true } } : {}),
      ...(servers.length ? { mcp_servers: made.config } : {}),
      ...(hook ? { hooks: hook.config } : {}),
      // Скиллы исполнителю называет ядро (core/skills.ts), ведущему они не положены: свой список программы и её
      // встроенные скиллы выключены
      ...NO_SKILLS,
    };
    const params = {
      ...(model ? { model } : {}),
      cwd,
      approvalPolicy: worker ? "on-request" : "untrusted",
      approvalsReviewer: "user",
      sandbox: mode,
      ...(instructions ? { developerInstructions: instructions } : {}),
      config,
    };
    const client = rpc;
    const open = (p: typeof params) => (options.resume ? client.call("thread/resume", { threadId: options.resume, ...p }, CALL_MS) : client.call("thread/start", p, CALL_MS));
    // Версия программы, которая этих полей не знает и отвергает настройку, работает без них: лишний список скиллов —
    // не повод не начать запуск
    const res = await open(params).catch((e: Error) => {
      if (dead || !/skills|include_instructions|bundled/i.test(e.message)) throw e;
      const { skills: _, ...rest } = config;
      return open({ ...params, config: rest });
    });
    if (dead || stopping) return;
    threadId = String(obj(res?.thread)?.id ?? "");
    if (!threadId) throw new Error("Программа Codex не назвала id разговора.");
    // Одобрения решает ядро: разговор, где их решает субагент программы (auto_review), не начинается
    if (res.approvalsReviewer !== undefined && res.approvalsReviewer !== "user")
      throw new Error(`Программа Codex отдала одобрения своему проверяющему (${String(res.approvalsReviewer).slice(0, 40)}), а не ядру Jarvis: запуск не начат.`);
    // Перехват ядра у разговора включён и доверен: хук без доверия программа молча не запускает (проба 12.12)
    if (hook) {
      const why = hookProblem(hookCommand, await rpc.call("hooks/list", { threadId }, CALL_MS));
      if (dead) return;
      if (why) throw new Error(`перехват ядра Jarvis не принят программой: ${why}. Запуск не начат.`);
    }
    // Мост инструментов ядра виден у разговора до первого хода: иначе ведущий без своих инструментов, запуск не начат
    for (const [name, want] of made.declared) {
      const status = await rpc.call("mcpServerStatus/list", { threadId, serverName: name, detail: "toolsAndAuthOnly" }, CALL_MS);
      if (dead) return;
      const why = bridgeProblem(name, want, status);
      if (why) throw new Error(`мост инструментов ядра Jarvis не поднялся: ${why}. Запуск не начат.`);
    }
    // Модель без явного выбора называет сама программа. Каталог её не знает — он спрашивается один раз, до первого хода
    if (p.run?.job && (res.model !== model || !model)) throw new Error("Программа не подтвердила модель долгой работы.");
    if (!model && typeof res.model === "string" && res.model) {
      model = res.model;
      base = ctx.defaultEffort(model);
      if (base === undefined) base = ctx.defaultEffort(model, await listModels(rpc, CALL_MS).catch(() => null));
      if (dead) return;
    }
    if (p.run?.job && model && !ctx.hasPersistent(model)) throw new Error("У модели больше нет Persistent.");
    own = ownLevel(base, res.reasoningEffort);
    if (dead || stopping) return;
    announce();
    ready = true;
    if (dropped.length) {
      delivery(ids(dropped), "rejected");
      dropped = [];
      turnStarted = Date.now();
      result("error_during_execution");
    } else if (inputDone && !queue.length) finish();
    else pump();
  };

  void boot().catch((e: Error) => { if (!stopping) fatal(`Codex не запустился: ${e.message}`); });
  void (async () => {
    try {
      for await (const m of p.prompt) {
        if (dead) return;
        queue.push({ blocks: inputOf(m.message.content), message: m });
        pump();
      }
    } finally {
      // Конец очереди сообщений — конец работы процесса: идущий ход доходит до итога, потом процесс снимается
      inputDone = true;
      if (ready && !active && !queue.length) finish();
    }
  })();

  return {
    [Symbol.asyncIterator]: () => out[Symbol.asyncIterator](),
    async mcpServerStatus() {
      if (!ready || !rpc || dead) throw new Error("Разговор ещё не готов");
      return Promise.all(servers.map(async name => {
        const status = await rpc!.call("mcpServerStatus/list", { threadId, serverName: name, detail: "toolsAndAuthOnly" }, CALL_MS);
        const row = Array.isArray(status.data) && status.data.find(x => x?.name === name);
        if (row?.toolsError) return { name, status: "failed" as const, error: String(row.toolsError) };
        const state = row?.runtimeStatus;
        return { name, status: state === "connected" || state === "failed" || state === "disabled" ? state
          : state === "starting" ? "pending" : "unknown" };
      }));
    },
    async interrupt() {
      if (dead || stopping) return;
      // Программа ещё поднимается: прерванное не уходит модели, а сообщения после прерывания идут как обычно
      if (!ready) return void dropped.push(...queue.splice(0));
      if (!active) return;
      if (p.run?.shutdown) p.run.shutdown.holding = true;
      cancelled = true;
      over = false;
      cancelTurn();
    },
    close: () => finish(),
    // Режим одобрения у Codex один — untrusted, решает ядро; режима плана с утверждением у программы нет
    setPermissionMode: async () => undefined,
    async setModel(next) {
      model = next ?? null;
      // До готовности уровень модели посчитает подъём разговора
      if (!ready || dead) return;
      own = ownLevel(model ? ctx.defaultEffort(model) : undefined);
      announce();
    },
    async setModes(next) {
      if (next.on.length) throw new Error("у Codex таких переключателей нет");
      picked = next.effort;
      speed = next.speed;
      if (ready && !dead) announce();
    },
  };
}
