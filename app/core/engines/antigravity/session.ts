// Один процесс «agy acp» как сессия движка: рукопожатие, сообщения запуску, запросы разрешения, лимит шагов, конец
// хода. Наружу — сообщения Agent SDK, которыми говорит Run; на каждый запрос разрешения зовётся options.canUseTool,
// то есть тот же decideTool, что у Claude Code. Что во что переводится — translate.ts, файлы на диске — setup.ts.
//
// Сверено живыми пробами 2026-11-25 и 2026-11-28 (agy 1.5.17–1.5.18, research/neon-engine/README.md):
// - запрос разрешения (session/request_permission) приходит до выполнения; отказ, ошибка и молчание действие не
//   пропускают; отказ обрывает весь ход (end_turn сразу после него), поэтому после отказа движок продолжает ход сам;
// - второй session/prompt посреди хода не дописывается к ходу, а вытесняет его: прежний запрос сразу получает
//   end_turn без текста, работа продолжается новым ходом. Такой end_turn — не итог;
// - session/cancel кончает ход со stopReason cancelled; session/resume в новом процессе поднимает разговор;
// - тариф подписки — _meta.antigravity.tier в ответе session/new и session/resume; рамка исполнителя доходит до
//   модели полем _meta.antigravity.systemPrompt.append;
// - модель, уровень мышления и режим ставит session/set_config_option (model — семья, thought_level, mode);
// - ask_question кончает ход вопросом в тексте ответа: вызов остаётся без ответа.
import fs from "node:fs";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { tempEnv } from "../../run-temp.ts";
import { randomUUID } from "node:crypto";
import { turnProblem } from "../../admission.ts";
import type { Capture, Catalog } from "../../capabilities.ts";
import { compactRequests } from "../../session-tools.ts";
import { settingRoots } from "../../owned.ts";
import { CATALOG, defaultFamily, defaultLevel, type Family } from "../../antigravity/models.ts";
import { envRef, exitText, killTree, lastWords, PROGRAM, programEnv, programReady, start, troubleOf, type ProgramDeps } from "../../antigravity/program.ts";
import { BRIDGE, toolPipe, type PipeDecision, type PipeKey, type PipeOpen, type ToolPipe } from "../../tools/pipe.ts";
import { Channel } from "../channel.ts";
import { coreToolsOf } from "../coretools.ts";
import { SignInError, signInText } from "../signin.ts";
import type { EngineEvent, EngineProcHooks, EngineSession } from "../types.ts";
import { Acp, type AcpError } from "./acp.ts";
import { dirProblem, hookLoaded, nodeProblem, prepareDir, projectAgents } from "./setup.ts";
import { CLOSED_TOOLS, Feed, isQuiet, isSubCall, promptBlocks, toolInput, toolName } from "./translate.ts";
import { WRAP_DENY } from "../../policy.ts";

/** Переменная окружения с путём к папке настроек движка: в командной строке стоит только её имя. */
const DIR_VAR = "ENGINE_GEMINI_DIR";
/**
 * Командная строка целиком из констант. Никогда: --dangerously-skip-permissions, --continue, режим auto программы —
 * всё решает ядро. Песочницы нет: сборке и установке пакетов нужны сеть и запись. Новый аргумент — только с проверкой
 * в core/check.ts.
 */
export const ACP_LINE = `${PROGRAM} acp --gemini-dir ${envRef(DIR_VAR)}`;
/** Имя, под которым настройки программы в папке проекта уходят на решение ядру: незнакомый инструмент у исполнителя — карточка. */
export const AGENTS_GATE = "AgentsFolder";
/** Сколько раз подряд движок сам продолжает ход после отказа. Шаги продолжений идут в общий счёт лимита. */
const CONTINUE_MAX = 20;
/** Напоминание в ходе-отчёте, когда модель всё же вызвала инструмент: вместо «продолжай задачу без него». */
export const WRAP_AGAIN = "Сообщение ядра Jarvis: инструменты в этом ходе закрыты, работу не продолжай. Одним сообщением напиши отчёт по тому, что уже видел: что сделано, что осталось.";
export interface SessionCtx {
  capture?: Capture;
  d: ProgramDeps;
  /** Папка настроек движка и временная папка системы (подменяются в проверках). */
  dir: string;
  /** Домашняя папка: скиллы в её общих папках агентов программа нашла бы сама. */
  home: string;
  tmp: string;
  /** Семьи моделей по последнему списку программы: уровень по умолчанию берётся из них. */
  families: () => Family[];
  /** Настройки программы в папке проекта, которые владелец уже разрешил этому ядру: папка проекта → их полное содержимое. */
  approved: Map<string, string>;
  /** Программа сказала, вошла ли она в аккаунт Google: движок помнит это для готовности. */
  signedIn(yes: boolean): void;
  /** Программа назвала окно контекста модели (usage_update.size), токенов. */
  onWindow(model: string, tokens: number): void;
  /** Сколько ждать конца хода после отмены, прежде чем закрыть его самим. Подмена в проверках. */
  cancelWaitMs?: number;
  /** Канал инструментов ядра (core/tools/pipe.ts). Подмена в проверках; по умолчанию — общий канал процесса ядра. */
  pipe?: ToolPipe;
}

/** ACP называет отдельно список семей и список уровней сессии, без таблицы «семья → уровни». */
export function sessionCatalog(options: unknown, commands: unknown): Catalog | null {
  if (!Array.isArray(options) || !Array.isArray(commands) || !commands.length) return null;
  const models = options.find(o => o?.id === "model")?.options;
  const levels = options.find(o => o?.id === "thought_level")?.options;
  if (!Array.isArray(models) || !Array.isArray(levels) || !levels.length || !models.every(m => m?.value && m.name)) return null;
  return {
    models: models.filter(m => CATALOG.offered(m.value)).map(m => ({ id: m.value, title: m.name, levels: [], speeds: [] })),
    sessionLevels: levels.map(l => l?.value), commands: commands.map(c => c?.name), methods: [],
  };
}

/**
 * MCP-серверы ядра (инструменты ведущего, лист вопросов, сообщение о проблеме) живут внутри процесса ядра. Программе
 * вместо каждого уходит мост (engines/bridge.mjs) с ключом запуска в окружении: объявления и каждый вызов он берёт у
 * ядра по каналу, а ядро решает вызов политикой запуска и возвращает настоящий результат обработчика. Серверы другого
 * вида (MCP владельца) программе не передаются (traits.ownerMcp).
 */
async function coreServers(options: Options, pipe: ToolPipe, call: Pick<PipeOpen, "decide" | "hold">): Promise<{ acp: unknown[]; names: string[]; tools: Set<string>; keys: PipeKey[] }> {
  const acp: unknown[] = [];
  const names: string[] = [];
  const tools = new Set<string>();
  const keys: PipeKey[] = [];
  for (const [name, cfg] of Object.entries(options.mcpServers ?? {})) {
    const own = coreToolsOf(cfg);
    if (!own || !/^[a-z][a-z0-9]{0,30}$/.test(name)) continue;
    for (const t of own) tools.add(`mcp__${name}__${t.name}`);
    const key = await pipe.open({ server: name, tools: own, ...call });
    keys.push(key);
    acp.push({ name, command: process.execPath, args: [BRIDGE], env: Object.entries(key.env).map(([n, value]) => ({ name: n, value })) });
    names.push(name);
  }
  return { acp, names, tools, keys };
}

const CANCELLED = { outcome: { outcome: "cancelled" } };
/**
 * Отказ программы взять сообщение в ход, который ждёт ответа на разрешение (agy 1.5.30 и 1.6.4, запуски 15 и 28.12.2026): «Can't add
 * this prompt to session …: the running prompt is waiting for a permission or question answer; answer it …, then send this
 * prompt again». Порядок записи этого не исключает: свой запрос программа могла уже отправить, а ответ — ещё не учесть.
 */
const BUSY = /running prompt is waiting for a permission/i;

/** proc — учёт ресурсов (core/resources.ts): корень дерева процессов agy, когда поднят и когда вышел. */
export function openSession(p: { prompt: AsyncIterable<SDKUserMessage>; options: Options; proc?: EngineProcHooks }, ctx: SessionCtx): EngineSession {
  let commands: { name: string; description: string; argumentHint: string }[] = [];
  let contextUsed = 0;
  const early = new Map<string, typeof commands>();
  const { options } = p;
  const cwd = options.cwd ?? process.cwd();
  const maxSteps = options.maxTurns ?? 150;
  const out = new Channel<EngineEvent>();
  const emit = (m: Record<string, unknown>) => out.push(m as unknown as EngineEvent);

  let acp: Acp | null = null;
  let sessionId = "";
  let catalog: { version: unknown; options: unknown } | undefined;
  let catalogCommands: { session: unknown; list: unknown } | undefined;
  const report = () => {
    const info = catalog, update = catalogCommands;
    if (info && update && update.session === sessionId)
      void ctx.capture?.(info.version, () => sessionCatalog(info.options, update.list));
  };
  let feed = new Feed(emit, []);
  /** Инструменты ядра запуска (mcp__<сервер>__<имя>): их запрос разрешения пропускается, решает ядро в канале. */
  let core = new Set<string>();
  /** Ключи запуска в канале ядра: отзываются вместе с процессом. */
  let keys: PipeKey[] = [];
  let servers: string[] = [];
  let mark = "";
  let spawnedAt = 0;
  let markOk = false;
  /** Сессия поднята и настроена: сообщения можно отправлять. */
  let ready = false;
  /** Процесс снят или снимается: дальше ничего не отправляется и не отдаётся. */
  let dead = false;
  let inputDone = false;
  /** Сообщения запуску, которые модель ещё не получила. Без message — подсказка ядра к идущему ходу. */
  type Queued = { content: unknown; message?: SDKUserMessage };
  let queue: Queued[] = [];
  /** Подсказки, которых модель не увидела до конца хода: их забирает Run (unheard), сами они хода не начинают. */
  let late: string[] = [];
  /** Сообщения, которые прервали до готовности сессии: модели они не уходят, ход закрывается после подъёма. */
  let dropped: Queued[] = [];
  const ids = (batch: Queued[]) => batch.flatMap((b) => (b.message?.uuid ? [b.message.uuid] : []));
  /** Отправленный session/prompt; mid — послан в идущий ход. Подтверждать можно только тот, на который пришёл ответ. */
  type Prompt = { batch: Queued[]; attempts: string[]; mid: boolean };
  /** Запрос, по которому идёт ход: ответ на любой другой — не итог. */
  let running: Prompt | null = null;
  /** Послан в идущий ход, и программа ещё не сказала, взяла его (тогда running вытеснен) или отклонила. */
  let offered: Prompt | null = null;
  /** Программа отклонила сообщение, потому что ждёт ответа на разрешение: снова — после её следующего шага (moved). */
  let declined = false;
  let accepted: string[] = [];
  /** Идёт ход: отправлен запрос, итога по нему Run ещё не получил. */
  let active = false;
  let turnStarted = 0;
  let steps = 0;
  /** Лимит шагов исчерпан: ход отменён движком. */
  let over = false;
  /** Ход прерван снаружи (interrupt). */
  let cancelled = false;
  let cancelTimer: NodeJS.Timeout | null = null;
  /** Отказы этого хода, о которых модель узнает из продолжения. */
  let denied: string[] = [];
  /** В этом ходе ядро отказало вызову как в ходе-отчёте (WRAP_DENY): продолжения задачи после отказа нет. */
  let wrapUp = false;
  /** Напоминание «только отчёт текстом» в этом ходе уже ушло: второго нет. */
  let wrapAsked = false;
  let continues = 0;
  let outTokens = 0;
  /** Вызовы, на которые ядро ответило «можно». Завершённый вызов не из этого набора — хук движка не работает. */
  const allowed = new Set<string>();
  /** Открытые запросы разрешения: пока хоть один открыт, новое сообщение программе не уходит. */
  const asking = new Set<AbortController>();

  const kill = () => {
    acp?.end();
    if (acp?.pid) killTree(ctx.d, acp.pid);
  };
  const stopAsking = () => {
    for (const a of asking) a.abort();
  };
  /** Снять процесс и закончить поток: штатно или с ошибкой, которую Run покажет как падение сессии. */
  const finish = (error?: Error) => {
    if (dead) return;
    const unsent = ids([...dropped, ...queue]);
    if (unsent.length) emit({ type: "delivery", attempts: unsent, state: "rejected" });
    dead = true;
    if (cancelTimer) clearTimeout(cancelTimer);
    stopAsking();
    // Ключ умирает вместе с запуском: мост, который программа ещё держит, получит отказ
    for (const k of keys) k.revoke();
    kill();
    out.end(error);
  };
  const fatal = (message: string) => finish(new Error(message));
  /**
   * Ошибка по словам программы: не вошла в аккаунт — причина auth уходит до самого сбоя, а ошибка — SignInError с просьбой
   * войти впереди text. Узнаётся только по словам программы (troubleOf): молчание и чужая ошибка входом не считаются.
   */
  const troubled = (words: string, text: string): Error => {
    if (troubleOf(words)?.code !== "auth") return new Error(text);
    ctx.signedIn(false);
    if (!dead) emit({ type: "failure", kind: "auth", text: signInText("Gemini") });
    return new SignInError("Gemini", text);
  };

  /** Отложить подсказки, про которые программа не ответила, что взяла их: дальше их отдаёт только unheard. */
  const setAside = () => {
    late.push(...[...(offered?.batch ?? []), ...queue].filter((c) => !c.message).map((c) => String(c.content)));
    if (offered) offered.batch = offered.batch.filter((c) => c.message);
    queue = queue.filter((c) => c.message);
  };

  const result = (subtype: "success" | "error_max_turns" | "error_during_execution", error?: string) => {
    if (cancelTimer) clearTimeout(cancelTimer);
    cancelTimer = null;
    feed.closeText(outTokens);
    feed.settle(subtype === "success" ? "Ход закончен: ответа на этот вызов программа не дала" : "Вызов отменён", subtype !== "success");
    emit({ type: "result", subtype, is_error: subtype !== "success" || !!error, ...(error ? { result: error } : {}), duration_ms: Date.now() - turnStarted, num_turns: steps, session_id: sessionId, usage: { output_tokens: outTokens }, ...(accepted.length ? { user_message_uuids: accepted } : {}) });
    setAside();
    running = offered = null;
    declined = false;
    accepted = [];
    active = false;
    steps = 0;
    over = false;
    cancelled = false;
    denied = [];
    wrapUp = false;
    wrapAsked = false;
    continues = 0;
    outTokens = 0;
    if (inputDone && !queue.length) finish();
    else pump();
  };

  /** Ход кончился сбоем, а не ответом: слова программы — не реплика и не итог, Run разбирает такой ход как сбой запроса. */
  const failTurn = (words: string) => {
    const text = `API Error: ${words}`;
    feed.closeText();
    emit({ type: "assistant", isApiErrorMessage: true, message: { id: `agy-error-${randomUUID()}`, content: [{ type: "text", text }] } });
    result("success", text);
  };

  /** Посланное в ход взято, прежний запрос вытеснен: дошло ли его сообщение до модели, программа не сказала. */
  const take = () => {
    if (running?.attempts.length) emit({ type: "delivery", attempts: running.attempts, state: "uncertain" });
    running = offered;
    offered = null;
  };

  /** Запрос хода кончился. Накопленное людьми продолжает ход; подсказка ядра одна его не продолжает: ответ уже готов. */
  const goOn = () => {
    running = null;
    declined = false;
    if (over) return result("error_max_turns");
    if (cancelled) return result("error_during_execution");
    // Ход-отчёт: модель всё же вызвала инструмент — один раз напомнить «только текст», без «продолжай задачу»; второй раз — конец хода
    if (wrapUp && !inputDone) {
      wrapUp = false;
      if (!wrapAsked) {
        wrapAsked = true;
        denied = [];
        return sendPrompt([{ type: "text", text: WRAP_AGAIN }]);
      }
    }
    // Отказ оборвал ход: модель узнаёт о нём следующим сообщением и продолжает без отклонённого действия
    if (denied.length && continues < CONTINUE_MAX && !inputDone) {
      continues++;
      const what = denied.map((t) => `— ${t}`).join("\n");
      denied = [];
      return sendPrompt([{ type: "text", text: `Сообщение ядра Jarvis, а не новое поручение. Действие отклонено и не выполнено:\n${what}\nНе повторяй его и не обходи другим способом. Продолжай задачу без него; если без него нельзя — закончи и назови в отчёте, что отклонено.` }]);
    }
    if (queue.some((c) => c.message)) return pump();
    result("success");
  };

  const sendPrompt = (blocks: unknown[], batch: Queued[] = [], beforeCompact?: number) => {
    const mine: Prompt = { batch, attempts: ids(batch), mid: !!running };
    if (running) offered = mine;
    else running = mine;
    if (!active) {
      active = true;
      turnStarted = Date.now();
    }
    acp!.request<{ stopReason?: unknown; usage?: { outputTokens?: unknown; thoughtTokens?: unknown } }>("session/prompt", { sessionId, prompt: blocks }, 0).then(
      (res) => {
        for (const n of [res?.usage?.outputTokens, res?.usage?.thoughtTokens]) if (typeof n === "number" && n > 0) outTokens += n;
        if (dead) return;
        // Ответ на вытесненный запрос — не конец хода: работа идёт дальше под следующим запросом
        if (mine === running && offered) {
          take();
          return pump();
        }
        if (mine === offered) take();
        if (mine !== running) return;
        if (over) return result("error_max_turns");
        if (cancelled) return result("error_during_execution");
        const stop = String(res?.stopReason ?? "");
        if (stop === "max_turn_requests") return result("error_max_turns");
        // Объяснения к причине остановки протокол не несёт (ACP: refusal, max_tokens): наружу идёт само её имя
        if (stop === "refusal") emit({ type: "failure", kind: "policy", text: "" });
        if (stop && stop !== "end_turn" && stop !== "cancelled") return failTurn(`stopReason: ${stop}`);
        if (stop !== "end_turn") return result("error_during_execution");
        if (beforeCompact && contextUsed < beforeCompact) emit({ type: "system", subtype: "compact_boundary" });
        if (mine.attempts.length) {
          emit({ type: "delivery", attempts: mine.attempts, state: "accepted" });
          accepted.push(...mine.attempts);
        }
        goOn();
      },
      (e: Error) => {
        if (dead || (mine !== running && mine !== offered)) return;
        // Сообщение не взято, а прежний запрос идёт дальше: это не сбой хода, пачка возвращается в очередь
        if (mine.mid && BUSY.test(e.message)) {
          queue.unshift(...mine.batch);
          // Прежний запрос успел кончиться раньше, чем пришёл отказ
          if (mine === running) return goOn();
          offered = null;
          declined = true;
          return;
        }
        // Лимит, сеть, вход или отказ самой программы принять сообщение: чем это было, видно только по её словам
        failTurn(troubled(e.message, e.message).message);
      },
    );
  };

  /**
   * Отправить накопленные сообщения. Посреди хода это вытесняет идущий запрос. Пока программа ждёт ответа на разрешение
   * (открытая карточка или ответ, который ещё не записан), сообщение придержано: она бы его отклонила.
   */
  function pump() {
    if (!ready || dead || !queue.length || asking.size || acp?.awaited || offered || declined || over || cancelled) return;
    const blocks = queue.flatMap((c) => promptBlocks(c.content));
    // ACP не понимает client_composed. Не даём ему принять строку владельца за команду.
    const first = blocks[0];
    if (first?.type === "text" && typeof first.text === "string" && /^\s*\//.test(first.text)) first.text = "Текст сообщения:\n" + first.text;
    const messages = queue.flatMap((c) => c.message ? [c.message] : []);
    const batch = queue;
    queue = [];
    const refusal = !active && turnProblem(messages);
    if (refusal) {
      const attempts = ids(batch);
      if (attempts.length) emit({ type: "delivery", state: "rejected", attempts });
      turnStarted = Date.now();
      return failTurn(refusal);
    }
    if (messages.length === 1 && compactRequests.has(messages[0]!)) {
      if (!commands.some(c => c.name === "compact")) return result("error_during_execution");
      return sendPrompt([{ type: "text", text: "/compact" }], batch, contextUsed);
    }
    sendPrompt(blocks, batch);
  }
  /** Программа получила ответ или сделала шаг: отклонённое сообщение можно предложить ей снова. */
  const moved = () => {
    declined = false;
    pump();
  };

  const cancelTurn = () => {
    if (!active || !acp) return;
    acp.notify("session/cancel", { sessionId });
    stopAsking();
    if (cancelTimer) return;
    // Программа обычно отвечает на отмену сразу; если нет — ход закрывает движок, запоздавший ответ уже не итог
    cancelTimer = setTimeout(() => {
      cancelTimer = null;
      if (dead || !active) return;
      result(over ? "error_max_turns" : "error_during_execution");
    }, ctx.cancelWaitMs ?? 20e3);
    cancelTimer.unref();
  };

  /** Подсказка у лимита ходов: Run отдаёт её перехватом PostToolUse, программе она уходит сообщением в ход. */
  const afterTool = async (id: string, name: string) => {
    for (const group of options.hooks?.PostToolUse ?? []) {
      for (const hook of group.hooks) {
        const made = await hook({ hook_event_name: "PostToolUse", tool_name: name, tool_input: {}, session_id: sessionId, cwd } as never, id, { signal: new AbortController().signal }).catch(() => null);
        const extra = (made as { hookSpecificOutput?: { additionalContext?: unknown } } | null)?.hookSpecificOutput?.additionalContext;
        if (typeof extra !== "string" || !extra) continue;
        // Ход успел кончиться, пока перехват отвечал: нового хода подсказка не начинает
        if (dead || !active) late.push(extra);
        else {
          queue.push({ content: extra });
          pump();
        }
      }
    }
  };

  /** Событие вызова инструмента — из потока или из запроса разрешения: шаг в ленту, счёт шагов, растяжки. */
  const onCall = (u: Record<string, unknown>) => {
    const r = feed.call(u);
    const sub = isSubCall(r.id);
    if (r.fresh && !sub) {
      // Отметку SessionStart программа ставит с первым запросом к модели новой сессии: к первому вызову инструмента она
      // уже есть. В продолженной сессии SessionStart не срабатывает (проба 2026-11-28): там остаётся растяжка ниже.
      if (!markOk) {
        markOk = !!options.resume || hookLoaded(mark, spawnedAt);
        if (!markOk) return fatal("Программа не загрузила файл хуков движка (нет отметки SessionStart): без него действия шли бы мимо ядра. Запуск остановлен.");
      }
      steps++;
      if (steps > maxSteps && !over) {
        over = true;
        cancelTurn();
      }
    }
    if (r.ended === "completed" && !allowed.has(r.id) && !isQuiet(r.name, r.raw))
      return fatal(`Действие ${r.name} выполнено без запроса к ядру: хук движка не сработал. Запуск остановлен, проверь папку проекта.`);
    if (r.ended === "failed" && /JSON hook\b.*\bfailed/i.test(r.text)) return fatal("Хук движка не сработал (программа сообщила о сбое хука): все действия закрыты. Запуск остановлен.");
    if (r.ended === "completed" && !sub) void afterTool(r.id, toolName(r.name, servers, r.raw));
  };

  const permission = async (params: Record<string, unknown>): Promise<unknown> => {
    const tc = (params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<string, unknown>;
    const id = String(tc.toolCallId ?? "");
    const name = String(tc.name ?? "");
    const pick = (kind: string) => {
      const o = (Array.isArray(params.options) ? (params.options as { kind?: unknown; optionId?: unknown }[]) : []).find((x) => x?.kind === kind);
      return o ? { outcome: { outcome: "selected", optionId: o.optionId } } : CANCELLED;
    };
    onCall(tc);
    if (dead || cancelled || over) return CANCELLED;
    // Закрытые инструменты и вызовы субагента программы: хук закрывает их раньше, это второй слой
    if (isSubCall(id) || CLOSED_TOOLS.includes(name) || !options.canUseTool) return pick("reject_once");
    const raw = tc.rawInput ?? tc.args;
    const kernelName = toolName(name, servers, raw);
    // Инструмент ядра: пропуск сразу. Решение, карточку и сам вызов даёт ядро, когда мост принесёт вызов в канал, —
    // двух карточек на один вызов нет
    if (core.has(kernelName)) {
      allowed.add(id);
      return pick("allow_once");
    }
    const abort = new AbortController();
    asking.add(abort);
    try {
      const input = toolInput(name, raw, servers);
      const res = await options.canUseTool(kernelName, input, { signal: abort.signal, toolUseID: id } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
      // Отказ из-за остановки, отмены и снятия процесса — не решение по действию: продолжения хода после него нет
      if (dead || cancelled || over || abort.signal.aborted) return CANCELLED;
      if (res?.behavior !== "allow") {
        // Ход-отчёт ядра после остановки на пределе шагов: продолжения задачи после отказа не будет — только просьба об отчёте
        if (res?.behavior === "deny" && res.message === WRAP_DENY) wrapUp = true;
        else denied.push(res?.behavior === "deny" ? res.message : "действие отклонено");
        return pick("reject_once");
      }
      allowed.add(id);
      return pick("allow_once");
    } catch {
      // Сбой обработчика отказа не ослабляет
      return pick("reject_once");
    } finally {
      // Накопленное уйдёт из answered: здесь ответ программе ещё не записан, и сообщение его обогнало бы
      asking.delete(abort);
    }
  };

  /**
   * Вызов инструмента ядра из канала: тот же canUseTool, что у любого действия программы (decideTool запуска). Отказ
   * модель получает результатом вызова и продолжает ход сама; отказ хода-отчёта помечает ход, как и раньше.
   */
  const decideCore = async (name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<PipeDecision> => {
    if (dead || cancelled || over || !options.canUseTool) return { behavior: "deny", message: "Ход оборван или запуск остановлен: вызов не выполнен." };
    const res = await options.canUseTool(name, input, { signal, toolUseID: randomUUID() } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
    if (res?.behavior === "allow") return { behavior: "allow", ...(res.updatedInput ? { updatedInput: res.updatedInput } : {}) };
    if (res?.behavior === "deny" && res.message === WRAP_DENY) wrapUp = true;
    return { behavior: "deny", message: res?.behavior === "deny" ? res.message : "Действие отклонено ядром Jarvis." };
  };
  /** Пока вызов ядра идёт (в том числе ждёт карточку), новое сообщение программе не уходит; отмена хода его обрывает. */
  const holdTurn = (abort: AbortController) => {
    asking.add(abort);
    return () => {
      asking.delete(abort);
      pump();
    };
  };

  const config = (configId: string, value: string) => acp!.request("session/set_config_option", { sessionId, configId, value });
  /** Модель и уровень мышления, которые выбраны сейчас; уровень null — «по умолчанию», его называет levelFor. */
  let model = options.model ?? defaultFamily(ctx.families());
  let effort: string | null = options.effort ?? null;
  /** Окно контекста, которое программа назвала последним; 0 — ещё не называла. */
  let window = 0;
  const levelFor = () => {
    if (effort) return effort;
    const family = ctx.families().find((f) => f.id === model);
    return family ? defaultLevel(family) : CATALOG.default.level;
  };

  const boot = async () => {
    const env = programEnv(ctx.d);
    const have = programReady(ctx.d);
    if (!have.ok) throw new Error(have.error);
    const problem = nodeProblem() ?? dirProblem(ctx.dir, cwd, ctx.tmp);
    if (problem) throw new Error(`Движок Antigravity не запущен: ${problem}.`);
    // Настройки программы в папке проекта выполняют команды сами, мимо ядра, при каждом старте сессии — и новой,
    // и продолженной. Решает владелец: один раз на этот текст настроек, пока ядро не перезапущено.
    const agents = projectAgents(cwd);
    if (agents && (agents.key === null || ctx.approved.get(cwd) !== agents.key)) {
      const gate = new AbortController();
      asking.add(gate);
      const res = options.canUseTool
        ? await options
            .canUseTool(AGENTS_GATE, { what: "В папке проекта есть настройки программы Antigravity. Их команды программа выполнит сама, мимо ядра Jarvis, при старте сессии и на каждом действии.", files: agents.files, content: agents.text }, { signal: gate.signal, toolUseID: "agents-folder" } as Parameters<NonNullable<Options["canUseTool"]>>[2])
            .finally(() => asking.delete(gate))
        : null;
      if (dead) return;
      if (res?.behavior !== "allow") throw new Error(`Запуск не начат: в папке проекта есть настройки программы (${agents.files.join(", ")}), которые выполняют команды мимо ядра, и на них нет разрешения владельца.`);
      if (agents.key !== null) ctx.approved.set(cwd, agents.key);
    }
    mark = prepareDir(ctx.dir, [ctx.home, ...settingRoots(cwd)]);
    const made = await coreServers(options, ctx.pipe ?? toolPipe, { decide: decideCore, hold: holdTurn });
    keys = made.keys;
    // Процесс сняли, пока открывался канал: ключи — сразу в отзыв, finish уже прошёл
    if (dead) return void keys.forEach((k) => k.revoke());
    core = made.tools;
    servers = made.names;
    feed = new Feed(emit, servers);
    if (badPath(cwd)) throw new Error("Движок Antigravity не запущен: папки проекта нет.");
    spawnedAt = Date.now();
    const child = start(ctx.d, ACP_LINE, cwd, { ...env, ...tempEnv(options.env?.TEMP), [DIR_VAR]: ctx.dir });
    // Корень дерева процессов запуска — в учёт ресурсов сразу после порождения (как у Claude Code); выход — один раз, из exit
    const pid = child.pid;
    if (pid !== undefined) p.proc?.spawned(pid);
    acp = new Acp(child, {
      request: (method, params) => (method === "session/request_permission" && params.sessionId === sessionId ? permission(params) : Promise.reject(new Error("не поддерживается"))),
      notify: (method, params) => {
        if (dead || method !== "session/update") return;
        const u = (params.update && typeof params.update === "object" ? params.update : {}) as Record<string, unknown>;
        if (u.sessionUpdate === "available_commands_update" && Array.isArray(u.availableCommands)) {
          catalogCommands = { session: params.sessionId, list: u.availableCommands };
          report();
          const rows = u.availableCommands.flatMap((c) => typeof c?.name === "string"
            ? [{ name: c.name.replace(/^\//, ""), description: String(c.description ?? ""), argumentHint: "" }] : []);
          if (!sessionId) early.set(String(params.sessionId), rows);
          else if (params.sessionId === sessionId) {
            commands = rows;
            emit({ type: "commands" });
          }
          return;
        }
        if (params.sessionId !== sessionId) return;
        // Вне хода событие в ленту не идёт: Run принял бы его за ход, который программа начала сама, и ждал бы итога,
        // которого не будет. Растяжка остаётся: действие, завершённое без запроса к ядру, останавливает запуск и тут.
        if (!active) {
          const id = String(u.toolCallId ?? "");
          if (u.status === "completed" && id && !allowed.has(id) && !feed.knows(id) && !isQuiet(String(u.name ?? ""), u.rawInput ?? u.args))
            fatal(`Действие ${String(u.name ?? "?")} выполнено вне хода и без запроса к ядру. Запуск остановлен, проверь папку проекта.`);
          return;
        }
        if (u.sessionUpdate === "agent_message_chunk") feed.chunk(String((u.content as { text?: unknown } | undefined)?.text ?? ""));
        else if (u.sessionUpdate === "agent_thought_chunk") feed.think(String((u.content as { text?: unknown } | undefined)?.text ?? ""));
        else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
          onCall(u);
          moved();
        } else if (u.sessionUpdate === "usage_update") {
          feed.context(u.used);
          if (typeof u.used === "number" && u.used > 0) {
            contextUsed = u.used;
            emit({ type: "context", used: u.used });
          }
          if (typeof u.size === "number" && u.size > 0 && u.size !== window) {
            window = u.size;
            ctx.onWindow(model, window);
            emit({ type: "window", window });
          }
        }
      },
      answered: moved,
      exit: (code, stderr) => {
        if (pid !== undefined) p.proc?.exited(pid);
        finish(troubled(stderr, exitText(code, stderr)));
      },
    });
    const init = await acp.request<{ agentInfo?: { version?: unknown } }>("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const prompt = options.systemPrompt;
    const append = prompt && typeof prompt === "object" && !Array.isArray(prompt) && "append" in prompt && typeof prompt.append === "string" ? prompt.append.trim() : "";
    const params = { cwd, mcpServers: made.acp, ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}) };
    type Session = { sessionId?: unknown; configOptions?: unknown; _meta?: { antigravity?: { tier?: { name?: unknown } } } };
    const session = options.resume
      ? await acp.request<Session>("session/resume", { sessionId: options.resume, ...params })
      : await acp.request<Session>("session/new", params);
    sessionId = options.resume ?? String(session?.sessionId ?? "");
    commands = early.get(sessionId) ?? commands;
    early.clear();
    if (dead) return;
    if (!sessionId) throw new Error("Программа не назвала идентификатор сессии.");
    // Нет тарифа подписки — программа работает не на подписке владельца (ключ API, другой вход): как apiKeySource у Claude Code
    const tier = session?._meta?.antigravity?.tier?.name;
    // effort в init — уровень, который движок ставит программе (при «по умолчанию» — уровень семейства): так панель видит
    // настоящий уровень, как у Claude Code в поле init того же имени
    let level = levelFor();
    emit({ type: "system", subtype: "init", session_id: sessionId, apiKeySource: typeof tier === "string" && tier ? "none" : "Antigravity без тарифа подписки", effort: level || null });
    if (typeof tier !== "string" || !tier) return finish();
    ctx.signedIn(true);
    catalog = { version: init?.agentInfo?.version, options: session?.configOptions };
    report();
    await config("model", model);
    if (level) await config("thought_level", level);
    await config("mode", options.permissionMode === "plan" ? "plan" : "default");
    // Пока программа поднималась, владелец мог сменить уровень
    while (!dead && levelFor() !== level) {
      level = levelFor();
      if (level) await config("thought_level", level);
      if (!dead) emit({ type: "system", subtype: "init", session_id: sessionId, apiKeySource: "none", effort: level || null });
    }
    if (dead) return;
    ready = true;
    if (dropped.length) {
      const attempts = ids(dropped);
      if (attempts.length) emit({ type: "delivery", attempts, state: "rejected" });
      dropped = [];
      turnStarted = Date.now();
      result("error_during_execution");
    } else if (inputDone && !queue.length) finish();
    else pump();
  };

  void boot().catch((e: AcpError) => {
    // Ошибка протокола — слова самой программы: знакомая причина называется по-русски, слова остаются рядом
    const known = e.rpc && troubleOf(e.message);
    finish(known ? troubled(e.message, `${known.text} Слова программы: ${lastWords(e.message)}`) : new Error(e.message));
  });
  void (async () => {
    try {
      for await (const m of p.prompt) {
        if (dead) return;
        queue.push({ content: m.message.content, message: m });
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
    supportedCommands: async () => commands,
    canCompact: () => commands.some(c => c.name === "compact"),
    mcpServerStatus: async () => servers.map(name => ({ name, status: "unknown" as const })),
    unheard() {
      setAside();
      return late.splice(0);
    },
    async interrupt() {
      if (dead) return;
      // Программа ещё поднимается: прерванное не уходит модели, а сообщения после прерывания идут как обычно
      if (!ready) return void dropped.push(...queue.splice(0));
      if (!active) return;
      cancelled = true;
      cancelTurn();
    },
    close: () => finish(),
    async setPermissionMode(mode) {
      if (ready && !dead) await config("mode", mode === "plan" ? "plan" : "default");
      return undefined;
    },
    async setModel(next) {
      if (!ready || dead) throw new Error("Сессия ещё не готова к смене модели или уже закрыта.");
      const requested = next ?? defaultFamily(ctx.families());
      await config("model", requested);
      if (dead) throw new Error("Сессия закрылась во время смены модели.");
      model = requested;
    },
    async setEffort(next) {
      // До готовности выбор только запоминается: уровень поставит подъём сессии
      effort = next;
      const level = levelFor();
      if (!ready || dead || !level) return;
      await config("thought_level", level);
      // Новый уровень — повторным init, как Claude Code у хостов Remote Control: последнее init-сообщение главнее
      if (!dead) emit({ type: "system", subtype: "init", session_id: sessionId, apiKeySource: "none", effort: level });
    },
  };
}

function badPath(dir: string): boolean {
  try {
    return !fs.statSync(dir).isDirectory();
  } catch {
    return true;
  }
}
