// Запуски Claude Code из панели через Agent SDK: разговор с Джарвисом и рабочие сессии в проектах.
// Неизменённый Claude Code из SDK, вход подпиской (ключи API вычищены из окружения, предохранитель
// по apiKeySource). Опасное (жёсткий список и правила ядра в commands.ts) проходит через canUseTool и ждёт клика владельца в панели.
import fs from "node:fs";
import path from "node:path";
import type { WriteGuard } from "./claim.ts";
import type { Changes } from "./changes.ts";
import { WorkReview } from "./work-result.ts";
import { TaskMeter } from "./task-usage.ts";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { LONG_NOTE, type LongJob } from "./long.ts";
import { guardedMessage, type AdmissionCheck } from "./admission.ts";
import { available, compactRequests, literalSlash, SessionAction } from "./session-tools.ts";
import type { HookCallback, PermissionResult, SDKUserMessage, Options } from "@anthropic-ai/claude-agent-sdk";
import { LIMITS, PDF_PENDING, sizeText, type ContentBlock, type FileRef } from "./attachments.ts";
import { AGENT_BROWSER, BROWSER_NOTE, browserLine, browserVerdict, corePage, isBrowserTool, NO_PAGES, pageOf, pagesFrom, withBlocklist, type BrowserVerdict, type Pages } from "./browser.ts";
import type { McpConfig } from "./mcp.ts";
import { withoutSkills } from "./skills.ts";
import type { Access } from "./access.ts";
import { coreToolsOf } from "./engines/coretools.ts";
import { signInText } from "./engines/signin.ts";
import { levelTitle, switchTitle, type TurnSettings } from "./engines/modes.ts";
import { RunDial, type Asked } from "./run-dial.ts";
import type { EngineEvent, EngineQuery, EngineRunInfo, EngineSession, LiveMethod } from "./engines/types.ts";
import type { QuotaSignal } from "./quota.ts";
import { cleanEnv, workflowEnv } from "./env.ts";
import { commandTemp, makeTemp, tempEnv, tempRoot } from "./run-temp.ts";
import type { FlowGate, FlowProc } from "./flow-gate.ts";
import { flowWrote, isFlowAgent } from "./flow-trace.ts";
import { writeAtomic } from "./files.ts";
import { contextOf } from "./history.ts";
import { SENIOR } from "./lead.ts";
import type { DeliveryEvent } from "./engines/types.ts";
import { journalDir, lostMemory } from "./paths.ts";
import { preGate, shortTool, toolTarget, type PolicyFacts } from "./policy.ts";
import { NO_BROWSER_NOTE } from "./worker-frame.ts";
import { maskDeep, maskVault, redact, vaultStamp } from "./redact.ts";
import { RunCards, type CardsHost } from "./run-cards.ts";
import { resultPatch, stepDiff, stepFile } from "./step-diff.ts";
import { isTaskEvent, taskAfter, taskCut } from "./step-task.ts";
import { isTodoTool, todosAfter, type TodoLine } from "./todos.ts";
import { BRAKE_MAX_MS } from "./resources.ts";
import { rightsOf } from "./roles.ts";
import { validEffort, type Effort } from "./effort.ts";
import { fail } from "./errors.ts";
import type { From } from "./http.ts";
import type { TaskState } from "./task-state.ts";
import type {
  Author, CutPlan, Decision, Mode, Model, RunInit, RunItem, RunKind, RunStatus, RunView, SeenOrigin,
  ShownFile, SoftStop, SpecRef, TurnCut, TurnPicked, UsageTotals, WorkerRole,
} from "./run-types.ts";

// Прежнее место типов запуска: отсюда их берут соседние модули и проверки
export type * from "./run-types.ts";

export function roleLabel(role: WorkerRole): string {
  return { inspect: "разведка", plan: "план", work: "работа", review: "приёмка" }[role];
}

/** Может ли исполнитель сейчас править код. Разведка и приёмка только читают; режим plan читает до утверждения плана, после него роль «план» остаётся, а правки уже идут. */
export const canEdit = (w: Run) => w.rights !== "inspect" && w.mode !== "plan";

/** Мини-ТЗ без полей ленты (время, кого запустили): копия на карточку предложения и для запуска исполнителя. */
export function specCopy(it: Extract<RunItem, { k: "spec" }>): SpecRef {
  const { k: _k, t: _t, runs: _runs, ...rest } = it;
  return rest;
}

export const MODES: readonly Mode[] = ["plan", "default", "acceptEdits", "auto"];

export interface RunDeps {
  /** Запуск процесса движка (core/engines): какой движок ведёт запуск, решает модель в options. */
  query: EngineQuery;
  localModel?: (old: string, model: string) => string;
  /** Почему ход после паузы сейчас начинать нельзя: словами и видом обрыва, если он не тот, с которого началась пауза. */
  restartProblem?: (run: Run) => { why: string; kind?: "quota" } | null;
  /** Чего автоматическому ходу после паузы ждать в общей очереди старта (память, процессор, будильник), словами; null — можно сразу. */
  restartWaits?: (run: Run) => string | null;
  emit: (type: "runs" | "run-item", payload: unknown) => void;
  /**
   * Сигнал квоты от движка запуска (core/quota.ts); model — модель запуска: по ней ядро знает, чья подписка. true — отказ
   * закрыл саму модель запуска: сбой хода после него — обрыв по квоте.
   */
  onQuota: (signal: QuotaSignal, model: string) => boolean | void;
  guardPct?: (model: string) => number;
  /** Имя модели, как его видит владелец; нет — id. */
  modelLabel?: (model: string) => string;
  /** Название программы, которая ведёт модель запуска («Claude Code», «ChatGPT (Codex)»), для строк ленты; нет — «программа». */
  program?: (model: string) => string | null;
  /** Окно контекста модели из списка моделей её программы, токенов; null — программа его ещё не назвала. */
  windowOf?: (model: string) => number | null;
  /** Подписка этой программы, как её зовёт человек («Claude», «ChatGPT»): в неё просит войти отказ по ключу API. */
  subscription?: (model: string) => string | null;
  nativePdf?: (model: string) => boolean;
  /** Почему уровень мышления запуска сейчас не включить (программа ещё не прислала список, уровень исчез); null — можно. */
  effortProblem?: (run: Run) => string | null;
  effectiveEffort?: (model: string, value: Effort | null) => Effort | null;
  /** Почему переключатель запуска (id режима) этой модели и этому месту не положен; null — можно. */
  modeProblem?: (run: Run, id: string) => string | null;
  /** Почему настройки хода, ждавшие в очереди, сейчас не годятся; null — годятся. */
  turnProblem?: (run: Run, turn: TurnSettings) => string | null;
  /** Дождаться списка режимов программы запуска: сразу после старта ядра его ещё нет. */
  modesReady?: (run: Run) => Promise<unknown>;
  /** О чём можно просить живую программу этой модели (EngineTraits.live). */
  can?: (model: string) => readonly LiveMethod[];
  writeGuard?: WriteGuard;
  /** Журнал правок (core/changes.ts): вид файла до и после каждой правки исполнителя. Нет поля — не ведётся. */
  changes?: Changes;
  onTurnEnd?: (run: Run) => void;
  onDelivery?: (run: Run, event: DeliveryEvent) => void;
  hasInFlightReports?: (run: Run) => boolean;
  onRequirement?: (run: Run, text: string) => void;
  /** Claude Code начал ход без сообщения от ядра (уведомление о фоновой задаче): запуск снова работает. */
  onSelfTurn?: (run: Run) => void;
  onWaiting?: (run: Run, item: RunItem) => void;
  onError?: (run: Run) => void;
  /**
   * Захват папки (core/claim.ts): запуск переходит в режим mode — словами, кто держит его папку, или null, если писать
   * можно. Нет поля — папку никто не делит (ручные проверки без Control).
   */
  claim?: (run: Run, mode: Mode) => string | null;
  /** Хранилище вложений: ссылки для ленты и сборка блоков сообщения в момент доставки. */
  attachments?: {
    refs(ids: string[]): FileRef[];
    compose(body: string, ids: string[], opts: { tool: boolean; nativePdf?: boolean }): { content: string | ContentBlock[]; mediaBytes: number };
    documentProblem?(ids: readonly string[], native: boolean): string | null;
    markSent(ids: string[], runId: string): void;
    /** Программа отказалась начать ход: файлы реплики возвращаются владельцу неотправленными. */
    unmarkSent(ids: string[], runId: string): void;
    /** Сохранить картинку из ответа инструмента под случайным id: лента показывает, что увидел агент. */
    saveSeen(bytes: Buffer, name: string, runId: string): FileRef;
  };
  /** Пауза перед повтором хода, который оборвала перегрузка сервера модели. Подмена в проверках. */
  retryPauseMs?: number;
  /**
   * Ход исполнителя оборвал предел шагов: продолжить его самому, попросить короткий отчёт или отдать отчёт сразу.
   * Решает ядро управления (роль, лимиты, ожидание владельца, признак зацикливания, потолок подряд) и ничего не меняет;
   * нет поля — обрыв уходит отчётом, как раньше. loop — признак зацикливания (loopSign), streak — продолжений подряд.
   */
  cutPlan?: (run: Run, loop: string | null, streak: number) => CutPlan;
  /** Ядро продолжило исполнителя само (n-й раз подряд): строка ведущему и подпись карточки делегирования. */
  cutResumed?: (run: Run, n: number) => void;
  /** Пауза перед автопродолжением: прежний процесс к этому времени снят. Подмена в проверках. */
  resumePauseMs?: number;
  /** Потолок ожидания фоновой команды после итога хода (BG_WAIT_MS). Подмена в проверках. */
  bgWaitMs?: number;
  /** Сколько ждать нового хода после того, как фоновых команд не осталось (BG_GRACE_MS). Подмена в проверках. */
  bgGraceMs?: number;
  /** Пауза перед повтором запроса списка субагентов (AGENTS_RETRY_MS). Подмена в проверках. */
  agentsRetryMs?: number;
  /** Место для Workflow, одно на весь Jarvis (core/flow-gate.ts). Нет поля — ручная проверка без Control. */
  flows?: FlowGate;
  /** Сколько ждать хода по Workflow, который закончился посреди реплики (FLOW_GRACE_MS). Подмена в проверках. */
  flowGraceMs?: number;
  /** Сколько ждать подтверждения остановки Workflow (FLOW_STOP_MS). Подмена в проверках. */
  flowStopMs?: number;
  /** Сколько ждать хода по сообщению, дописанному к кончившемуся ходу (NEXT_WAIT_MS). Подмена в проверках. */
  nextWaitMs?: number;
  /** Сколько ждать ответа живой программы на просьбу ядра (ASK_MS). Подмена в проверках. */
  askMs?: number;
  /** Записать журнал сейчас: сообщение владельца и то, дошло ли оно до модели, отложенной записи не ждут. */
  saveNow?: (run: Run) => void;
  /** Журнал перестал записываться или снова пошёл (saveTrouble): строка в проблемах панели. */
  onSave?: (run: Run) => void;
  /**
   * Ресурсы машины (core/resources.ts): Run говорит, когда поднял и потерял процесс, и спрашивает тормоз перед командой
   * оболочки. Нет поля — дерево не считается и тормоза нет (проверки не про память).
   */
  res?: RunResources;
}

/** Что Run знает о модуле ресурсов. Остальное (бронь, тревога, снятие дерева) — дело Control и модуля. */
export interface RunResources {
  spawned(runId: string, pid: number, info: { cwd: string; role: Run["rights"]; browser: boolean; worker: boolean }): void;
  exited(runId: string, pid: number): void;
  isBraked(runId: string): boolean;
  /** Запуск на мягкой паузе: тяжёлая команда получает отказ сразу, без ожидания памяти. */
  isPaused(runId: string): boolean;
  brakeWait(runId: string, signal?: AbortSignal): Promise<"go" | "timeout" | "aborted">;
  /** Тормоз пропускает эту команду: остановка процессов, git, чтение. */
  brakeFree(command: string): boolean;
  /** Слова о нехватке для ленты и отказа: «свободно 2,1 ГБ из 64, порог 6 ГБ». */
  brakeWords(): string;
  /** Команда оболочки, которую сейчас запустят: по ней ядро узнаёт, чьи процессы. unknown — чей это субагент, не ясно. */
  command(runId: string, command: string, by: "flow" | "main" | "unknown"): void;
  /** Процесс снимают ради Workflow: уйдёт только запущенное его агентами. left — что осталось, словами. */
  cutFlow(runId: string, left: (main: string[], unknown: string[]) => void): void;
  /** Что запуск отпустил работать отдельно и что переживёт его остановку, — именами; список может быть неполным. */
  loose(runId: string): Promise<string[]>;
}

/** Команды оболочки, которые держит тормоз памяти. */
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
/** Сколько тормоз держит команду, и таймаут перехвата с запасом: дольше перехват не держит никто, политика отвечает сразу. */
const BRAKE_HOOK_MAX_MS = BRAKE_MAX_MS;
const BRAKE_HOOK_S = Math.round(BRAKE_MAX_MS / 1000) + 120;
/** Через сколько после остановки процесс снимается, если не вышел сам: прерывание успевает дойти. */
const STOP_CLOSE_MS = 1500;

/** Пауза перед единственным повтором запроса списка субагентов у программы. */
export const AGENTS_RETRY_MS = 5000;

/**
 * Ход исполнителя кончился, а его фоновая команда ещё идёт (проверка проекта на 30–40 минут):
 * ядро ждёт хода, который Claude Code начнёт по её уведомлению, не дольше этого срока.
 */
export const BG_WAIT_MS = 60 * 60e3;
/** Фоновых команд не осталось, а реплики нового хода ещё нет: на пробе 3 с у Haiku, у моделей с мышлением дольше. */
export const BG_GRACE_MS = 3 * 60e3;
/**
 * Workflow закончился посреди реплики: программа либо отдала уведомление этому же ходу, либо сразу начнёт следующий — чем
 * кончилось, она не говорит. Столько ядро ждёт следующего, прежде чем отдать отчёт: иначе их было бы два.
 */
export const FLOW_GRACE_MS = 20e3;
/** Сколько ждать, пока программа подтвердит остановку Workflow; дольше — процесс снимается целиком. */
export const FLOW_STOP_MS = 15e3;
/**
 * Ход кончился, а сообщение, дописанное к нему во время последней реплики, модель ещё не видела: Claude Code начинает по
 * нему новый ход сразу (проба 2026-12-25 — в ту же секунду). Столько ядро ждёт его начала, прежде чем отдать отчёт как есть.
 */
export const NEXT_WAIT_MS = 60e3;
/** Сколько ждать ответа живой программы на «прервать», смену режима и уровня мышления: дольше — считаем отказом. */
export const ASK_MS = 10e3;
const mins = (ms: number) => Math.max(1, Math.round(ms / 60e3));

/** Настройки запуска с добавленными переменными: остальные поля и переменные — как были. */
const withEnv = (settings: Options["settings"], env: Record<string, string>): Options["settings"] => {
  const s = settings && typeof settings === "object" ? settings : {};
  return { ...s, env: { ...s.env, ...env } };
};
/** Вид фоновой задачи Workflow. */
const FLOW = "local_workflow";
/** Живая фоновая задача по последнему `background_tasks_changed` (набор заменяется целиком). */
interface BgTask {
  id: string;
  run: string;
  type: string;
  description: string;
  ambient: boolean;
  parent: boolean;
}

/**
 * Сколько раз подряд ядро продолжает исполнителя само. При пределе 300 это до 1200 шагов без взгляда ведущего; счёт
 * сбрасывают штатный итог хода и сообщение запуску.
 */
export const RESUME_MAX = 3;

/**
 * Действие хода для признака зацикливания. sig — имя и вход вызова без полей, которые меняются у одной и той же команды
 * (описание, таймаут, число в sleep/timeout); out — начало ответа инструмента; edit — удачная правка файла.
 */
export interface TurnAct {
  startedAtWorkMs?: number;
  waitedMs?: number;
  sig: string;
  ok: boolean;
  out?: string;
  edit?: boolean;
}

/** Окно последних действий хода, по которому ядро судит о зацикливании. */
export const LOOP_WINDOW = 40;

const EDIT_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit)$/;
/** Подпись действия: команды, отличающиеся только числом в sleep/timeout, — одна команда; описание и таймаут вызова не в счёт. */
export function actSig(name: string, input: Record<string, unknown> | undefined): string {
  const { description: _d, timeout: _t, run_in_background: _b, ...rest } = input ?? {};
  const json = JSON.stringify(rest).slice(0, 2000);
  return `${name}\n${json.replace(/\b(sleep|timeout|Start-Sleep(?:\s+-\w+)?)(\s+)\d+(?:\.\d+)?[smhd]?\b/gi, "$1$2N")}`;
}

/**
 * Признак зацикливания по последним действиям хода: словами или null. Топчется тот, кто повторяет действие с тем же
 * результатом и без новых правок: повтор — действие с той же подписью, у которого ответ тот же, что в прошлый раз, и
 * между ними не было удачной правки файла. Круг «правка → проверка → сборка» и «чтение того же файла → правка → тест» —
 * продвижение: правки между повторами разные (приёмка #/r/942b9885, 05.12). Цикл — когда повторов не меньше половины
 * окна (40 действий, судим от 20). Калибровка 29.11–05.12 по 66 реальным ходам: зацикливаний не было.
 */
export function loopSign(acts: readonly TurnAct[]): string | null {
  const w = acts.slice(-LOOP_WINDOW);
  if (w.length < 20) return null;
  // подпись → ответ в прошлый раз и номер последней правки к тому моменту
  const seen = new Map<string, { out: string | undefined; edits: number }>();
  const top = new Map<string, number>();
  let edits = 0;
  let stale = 0;
  for (const a of w) {
    const prev = seen.get(a.sig);
    if (prev && prev.out === a.out && prev.edits === edits) {
      stale++;
      top.set(a.sig, (top.get(a.sig) ?? 0) + 1);
    }
    seen.set(a.sig, { out: a.out, edits });
    if (a.edit && a.ok) edits++;
  }
  if (stale * 2 < w.length) return null;
  const worst = [...top.entries()].sort((x, y) => y[1] - x[1])[0]!;
  const what = worst[0].split("\n")[0];
  return `из последних ${w.length} действий ${stale} повторяют прежнее с тем же результатом и без новых правок (чаще всего ${what}, ${worst[1] + 1} раз)`;
}

/**
 * Мягкая остановка и обрыв по квоте словами для списков исполнителей (list_workers, пакет пересменки): « · остановлен
 * мягко (…)», « · оборван квотой (…)»; пусто — ни того, ни другого.
 */
export function stopWords(r: { softStop: SoftStop | null; turnCut: TurnCut | null }): string {
  return `${r.softStop ? ` · остановлен мягко (${r.softStop.why})` : ""}${r.turnCut?.kind === "quota" ? ` · оборван квотой (${r.turnCut.why})` : ""}`;
}

const MAX_ITEMS = 600;
/** Запись ленты «старые шаги не показаны»: одна на запуск. */
const CUT_ID = "cut";
/**
 * Знаков подробностей (мысли, диффы, итоги субагентов) в журнале одного запуска. Журнал пишется целиком на каждое
 * изменение, поэтому подробности старых шагов уходят первыми: мысль — вместе с записью, у правки остаётся счёт строк, а
 * текст ядро берёт из транскрипта по клику. Мысли в счёт MAX_ITEMS не входят и шагов из журнала не вытесняют.
 */
export const DETAIL_MAX = 240_000;
/** Знаков одной мысли. */
const THINK_MAX = 20_000;
/** Мысль короче этого по времени пришла одним куском: сколько модель думала, программа не сказала. */
const THINK_MIN_MS = 300;
/** Инструмент работает дольше — в строке «чем занят» появляется время, и дальше оно обновляется с этим шагом. */
const LONG_TOOL_S = 10;
const STREAM_FLUSH_MS = 60;
/** Финальное сообщение хода короче этого считается припиской («Готово») — итог ищем и в репликах перед ним. */
const MIN_FINAL = 300;
/**
 * Реплика хода длиннее этого, которой нет в итоге, — основной отчёт, после которого исполнитель выполнил ещё команды и
 * закончил короткой репликой «см. выше» (#/r/22b3d873, 02.12: отчёт на 4071 знак выпал, ведущий получил финал на 822).
 */
const LONG_REPLY = 1000;
/** Полный текст сообщения владельца рядом с короткой строкой в ленте (RunItem user.full) — не длиннее. */
const USER_FULL_MAX = 12_000;
/** Столько байт изображений и PDF с последнего сжатия — и лента советует начать разговор заново. */
const MEDIA_NOTE = 20 * 1024 * 1024;
const joinText = (a: string | null, b: string) => (a && b ? `${a}\n\n${b}` : a || b);
/** Сообщение, которым ядро повторяет ход после сбоя сервера модели или связи с ним: задача уже лежит в истории сессии. */
export const retryPrompt = (why: string, left: string[] = []) =>
  `Это повтор от ядра Jarvis, а не новое поручение: прошлый ход оборвался, потому что ${why}. ` +
  "Продолжи с того места, где остановился. Действия, у которых в истории есть результат, уже выполнены: не повторяй их. " +
  "Действие без результата могло выполниться — сначала проверь его след (файл, git log, состояние сервиса), потом решай. " +
  "Если на последнее сообщение ты ещё не ответил и работу не начал — выполни его." +
  (left.length
    ? `\n\nВместе с процессом прошлого хода остались без исхода:\n${left.map((x) => `- ${x}`).join("\n")}\n` +
      "Сами они не продолжатся, но сделать своё могли, в том числе платное: генерацию, отправку, публикацию. Сначала проверь каждое " +
      "(файлы, журнал, история заданий сервиса) и запускай заново только то, чего точно не случилось. Проверить нечем, а повтор стоит денег или виден людям — не повторяй, назови это в отчёте."
    : "");
/** Столько незаконченного перечисляет повтор; остальное — числом. */
const LEFT_MAX = 20;
/** Процесс снят вместе с Workflow. Модель ждала бы его уведомления вечно: в её истории он запущен. */
const flowCutWords = (what: string) =>
  `Workflow «${what || "без названия"}» остановлен вместе с процессом: сам он не продолжится, и уведомления о нём не будет. Его агенты могли сделать часть работы — сначала проверь её след. Нужен дальше — запусти Workflow заново с resumeFromRunId: ответы закончивших агентов он возьмёт готовыми.`;
const cutWords = (agent: boolean, what: string) => `${agent ? "субагент снят" : "фоновая команда снята"} на ходу: ${what || "без описания"}`;
/**
 * В тексте, который владелец не набирал, есть то, что Claude Code исполнит как набранное: «/команда» в начале или
 * «@путь» (файл читается в разговор мимо перехвата ядра). Почта и «a@b» — не упоминание файла.
 */
export const risksCommand = (text: string) => /^\s*\//.test(text) || /(^|[^\p{L}\p{N}_.])@[^\s@]/u.test(text);
/** Сообщение, которым ядро продолжает исполнителя после предела шагов: без него обрыв разбирал бы ведущий отдельным ходом. */
export const resumePrompt = (maxTurns: number, elapsed = "") =>
  `Это продолжение от ядра Jarvis, а не новое поручение: прошлый ход дошёл до предела шагов (${maxTurns})${elapsed ? `, запуск идёт ${elapsed}` : ""}. ` +
  "Процесс на обрыве перезапущен: фоновые команды прошлого хода (dev-сервер, долгая проверка) остановлены — нужное запусти заново. " +
  "Если не помнишь, что не сохранено, — git status. Потом продолжи задачу с места обрыва, тем же порядком, как будто обрыва не было. " +
  "Итоговый отчёт — только когда задача закончена или упёрлась в решение владельца; ради отчёта не останавливайся.";
/**
 * Сообщение, которым ядро просит короткий отчёт у исполнителя, которого больше не продолжает: инструменты в этом ходе
 * закрыты политикой (wrapUp), поэтому отчёт пишется по тому, что модель уже видела. Так обрыв не уходит без отчёта (#/r/0fd8d09d).
 */
export const wrapPrompt = (why: string) =>
  `Сообщение ядра Jarvis, а не новое поручение: ход остановлен на пределе шагов, дальше ядро тебя не продолжает (${why}). ` +
  "Инструменты в этом ходе закрыты — не вызывай их. Одним сообщением напиши отчёт: что сделано (файлы, коммиты, что проверено), что осталось и с чего продолжать; если работа шла по кругу — где и почему.";

/** Что из входа инструмента понадобится, если в ответе придёт картинка: путь файла, вызов браузера, id вложения. */
interface SeenHint {
  file?: string;
  /** Вызов браузера: подпись картинки — адрес выбранной вкладки. */
  page?: true;
  att?: string;
}

function seenHint(name: string, input: Record<string, unknown> | undefined): SeenHint | null {
  const s = (k: string) => (typeof input?.[k] === "string" ? (input[k] as string) : "");
  if (isBrowserTool(name)) return { page: true };
  if (name === "mcp__jarvis__attachment") return { att: s("id").trim() };
  const file = s("file_path") || s("notebook_path") || s("path");
  return file ? { file } : null;
}

function resultPreview(content: unknown): string {
  if (typeof content === "string") return content.slice(0, 1200);
  if (Array.isArray(content)) return content.map((c) => (c?.type === "text" ? c.text : c?.type === "image" ? "[изображение]" : "")).join("").slice(0, 1200);
  return "";
}

/**
 * Очередь входящих сообщений: async-итератор держит процесс живым между ходами. Пока held отвечает «да» (программа меняет
 * уровень), сообщения ждут здесь.
 */
class Inbox {
  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private readonly held: () => boolean;
  constructor(held: () => boolean) {
    this.held = held;
  }
  push(m: SDKUserMessage) {
    this.queue.push(m);
    this.wake?.();
  }
  /** Ждать больше нечего. Чуть позже: тот, кто просил уровень, успеет послать следующую просьбу раньше сообщения. */
  poke() {
    setImmediate(() => this.wake?.());
  }
  /** Первое сообщение, которого программа ещё не получила. */
  get first(): SDKUserMessage | undefined {
    return this.queue[0];
  }
  /** Забрать всё, чего программа ещё не получила. */
  take(): SDKUserMessage[] {
    return this.queue.splice(0);
  }
  close() {
    this.closed = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      while (this.queue.length && !this.held()) yield this.queue.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

const ownerSaid = (by: Author) => by === "owner" || by === "composed";
/** Настройки хода одним именем — для отказов и ленты. */
const turnTitle = (t: TurnSettings) => (t.effort ? (t.speed ? "«Подумать глубже» и «Быстро»" : "«Подумать глубже»") : "«Быстро»");
/** Граница хода в ленте. Реплика, которую ход не прочитал (miss), его не начинала: сказанное до неё — его итог. */
const turnEdge = (it: RunItem) => (it.k === "user" && !it.miss) || it.k === "result";

/** Сообщение, отданное процессу посреди хода: пока модель его не увидела, снятие процесса его потеряло бы. */
interface Unread {
  /** Без прежних недоставленных строк, которые едут в carry. */
  ownItems?: string[];
  by: Author;
  /** Свои слова сообщения; у хода ядра пусто: его текст ядро напишет заново. */
  text: string;
  /** Строки ядра и письма, которые ушли вместе с ним (carry): другой копии у них нет. */
  lines: string[];
  files: string[];
  /** Программа отказалась от сообщения или не знает, дошло ли оно (delivered). */
  doubt?: true;
  /** Шаг, после которого программа берёт сообщение из очереди, уже кончился: следующий ответ модели его видел. */
  due: boolean;
  /** Реплики ленты, из которых сложился текст: на них стоит пометка miss. */
  items: string[];
  /** Номер, с которым сообщение ушло программе: она называет прочитанные в user_message_uuids. */
  uuid: string;
  /** Само сообщение: если процесс сменится раньше, чем модель его увидела, новый получит то же (swap). В журнал не идёт. */
  raw?: SDKUserMessage;
  /** Владелец написал в нём слово режима. */
  word?: true;
  /** Уровень и скорость, с которыми оно начало ход: не взяла программа — выбор вернётся вместе с текстом. */
  turn?: TurnSettings;
}

/** Непрочитанное из журнала на диске: форма проверяется. */
function savedUnread(v: unknown): Unread[] {
  return (Array.isArray(v) ? v : []).flatMap((x: Partial<Unread> | null) =>
    x && typeof x.text === "string"
      ? [{ by: ownerSaid(x.by as Author) ? x.by! : "lead", text: x.text, lines: strings(x.lines), due: false, uuid: "", files: strings(x.files), items: strings(x.items) }]
      : [],
  );
}
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);

/** Настройки хода из журнала на диске: форма проверяется, негодное поле — как не было. */
function savedTurn(v: unknown): TurnSettings | undefined {
  const { effort, speed, word } = (v ?? {}) as Record<string, unknown>;
  const turn: TurnSettings = { ...(validEffort(effort) ? { effort } : {}), ...(typeof speed === "string" ? { speed } : {}), ...(word === true ? { word } : {}) };
  return Object.keys(turn).length ? turn : undefined;
}

export type { Asked };

export class Run {
  job?: LongJob;
  readonly id: string;
  taskState: TaskState | null = null;
  /** Явные вложения разговора. Из свободного текста (в том числе ответа инструмента) доступ не выдаётся. */
  readonly attachmentIds = new Set<string>();
  readonly review = new WorkReview();
  readonly meter = new TaskMeter();
  get taskId() { return this.taskState?.id ?? this.id; }
  get requirementVersion() { return this.taskState?.version ?? 1; }
  readonly kind: RunKind;
  title: string;
  readonly cwd: string;
  readonly projectId: string | null;
  private parent: string | null;
  private owner: string;
  readonly role: WorkerRole | null;
  /** Права роли (rightsOf в core/roles.ts): их, а не роль, видят политика, движок, занятые файлы и учёт памяти. */
  get rights() { return rightsOf(this.role); }
  readonly writeFiles: string[];
  model: Model;
  private chosenEffort: Effort | null;
  get effort(): Effort | null {
    return this.adjustEffort(this.chosenEffort);
  }
  private adjustEffort(value: Effort | null) {
    return this.deps.effectiveEffort ? this.deps.effectiveEffort(this.model, value) : value;
  }
  // Уровень субагентов закреплён в настройках процесса до следующего resume.
  private sessionFloor: string | null = null;
  private get renewModes() {
    return this.dial.bad || this.sessionFloor !== this.adjustEffort(null);
  }
  private appliedEffort: Effort | null = null;
  mode: Mode;
  /** Запуск без единого сообщения свободен, а не «запускается»: процесс поднимает первый send. */
  status: RunStatus = "idle";
  readonly createdAt = Date.now();
  /** Когда владелец вернул этот разговор ведущего (Lead.restore). */
  returnedAt: number | null = null;
  updatedAt = Date.now();
  sessionId: string | null;
  ctx = 0;
  /** Окно контекста, которое программа назвала в этом разговоре; null — ещё не называла (тогда — из её списка моделей). */
  window: number | null = null;
  output = 0;
  suggestion: string | null = null;
  doing: string | null = null;
  /** Отметка состояния, которое уже лежит в журнале (journalMark): то же состояние второй раз на диск не идёт. */
  private savedMark = "";
  /** Код последнего сбоя записи журнала (save): строка в консоли — один раз на новый вид сбоя. null — пишется. */
  private saveError: string | null = null;
  error: string | null = null;
  items: RunItem[] = [];
  rev = 0;
  /** Заметки для Джарвиса, которые уйдут с его следующим сообщением (например, «владелец запустил X»). */
  carry: string[] = [];
  /** Разовый обработчик конца текущего хода (утренний обход, пересменка). */
  afterTurn: (() => void) | null = null;
  /** Почему последний ход оборвался, не дойдя до итога (лимит ходов, ошибка, сбой запроса к модели). null — ход завершён штатно. */
  turnCut: TurnCut | null = null;
  /** Ход прервал владелец, или запуск остановили намеренно (halt). Следующий ход начинается без отметки. */
  private byHand = false;
  /** Ход оборвал перезапуск ядра: run — шёл, wait — ждал старта. Хранится в журнале до клика «Продолжить» (resumeCut в Control). */
  restartCut: "run" | "wait" | null = null;
  /**
   * Ядро попросило исполнителя мягко остановиться (softStop в core/control.ts): почему словами, чей будильник, когда.
   * Хранится в журнале; снимает следующее сообщение запуску (deliver). По ней отчёт называет остановку, а будильник
   * держит отчёт до сброса окна.
   */
  softStop: SoftStop | null = null;
  /** Задача, которую модель ещё не видела: запуск ждёт старта или был остановлен, не дождавшись его. */
  private held: string | null = null;
  /** Автоматический ход (повтор, автопродолжение, просьба об отчёте), который после своей паузы ждёт в очереди старта. */
  private heldTurn: (() => void) | null = null;
  /** Чей отложенный текст: владельца — только если он набрал его весь. После перезапуска ядра автор неизвестен. */
  private heldBy: Author = "lead";
  /** Вложения этой задачи: в блоки сообщения они собираются только при доставке. */
  private heldFiles: string[] = [];
  /** Реплики ленты этой задачи. */
  private heldItems: string[] = [];
  /** Начало этого текста пришло из журнала: каким репликам ленты он принадлежит, уже неизвестно. */
  private heldPrior = false;
  /** Настройки хода, который начнёт этот текст: ждут старта вместе с ним и переживают перезапуск ядра. */
  private heldTurnSet: TurnSettings | undefined;
  /** Уровень и переключатели живого процесса: все просьбы о них идут через эту очередь (core/run-dial.ts). */
  private readonly dial = new RunDial({
    session: () => (this.alive ? this.q : null),
    asked: (p, ms) => this.asked(p, ms),
    word: () => this.wordTurn || this.unread.some((u) => u.word),
    lost: (why) => this.unconfirmed(why),
    dropped: (ids, why) => this.modesDropped(ids, why),
    free: () => this.inbox.poke(),
  });
  /** Уровень, с которым программа последний раз приняла ход; null — «по умолчанию» или ещё не принимала. */
  private provenEffort: Effort | null = null;
  /** Включённые переключатели запуска (id режимов): выбор владельца, живёт и без процесса. */
  on: readonly string[] = [];
  /** Ход идёт по реплике владельца со словом ultracode. */
  private wordTurn = false;
  /** Программа ещё не ответила на поднятый уровень. queued — его ждёт сообщение из очереди старта; cut — ход прервали раньше. */
  private raising: { queued: boolean; cut: boolean } | null = null;
  /** Очередь подошла, ядро ждёт список режимов программы: дописанное уйдёт вместе с задачей. «Прервать» и остановка ожидание обрывают. */
  private releasing: AbortController | null = null;
  /** Байты изображений и PDF, ушедшие модели с последнего сжатия контекста. */
  private media = 0;
  /** Когда запуск начал ждать старта: в этом порядке ядро отпускает ждущих. */
  queuedAt = 0;
  /** Консультации старшей модели и последние итоги её расхода (RunView.consults): переживают перезапуск ядра через журнал. */
  private consults: { used: number; seen: Record<string, UsageTotals> } = { used: 0, seen: {} };
  /** Консультации и расход старшей модели с последнего отчёта ведущему: строка ядра в отчёте (takeConsultLine). */
  private consultTurn = { used: 0, input: 0, cached: 0, output: 0 };
  /** Субагенты программы и их модели (EngineSession.agents): по ним узнаётся вызов субагента на старшей модели. */
  private agentModels = new Map<string, string>();
  /** Консультации, прошедшие перехват, но ещё не состоявшиеся (tool_use_id): место в счёте занято (reserveConsult). */
  private consultPending = new Set<string>();
  /** Имена, которые исполнитель дал вызовам консультанта (Agent name): по ним узнаётся SendMessage консультанту. */
  private consultNames = new Set<string>();

  private inbox = new Inbox(() => this.dial.busy);
  private readonly finishedResults = new Set<string>();
  transportLost = false;
  submittedReport?: string;
  private q: EngineSession | null = null;
  /** Карточки, которые ждут владельца, и его разрешения «до конца запуска». */
  private readonly cards: RunCards;
  /** Субагенты этого запуска: имена, которые дал им исполнитель, и id от программы. По ним политика узнаёт своего адресата. */
  private readonly ownAgents = new Set<string>();
  /** Сообщения идущего хода, которые модель ещё не видела (Unread). */
  private unread: Unread[] = [];
  /** Сообщение, начавшее ход, пока модель на него не ответила: если ядро упадёт раньше, оно не пропадёт (journalRest). */
  private opening: Unread | null = null;
  /** Сообщения, которые ждут конца пересменки (park): здесь только копия для журнала. */
  private parked: Unread[] = [];
  /** Строки carry, которые после сорванной доставки не возвращаются (carryOnce). */
  private once = new Set<string>();
  /** Шаги хода, на которые программа без своего ответа поставила отметку «ответа не было» (settle движка). */
  private unanswered = new Set<string>();
  /** Ход кончился раньше, чем модель увидела дописанное к нему: ядро ждёт хода, который программа начнёт по нему. */
  private nextHold: NodeJS.Timeout | null = null;
  /** Дописанное прочитано уже после отданного итога: ход, который за этим последует, — ответ на него. */
  private lateRead = false;
  /** Модель отвечает вместо своей (model_refusal_fallback): подпись запуска. Со следующего хода ядро возвращает свою. */
  private standIn: string | null = null;
  /** Модель отказалась отвечать в этом ходе или поставщик отклонил его по своим правилам, и замены нет: причина и слова программы. */
  private refused: { why: string; said: string } | null = null;
  /** Адаптер назвал сбой этого хода сбоем сервера модели или связи с ним (failure network). */
  private netFail = false;
  /** Этот ход попросил прервать владелец: его конец — не сбой программы. */
  private cutAsked = false;
  /** О сбросе лимита, которого ждёт программа, в этом ходе уже сказано. */
  private limitNoted = false;
  /** Готовые реплики программы (uuid → элементы ленты): по ним убирается отозванное после отказа модели. */
  private said = new Map<string, string[]>();
  private saidNow: string[] | null = null;
  /** Что из потокового текста панель уже получила: дальше идёт только прирост. */
  private sent = new Map<string, string>();
  /** Процесс снят раньше, чем модель увидела дописанное к ходу: оно уйдёт со следующим сообщением. Для отчёта ведущему. */
  unreadLeft = false;
  private streamed = new Map<string, string[]>(); // message id → id элементов текста из потока
  private consumed = new Map<string, number>();
  private streamItem: { id: string; msgId: string } | null = null;
  /** Мысль, которая идёт потоком: элемент ленты появляется с первым текстом — пустая мысль места не занимает. */
  private thinking: { id: string; msgId: string; at: number } | null = null;
  /** Вызовы инструментов плана без ответа: план меняется, когда вызов удался. */
  private planCalls = new Map<string, { name: string; input: Record<string, unknown> }>();
  /** Слова в doing, которые поставило событие ожидания (повтор запроса, сжатие, время инструмента): снимает его конец. */
  private waitWords: string | null = null;
  /** Подпись последнего шага основного разговора — к ней дописывается, сколько он идёт. */
  private toolWords: { id: string; text: string; shown: number } | null = null;
  private flushTimers = new Map<string, NodeJS.Timeout>();
  private curMsgId = "";
  private alive = false;
  /** Последнее уведомление о фоновой задаче: причина хода, который Claude Code начнёт сам. */
  private wake: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  /** Текст ошибки запроса к модели, который Claude Code прислал вместо реплики: его разбирает итог хода. */
  private apiError: string | null = null;
  /** Вид этой ошибки словом программы (server_error, overloaded…). */
  private apiKind: string | null = null;
  /** В этом ходе программа отказала по квоте модели запуска (failure quota или сигнал квоты): её слова. Снимает итог хода. */
  private quotaFail: string | null = null;
  /** Программа не вошла в подписку: её просьба владельцу (failure auth). null — такого в этом ходе не было. */
  private authFail: string | null = null;
  /** Пауза перед повтором хода после перегрузки сервера. Пока она идёт, запуск числится работающим и держит слот. */
  private retryTimer: NodeJS.Timeout | null = null;
  /** Чего ждёт пауза retryTimer: повтора после сбоя сервера, автопродолжения или просьбы об отчёте после предела шагов. */
  private pauseKind: "retry" | "resume" | "wrap" = "retry";
  /** Идущий ход — повтор от ядра: второй сбой подряд уже не повторяется. */
  private retried = false;
  /**
   * Сколько раз подряд ядро продолжило этот запуск после предела шагов, и с тех пор ему никто не писал и ход штатно не
   * кончался. На RESUME_MAX ядро больше не продолжает. Повтор после перегрузки сервера счёт не сбрасывает.
   */
  private resumes = 0;
  /** Идущий ход — просьба ядра об отчёте после остановки: инструменты закрыты, итог уходит ведущему как «оборван» с этой причиной. */
  private wrapping: string | null = null;
  /** Действия основного разговора в идущем ходе (полный вход и удача): признак зацикливания. Хранится окно LOOP_WINDOW. */
  private acts: TurnAct[] = [];
  /** Номер действия в acts по id вызова: ответ инструмента отмечает неудачу. */
  private actAt = new Map<string, TurnAct>();
  /** Остановка по кнопке: SDK отвечает на прерывание ошибкой, но для владельца это не падение. */
  private stopping = false;
  /** Снять остановленный процесс сейчас, не дожидаясь STOP_CLOSE_MS. null — остановленного процесса нет. */
  private closeStopped: (() => void) | null = null;
  private readonly shutdown: NonNullable<EngineRunInfo["shutdown"]> = {};
  /** Вкладки браузера агентов по последнему ответу сервера chrome-devtools: номер → адрес и выбранная. */
  private pages: Pages = NO_PAGES;
  /** Папки скиллов, включённых этому процессу. */
  private skillDirs: string[] = [];
  /** Вызовы инструментов, ответ которых ещё не пришёл: откуда будет картинка, если она в нём окажется. */
  private seenHints = new Map<string, SeenHint>();
  /** Процесс поднят с сервером браузера (chrome-devtools). Смена выключателя владельца меняет это со следующим процессом. */
  private chrome = false;
  /** Сервер браузера пришёл в наборе MCP запуска по имени (задача, запрос ведущего), а не по browser: true. */
  private namedBrowser = false;
  /** Процесс надо поднять заново после хода: владелец переключил браузер, а флаг запуска у процесса прежний. */
  private respawn = false;
  /** Вывод реплик идущего хода — для программ, чей итог хода его не называет. */
  private turnOut = 0;
  /** Реплики модели в идущем ходе (id ответов): по ним ядро знает, сколько ходов осталось до лимита. */
  private turnMsgs = new Set<string>();
  /** Подсказка у лимита ходов в этом ходе уже дана. */
  private hinted = false;
  /** В идущем ходе исполнитель запустил субагента в фоне: ход может кончиться раньше, чем субагент. */
  private bgAgent = false;
  /** Последний ход кончился, а субагент, запущенный в нём в фоне, мог ещё работать: его итог придёт отдельным ходом. */
  agentLeft = false;
  /** Живые фоновые задачи процесса: уровень из `background_tasks_changed`. Новый процесс начинает с пустого набора. */
  private bgTasks: BgTask[] = [];
  /**
   * Фоновые команды, о конце которых пришло уведомление между ходами, а хода по нему ещё не было (ключ — run_id: его же
   * несёт `origin.runId` итога хода по уведомлению). Команда и Monitor над ней дают два уведомления подряд: в итоге
   * первого хода набор задач уже пуст, но второй ход ещё придёт.
   */
  /** run_id уведомления → true, если Workflow закончился посреди реплики и хода по нему может не быть. */
  private bgNoticed = new Map<string, boolean>();
  /** Когда программа последний раз говорила о живом Workflow: по тишине ядро решает, что событие о конце потерялось. */
  private flowSeen = 0;
  /** Workflow, которые ядро уже останавливает. */
  private flowStops = new Set<string>();
  /** «Прервать» нажали при живом Workflow: снятие процесса уберёт только то, что запустили его агенты. */
  private flowCut = false;
  /** Процесс этого запуска для места Workflow: новый процесс — новый объект. */
  private proc: FlowProc = { runId: "", pid: null, out: true };
  /** Файл сессии программы из входа перехватов: рядом с ним лежат транскрипты агентов. */
  private transcript = "";
  /** В идущем ходе уже была реплика основного разговора: уведомление посреди хода Claude Code может отдать этому же ходу. */
  private inTurn = false;
  /**
   * Ход кончился при живой фоновой команде: запуск ждёт хода по её уведомлению (`limit` — потолок, `grace` — команд
   * не осталось, а нового хода ещё нет). null — не ждёт.
   */
  private bgHold: { what: string; limit: NodeJS.Timeout; grace: NodeJS.Timeout | null; /** Ждали Workflow: «Прервать» снимает процесс. */ flow?: boolean } | null = null;
  /**
   * Тексты ходов, кончившихся в ожидании фоновой команды или будильника: Джарвис их не получал, они уходят началом
   * следующего отчёта. last — id последней реплики хода: если нового хода не было, второй раз она в отчёт не идёт.
   */
  private heldReplies: { text: string; last: string | null }[] = [];
  /** Элементы с приложенными файлами, которые уже ушли в отчёты ведущему (takeShown). */
  private readonly toldFiles = new Set<string>();
  /** Чем кончилось ожидание фоновой команды без нового хода — для пометки в отчёте. Сбрасывается следующим итогом хода. */
  bgLeft: { kind: "limit" | "quiet" | "owner"; what: string; min: number } | null = null;
  /**
   * Команды, которые сейчас держит тормоз памяти: остановка и снятие процесса отпускают их сразу, пауза — отказом со
   * своим текстом (why).
   */
  /** Команды, которые держит тормоз памяти: чем отпустить и чья — основного разговора или его агента (sub). */
  private brakeStops = new Map<(why?: string) => void, { sub: boolean }>();
  /** Текст паузы ядра: тяжёлая команда запуска на паузе получает его отказом сразу. */
  private pauseWhy: string | null = null;
  /** Заметка «ждёт памяти» в этом ходе уже есть. */
  private brakeNoted = false;
  /** О чём по браузеру лента уже сказала: чтобы не повторять заметку на каждый отклонённый вызов. */
  private browserNoted = { core: false, tab: false };
  /** Только для текущего входа. Для следующего хода новое решение принимает Control. */
  admissionCheck?: AdmissionCheck;
  private readonly init: RunInit;
  private readonly deps: RunDeps;

  constructor(init: RunInit, deps: RunDeps, id?: string) {
    this.id = id ?? randomUUID().slice(0, 8);
    this.init = init;
    this.deps = deps;
    this.kind = init.kind;
    this.title = init.title;
    this.cwd = init.cwd;
    this.projectId = init.projectId;
    this.parent = init.parentRunId ?? null;
    this.owner = init.lead ?? SENIOR;
    this.role = init.role ?? null;
    this.writeFiles = Array.isArray(init.writeFiles) ? init.writeFiles.filter(p => typeof p === "string" && p.length && p.length <= 512 && !path.isAbsolute(p) && !p.split(/[\\/]/).includes("..")).slice(0, 64) : [];
    this.model = init.model;
    this.chosenEffort = init.effort ?? null;
    this.on = init.on ?? [];
    this.mode = init.mode;
    this.sessionId = init.resume ?? null;
    this.cards = new RunCards(this.cardsHost());
  }

  /** Разговор, который запустил этот запуск: туда идёт карточка делегирования. */
  get parentRunId(): string | null {
    return this.parent;
  }
  /** Ведущий запуска (core/lead.ts): ему идут отчёты, и закрытие этого ведущего снимает запуск. */
  get lead(): string {
    return this.owner;
  }

  /** Владелец передал исполнителя другому ведущему: отчёты дальше идут ему, карточка делегирования — в его разговор. */
  reassign(lead: string, parentRunId: string) {
    this.owner = lead;
    this.parent = parentRunId;
    this.deps.emit("runs", null);
  }

  /** Закрыть открытый лист опроса со словами, почему. Ответить на него больше нельзя. */
  closeSheet(item: Extract<RunItem, { k: "survey" }>, why: string) {
    this.addItem({ ...item, state: "closed", closedWhy: why });
  }

  view(): RunView {
    return { ...this.stableView(), ...(this.kind === "worker" ? { outcome: this.review.current(this), workStats: this.meter.view() } : {}) };
  }

  /** Вид запуска без полей, которые меняются сами: счётчики идут от часов, свежесть итога — от файлов на диске. */
  private stableView(): RunView {
    const can = this.can();
    return {
      id: this.id, kind: this.kind, title: this.title, cwd: this.cwd, projectId: this.projectId, parentRunId: this.parentRunId, lead: this.lead, role: this.role,
      ...(this.kind === "worker" ? { taskId: this.taskId, requirementVersion: this.requirementVersion } : {}),
      ...(this.job ? { long: this.job.data } : {}),
      model: this.model, effort: this.effort, ...(this.appliedEffort ? { appliedEffort: this.appliedEffort } : {}), ...(this.dial.deep && this.inTurn ? { turnEffort: this.dial.deep } : {}), ...(this.on.length ? { on: [...this.on] } : {}), ...(this.deps.flows?.holder?.runId === this.id ? { flow: true as const } : {}),...(this.standIn ? { standIn: this.standIn } : {}), mode: this.mode, status: this.status, createdAt: this.createdAt, ...(this.returnedAt ? { returnedAt: this.returnedAt } : {}), updatedAt: this.updatedAt, sessionId: this.sessionId,
      ...(this.init.origin ? { origin: this.init.origin } : {}),
      ...(this.init.checksResult ? { checksResult: this.init.checksResult } : {}),
      ...(this.init.modelVersion ? { modelVersion: this.init.modelVersion } : {}),
      ...(this.writeFiles.length ? { writeFiles: this.writeFiles } : {}),
      ctx: this.ctx, ...this.windowView(), output: this.output, pending: this.cards.size, waitingFor: this.pendingSummary(true), suggestion: this.suggestion, doing: this.doing, error: this.error,
      grants: this.cards.grants,
      ...(can.length ? { can } : {}),
      ...(!this.alive && can.length ? { asleep: true as const } : {}),
      access: this.access,
      ...(this.init.own ? { own: true as const } : {}),
      browser: !!this.init.browser,
      ...(this.init.mcp ? { mcp: this.init.mcp } : {}),
      survey: this.openSurvey(),
      ...(this.consults.used || Object.keys(this.consults.seen).length ? { consults: { used: this.consults.used, seen: { ...this.consults.seen } } } : {}),
      ...(this.softStop ? { softStop: { ...this.softStop } } : {}),
      ...(this.turnCut ? { cut: true as const } : {}), ...(this.byHand ? { byHand: true as const } : {}),
    };
  }

  /** Обрыв последнего хода словами. Не вошла в подписку — просьба самой программы: она говорит, что делать, а «ход оборвался» — нет. */
  cutWords(): string {
    const c = this.turnCut;
    if (c?.kind === "auth") return c.why;
    // Нераспознанную ошибку объясняет только ответ программы: без него в карточке не видно, что случилось
    return `Ход оборвался: ${c?.why ?? "причина неизвестна"}${c?.kind === "unknown" && c.said ? `. Ответ программы: ${c.said.slice(0, 200)}` : ""}`;
  }

  private windowView(): { ctxWindow?: number } {
    const w = this.window ?? this.deps.windowOf?.(this.model);
    return w ? { ctxWindow: w } : {};
  }

  /** Открытый лист опроса этого запуска (открытым бывает один). */
  openSurvey(): RunView["survey"] {
    const it = this.items.findLast((x) => x.k === "survey" && x.state === "open");
    return it?.k === "survey" ? { id: it.id, title: it.title, count: it.questions.length } : null;
  }

  get isActive() {
    return this.status === "working" || this.status === "waiting";
  }

  /** Почему журнал запуска не пишется (код ошибки диска); null — пишется. */
  get saveTrouble(): string | null {
    return this.saveError;
  }

  /** За запуском ещё есть дело: карточка, лист, план, черновик, неушедшая задача, оборванный ход, накопленный отчёт. */
  get waitsSomething(): boolean {
    return (
      this.cards.size > 0 || !!this.planHeld || !!this.restartCut || this.held !== null || this.retryPending || this.heldReplies.length > 0 ||
      this.items.some((x) => "state" in x && (x.state === "open" || x.state === "running" || x.state === "ready"))
    );
  }

  get cleanupReady(): boolean | "cut" {
    if (this.isActive || this.status === "queued" || this.softStop || this.waitsSomething || this.opening || this.unread.length ||
      this.parked.length || this.heldTurn || this.workflows || (this.job && this.job.data.phase !== "finished")) return false;
    return this.status === "idle" && !this.turnCut ? true : "cut";
  }

  get access(): Access {
    return this.init.access?.() ?? "normal";
  }

  /** Идёт пауза, после которой ядро само начнёт ход (повтор после перегрузки сервера или автопродолжение): процесса нет, сообщение запуску начнёт новый ход сразу. */
  get retryPending() {
    return this.retryTimer !== null;
  }

  /** В очереди стоит начатый ход, а не новая задача: сообщения, которое модель не видела, у запуска нет. */
  get turnHeld() {
    return this.status === "queued" && this.held === null;
  }

  /** Эта пауза — перед автопродолжением после лимита ходов, а не перед повтором после сбоя сервера. */
  get resumePending() {
    return this.retryTimer !== null && this.pauseKind === "resume";
  }

  /** Эта пауза — перед просьбой ядра об отчёте: исполнителя остановили на пределе шагов и больше не продолжают. */
  get wrapPending() {
    return this.retryTimer !== null && this.pauseKind === "wrap";
  }

  /** Предел шагов на ход сейчас: настройка владельца читается заново. */
  get maxTurns(): number {
    const m = this.init.maxTurns;
    return typeof m === "function" ? m() : m;
  }

  /** Ход кончился, а фоновая команда ещё идёт: запуск ждёт хода по её уведомлению. Значение — что за команда. */
  get bgWaiting(): string | null {
    return this.bgHold?.what ?? null;
  }

  /**
   * Текст для отчёта Джарвису: ходы, кончившиеся в ожидании фоновой команды, и последний ход — по порядку. У последнего
   * хода — итог (lastReplyText) и перед ним самая длинная реплика хода длиннее LONG_REPLY, если её в итоге нет.
   */
  reportReply(): string {
    const told = this.heldReplies.length > 0 && this.heldReplies.at(-1)!.last === this.lastSaid();
    return [...this.heldReplies.map((h) => h.text), told ? "" : this.turnText()].filter(Boolean).join("\n\n");
  }

  /** Текст последнего хода: самая длинная реплика, если её нет в итоге, и сам итог. */
  private turnText(): string {
    const final = this.lastReplyText(Number.POSITIVE_INFINITY);
    const long = this.turnReplies()
      .filter((t) => t.length > LONG_REPLY && !final.includes(t))
      .reduce((a, t) => (t.length > a.length ? t : a), "");
    return [long, final].filter(Boolean).join("\n\n");
  }

  private lastSaid(): string | null {
    return this.items.findLast((x) => x.k === "text" && !x.inserted)?.id ?? null;
  }

  private holdReply() {
    this.heldReplies.push({ text: this.turnText(), last: this.lastSaid() });
  }

  /**
   * Сводка ядра для оборванного хода без единой реплики (#/r/0fd8d09d: Gemini оборвался на пределе, отчёта не было):
   * какие файлы менялись и последние шаги по ленте. Это слова ядра, а не исполнителя: в отчёте стоят вне его рамки.
   */
  feedSummary(): string {
    const tools: Extract<RunItem, { k: "tool" }>[] = [];
    for (let i = this.items.length - 1; i >= 0 && tools.length < 200; i--) {
      const it = this.items[i]!;
      if (it.k === "user" && !it.miss) break;
      if (it.k === "tool") tools.unshift(it);
    }
    if (!tools.length) return "";
    const changed = [...new Set(tools.filter((t) => /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(t.name) && t.status === "ok" && t.target).map((t) => t.target))];
    const last = tools.slice(-8).map((t) => `- ${shortTool(t.name)}${t.target ? ` · ${t.target.slice(0, 100)}` : ""}${t.status === "err" ? " (ошибка)" : t.status === "cut" ? " (прервано)" : ""}`);
    return [
      `Исполнитель не написал ни строки отчёта. Сводка ядра по ленте: шагов ${tools.length}${changed.length ? `, менялись файлы: ${changed.slice(0, 12).join(", ")}` : ", файлы не менялись"}.`,
      `Последние шаги:\n${last.join("\n")}`,
    ].join("\n");
  }

  /** Реплики модели в последнем ходе (очищенные от секретов), по порядку. Граница хода — как у lastReplyText. */
  private turnReplies(): string[] {
    let i = this.items.length - 1;
    while (i >= 0 && this.items[i]!.k !== "text" && !turnEdge(this.items[i]!) && this.items[i]!.k !== "tool") i--;
    if (i >= 0 && this.items[i]!.k === "result") i--;
    const out: string[] = [];
    for (; i >= 0; i--) {
      const it = this.items[i]!;
      if (turnEdge(it)) break;
      if (it.k === "text" && !it.inserted && it.text.trim()) out.unshift(redact(it.text.trim()));
    }
    return out;
  }

  /**
   * Ход кончился при взведённом будильнике исполнителя (wake_me, core/alarms.ts): отчёта ведущему нет, текст хода копится
   * и уйдёт началом отчёта после пробуждения, как у ожидания фоновой команды. doing — что видят ведущий и панель.
   * ponytail: накопленный текст живёт в памяти ядра; после перезапуска в отчёт идёт только последний ход из ленты.
   */
  holdForAlarm(doing: string) {
    this.holdReply();
    this.doing = doing;
    this.note(`Ход кончился, исполнитель ${doing}: отчёта ведущему этот ход не даёт, ядро разбудит его в срок.`, "plain");
  }

  /** Забрать тексты ходов, которых ведущий не получал: отчёт с этими текстами ушёл Джарвису. Ход без отчёта (лист опроса, карточка) их не сбрасывает: они уйдут следующим. */
  dropHeld(): string {
    const text = this.heldReplies.map((h) => h.text).filter(Boolean).join("\n\n");
    this.heldReplies = [];
    return text;
  }

  // ---------- файлы, приложенные к ответу (show_files, core/tools/files.ts) ----------

  showFiles(files: ShownFile[]) {
    this.upsert({ k: "files", id: randomUUID(), t: Date.now(), files });
  }

  /** Сколько файлов показано с последней реплики или итога хода: потолок держит инструмент. */
  shownInTurn(): number {
    const turn = this.items.slice(this.items.findLastIndex(turnEdge) + 1);
    return turn.reduce((n, x) => n + (x.k === "files" ? x.files.length : 0), 0);
  }

  /**
   * Файлы для отчёта ведущему: показанные с прошлого отчёта, в том числе в ходах, которые отчёта не дали (будильник, лист
   * опроса, фоновая команда). Один файл — один раз, последним видом.
   */
  takeShown(): ShownFile[] {
    const files = new Map<string, ShownFile>();
    for (const x of this.items) {
      if (x.k !== "files" || this.toldFiles.has(x.id)) continue;
      this.toldFiles.add(x.id);
      for (const f of x.files) files.set(f.path, f);
    }
    return [...files.values()];
  }

  // ---------- элементы ленты ----------

  private upsert(item: RunItem, opts: { quiet?: boolean } = {}) {
    const i = this.items.findIndex((x) => x.id === item.id);
    if (i === -1) {
      this.items.push(item);
      if (this.items.length > MAX_ITEMS) this.dropOldest();
    } else this.items[i] = item;
    this.saidNow?.push(item.id);
    if ((item.k === "think" && !item.streaming) || (item.k === "tool" && (item.diff?.text || item.task?.result))) this.dropDetails();
    this.updatedAt = Date.now();
    if (!opts.quiet) this.emitItem(item);
  }

  /**
   * Лишние старые записи. Остаются план и реплики людей: без задачи и уточнений лента и пакет пересменки теряют смысл.
   * Показанные файлы тоже: галерея разговора доходит до первого снимка. Мысли в счёт не идут, но уходят вместе со своими
   * шагами. Сколько ушло, говорит строка после первой реплики.
   */
  private dropOldest() {
    const files = (x: RunItem) => x.k === "files" || (x.k === "report" && !!x.files?.length);
    const count = (x: RunItem) => (x.k === "think" || x.k === "user" || x.k === "todos" || x.k === "past" || files(x) || x.id === CUT_ID ? 0 : 1);
    let extra = this.items.reduce((n, x) => n + count(x), 0) - MAX_ITEMS;
    if (extra <= 0) return;
    let gone = extra;
    const was = this.find(CUT_ID, "note");
    gone += was?.cut ?? 0;
    const left = this.items.filter((x) => {
      if (x.id === CUT_ID) return false;
      if (extra <= 0 || (x.k !== "think" && !count(x))) return true;
      extra -= count(x);
      return false;
    });
    const at = left[0]?.k === "user" ? 1 : 0;
    left.splice(at, 0, { k: "note", id: CUT_ID, t: left[0]?.t ?? Date.now(), tone: "plain", cut: gone, text: `Старые шаги не показаны: ${gone}. Целиком разговор — в истории сессии.` });
    this.items = left;
  }

  /** Подробности сверх DETAIL_MAX — у самых старых записей. Панель держит то, что уже получила, до перечитывания ленты. */
  private dropDetails() {
    const size = (x: RunItem) => (x.k === "think" ? x.text.length : x.k === "tool" ? (x.diff?.text?.length ?? 0) + (x.task?.result?.length ?? 0) + (x.task?.flow ? x.task.flow.agents.length * 150 : 0) : 0);
    let extra = this.items.reduce((n, x) => n + size(x), 0) - DETAIL_MAX;
    if (extra <= 0) return;
    this.items = this.items.flatMap((x) => {
      const n = extra > 0 ? size(x) : 0;
      if (!n) return [x];
      extra -= n;
      if (x.k !== "tool") return [];
      const { diff, task, ...rest } = x;
      return [{ ...rest, ...(diff ? { diff: { add: diff.add, del: diff.del, cut: true as const } } : {}), ...(task ? { task: { ...task, result: undefined, flow: undefined } } : {}) }];
    });
  }

  private emitItem(item: RunItem) {
    if ((item.k === "text" || item.k === "think") && item.streaming) this.sent.set(item.id, maskVault(item.text));
    else this.sent.delete(item.id);
    this.rev++;
    this.deps.emit("run-item", { runId: this.id, rev: this.rev, item });
  }

  /** Убрать записи из ленты: отозванная реплика отказавшей модели, пустой обрывок потока. */
  private dropItems(ids: string[]) {
    const gone = new Set(ids.filter((id) => this.items.some((x) => x.id === id)));
    if (!gone.size) return;
    this.items = this.items.filter((x) => !gone.has(x.id));
    for (const id of gone) {
      clearTimeout(this.flushTimers.get(id));
      this.flushTimers.delete(id);
      this.sent.delete(id);
    }
    this.rev++;
    this.updatedAt = Date.now();
    this.deps.emit("run-item", { runId: this.id, rev: this.rev, gone: [...gone] });
  }

  /** Пометка на репликах: дошли ли они до модели. Нет miss — дошли. */
  private mark(ids: string[], miss?: "wait" | "lost" | "returned") {
    for (const id of ids) {
      const it = this.find(id, "user");
      if (!it || it.miss === miss) continue;
      const { miss: _was, ...rest } = it;
      this.upsert(miss ? { ...rest, miss } : rest);
    }
  }

  private find<K extends RunItem["k"]>(id: string, k: K): Extract<RunItem, { k: K }> | undefined {
    const it = this.items.find((x) => x.id === id);
    return it && it.k === k ? (it as Extract<RunItem, { k: K }>) : undefined;
  }

  note(text: string, tone: Extract<RunItem, { k: "note" }>["tone"] = "plain") {
    this.upsert({ k: "note", id: randomUUID(), t: Date.now(), tone, text });
  }

  addItem(item: RunItem) {
    this.upsert(item);
  }

  private setStatus(s: RunStatus) {
    if (this.status === s) return;
    if (s === "working" && this.status !== "waiting") this.byHand = false;
    this.job?.waiting(s === "waiting");
    this.meter.transition(s);
    this.status = s;
    this.deps.changes?.turn(this);
    if (s !== "queued" && !this.isActive && !this.openSurvey()) this.deps.writeGuard?.release(this);
    this.updatedAt = Date.now();
    this.deps.emit("runs", null);
  }

  // ---------- управление ----------

  /**
   * Отправить сообщение запуску; by — чьи это слова. Процесс поднимается при первом сообщении или после остановки.
   * Запуску, который ждёт старта, сообщение дописывается к задаче и уйдёт вместе с ней; остановленному до старта —
   * уходит сразу, тоже вместе с задачей, которую модель ещё не видела.
   */
  send(by: Author, text: string, files: string[] = [], alsoShown: string[] = [], shown?: string, attempt?: string, turn?: TurnSettings) {
    const id = this.say(shown ?? text, files, alsoShown, shown !== undefined && shown !== text ? text : undefined, turn?.word, by === "system");
    this.keep(by, text, files, id, turn);
    if (this.status !== "queued" && !this.shutdown.holding) this.deliver(attempt);
    this.deps.saveNow?.(this);
  }

  /** Дописать текст к тому, что модель ещё не видела. Смешанный текст человеком не помечается. */
  private keep(by: Author, text: string, files: string[], item: string, turn?: TurnSettings) {
    // Слово режима в любом из дописанных текстов включает его на весь ход
    if (turn) this.heldTurnSet = { ...this.heldTurnSet, ...turn, ...(this.heldTurnSet?.word ? { word: true } : {}) };
    if (this.held === null) [this.heldBy, this.heldPrior] = [by, false];
    else if (by !== this.heldBy) this.heldBy = ownerSaid(by) && ownerSaid(this.heldBy) ? "composed" : "lead";
    this.held = joinText(this.held, text);
    this.heldFiles.push(...files);
    this.heldItems.push(item);
  }

  /**
   * Реплика владельца в ленте. files уйдут модели блоками; alsoShown — файлы, которые ядро уже положило копией
   * в папку проекта: модель получает их путём в тексте, а в ленте они видны рядом с остальными.
   */
  private say(text: string, files: string[], alsoShown: string[], full?: string, word?: boolean, service?: boolean): string {
    const all = [...files, ...alsoShown];
    const refs = all.length ? (this.deps.attachments?.refs(all) ?? []) : [];
    if (all.length) this.deps.attachments?.markSent(all, this.id);
    for (const ref of refs) this.attachmentIds.add(ref.id);
    const id = randomUUID();
    this.upsert({ k: "user", id, t: Date.now(), text, ...(service && this.job ? { longService: this.job.data.phase === "queued" ? "continue" as const : "notice" as const } : {}), ...(refs.length ? { files: refs } : {}), ...(full ? { full: maskVault(full).slice(0, USER_FULL_MAX) } : {}), ...(word ? { ultra: true as const } : {}) });
    return id;
  }

  /**
   * Поставить запуск ждать старта: сообщение видно в ленте, процесс не поднимается, пока ядро не вызовет release()
   * (pumpQueue зовёт его сразу, если запуск ничто не держит). Сообщение дописывается к тому, что модель ещё не видела;
   * время постановки у уже ждущего запуска сохраняется.
   */
  hold(by: Author, text: string, files: string[] = [], alsoShown: string[] = [], shown?: string, turn?: TurnSettings) {
    this.clearRetry();
    const id = this.say(shown ?? text, files, alsoShown, undefined, turn?.word, by === "system");
    if (this.status !== "queued") this.deps.writeGuard?.begin(this);
    this.keep(by, text, files, id, turn);
    if (this.status !== "queued") this.queuedAt = Date.now();
    this.setStatus("queued");
    this.deps.saveNow?.(this);
  }

  /** Запуск больше ничто не держит: отложенная задача или автоматический ход уходит модели. */
  release() {
    if (this.status !== "queued") return;
    if (this.held === null) {
      const turn = this.heldTurn;
      this.heldTurn = null;
      turn?.();
      return;
    }
    if (this.heldTurnSet && !this.dial.took(this.heldTurnSet)) return void this.releaseTurn();
    this.deliver();
  }

  /**
   * Очередь подошла сообщению с настройками на один ход. Допуск, полученный при отправке, мог устареть (сменилась модель,
   * её список, прошёл перезапуск ядра): он сверяется заново, потом настройки берёт программа, потом уходит сообщение. Отказ или
   * «Прервать» возвращает набранное владельцем в поле вместе с выбором; чужой текст остаётся при запуске и уйдёт с ближайшим
   * сообщением, как обычный.
   */
  private async releaseTurn() {
    // Папка и память заняты с этой минуты; дописанное за это время уйдёт вместе с ним (deliver)
    this.setStatus("working");
    const mine = (this.releasing = new AbortController());
    await Promise.race([this.deps.modesReady?.(this).catch(() => undefined), once(mine.signal, "abort")]);
    // Запуск остановили и успели отпустить снова: сообщение ведёт новый проход
    if (this.releasing !== mine) return;
    this.releasing = null;
    if (this.status !== "working") return;
    const no = mine.signal.aborted
      ? "ход прерван"
      : (this.turnOff() ?? (this.heldTurnSet ? await this.deepen(this.heldTurnSet, true).then(() => null, (e: Error) => e.message) : null));
    // Запуск остановили или процесс упал: об этом уже сказано, а текст ждёт следующего сообщения
    if (this.status !== "working") return this.levelBack();
    if (no === null) return this.deliver();
    const back = this.heldBack();
    this.dropTurn();
    this.error = `Сообщение не ушло: ${no}. ${back ? "Текст и выбор вернулись в поле ввода" : "Напиши ещё раз — оно уйдёт вместе с новым, на обычных настройках"}`;
    this.note(this.error, "coral");
    this.setStatus("error");
    this.deps.onError?.(this);
  }

  /** Почему настройки хода, которые ждут вместе с текстом, сейчас не годятся; null — годятся или их нет. */
  private turnOff(): string | null {
    const t = this.heldTurnSet;
    if (t?.effort) t.effort = this.adjustEffort(t.effort) ?? t.effort;
    return t?.effort || t?.speed ? (this.deps.turnProblem?.(this, t) ?? null) : null;
  }

  /**
   * Вернуть в поле ввода отложенный текст, который так и не ушёл. Только целиком набранный владельцем: у задачи ведущего и у
   * текста с приписками ядра (мини-ТЗ, реплика до перезапуска) в ленте лежит не всё, и владелец потерял бы остальное.
   */
  private heldBack(): boolean {
    const shown = this.heldItems.map((id) => this.find(id, "user"));
    if (!ownerSaid(this.heldBy) || !shown.length || this.heldPrior || shown.some((x) => !x || x.full)) return false;
    this.handBack(this.heldItems.splice(0), this.heldTurnSet);
    this.held = null;
    this.heldFiles = [];
    return true;
  }

  /** Реплики владельца, которых модель не получила: текст, файлы и выбор на ход панель кладёт обратно в поле (sentReturned). */
  private handBack(ids: string[], turn?: TurnSettings) {
    for (const id of ids) {
      const it = this.find(id, "user");
      if (!it) continue;
      const pick: TurnPicked = { ...(turn?.effort ? { deep: true } : {}), ...(turn?.speed ? { fast: true } : {}), ...(turn?.word === false ? { plain: true } : {}) };
      this.upsert({ ...it, miss: "returned", ...(Object.keys(pick).length ? { pick } : {}) });
      this.deps.attachments?.unmarkSent((it.files ?? []).map((f) => f.id), this.id);
    }
  }

  /** Сообщения, которых программа не взяла: набранное владельцем — в поле, строки ядра — к следующему. true — было что вернуть. */
  private returnUnread(list: Unread[]): boolean {
    const back = list.filter((u) => ownerSaid(u.by) && u.ownItems?.length);
    if (!back.length) return false;
    if (this.opening && back.includes(this.opening)) this.opening = null;
    this.unread = this.unread.filter((u) => !back.includes(u));
    this.carry.unshift(...back.flatMap((u) => u.lines));
    for (const u of back) {
      this.mark(u.items.filter((id) => !u.ownItems!.includes(id)), "lost");
      this.handBack(u.ownItems!, u.turn);
    }
    return true;
  }

  /** Уровень и скорость на этот ход больше не действуют; слово режима в самом тексте остаётся. */
  private dropTurn() {
    this.heldTurnSet = this.heldTurnSet?.word ? { word: true } : undefined;
  }

  // ---------- уровень и скорость на один ход ----------

  /**
   * Поставить уровень мышления и скорость на ход, который сейчас начнётся: программа берёт их до сообщения. Отказ —
   * исключением, и сообщение ещё не ушло. Прежнее возвращает levelBack: с концом хода, прерыванием или вместе с процессом.
   */
  async deepen(turn: TurnSettings, queued = false): Promise<void> {
    if (this.raising) throw fail("Настройки этого хода уже меняются: повтори через пару секунд", 409);
    const mine = (this.raising = { queued, cut: false });
    if (turn.effort) turn.effort = this.adjustEffort(turn.effort) ?? turn.effort;
    const renew = () => this.alive && this.renewModes && !this.inTurn && (this.retire(), true);
    renew();
    const fresh = !this.alive;
    const was = { status: this.status, error: this.error };
    const refuse = (why: string, code = 502) => fail(`${turnTitle(turn)} не включилось: ${why}`, code);
    try {
      this.clearIdle();
      if (fresh) this.start();
      let q = this.q!;
      let no = await this.dial.raise(turn);
      // Поднятый процесс не сказал, на чём работает: настройки берёт следующий. Конец этому кладёт RunDial.check
      while (q === this.q && !mine.cut && this.status === was.status && renew()) {
        this.start();
        q = this.q!;
        no = await this.dial.raise(turn);
      }
      if (q !== this.q || !this.alive) throw refuse(this.error ?? "программа завершилась");
      if (no !== null) throw refuse(no);
      if (mine.cut) throw refuse("ход прерван", 409);
      if (this.inTurn || this.status !== was.status) throw refuse("пока программа отвечала, начался другой ход", 409);
    } catch (e) {
      this.levelBack();
      // Процесс подняли ради этого хода, а хода нет: запуск остаётся, каким был
      if (fresh && this.alive && !this.inTurn) {
        this.retire();
        this.error = was.error;
      } else if (this.alive && this.status === "idle") this.scheduleSleep();
      throw e;
    } finally {
      this.raising = null;
    }
  }

  /** Сообщение после deepen хода не начало (отказ до отправки, очередь старта): прежние настройки возвращаются сразу. */
  deepenDone() {
    if (!this.dial.raised || this.inTurn) return;
    this.levelBack();
    if (this.status === "idle") this.scheduleSleep();
    else if (!this.isActive) this.retire();
  }

  /**
   * Вернуть уровень и скорость, поставленные на один ход, и забыть слово режима. Следующее сообщение ждёт, пока программа подтвердит
   * прежний уровень (Inbox); не подтвердила — его берёт новый процесс (unconfirmed).
   */
  private levelBack() {
    this.wordTurn = false;
    this.dial.back();
  }

  /** На чём работает программа, неизвестно: её процесс закрывается, а сообщения, которых модель не видела, берёт новый. */
  private unconfirmed(why: string) {
    this.note(`Программа не подтвердила модель, уровень и режимы: ${why}. Её процесс закроется, новый начнёт с выбранными.`, "amber");
    // Процесс сменит deepen: он ждёт этого же ответа
    if (this.raising) return;
    const first = this.inbox.first;
    // Прошлый ход кончился, а следующий ждёт только этого ответа
    if (this.nextHold || (first && !this.unread.some((u) => u.raw === first))) this.swap();
    else if (this.status === "idle" && !this.workflows) this.sleep();
    else this.respawn = true;
  }

  /** Сменить процесс посреди начатого хода: сообщения, которых модель ещё не видела, переходят к новому как есть. */
  private swap() {
    const { opening, unread, wordTurn } = this;
    const again = [...new Set([...unread.flatMap((u) => u.raw ?? []), ...this.inbox.take()])];
    this.opening = null;
    this.unread = [];
    this.retire();
    this.start();
    [this.opening, this.unread, this.wordTurn, this.inTurn] = [opening, unread, wordTurn, true];
    void this.dial.word();
    for (const m of again) this.inbox.push(m);
    this.setStatus("working");
  }

  /** Отдать модели отложенный текст (held) с его вложениями. Отказ по вложению текст не теряет: он уйдёт следующим сообщением. */
  private deliver(attempt?: string) {
    // Очередь подошла, программа берёт уровень этого хода: дописанное уйдёт вместе с задачей
    if (this.raising?.queued || this.releasing) return;
    const problem = this.filesProblem(this.heldFiles);
    if (problem) {
      // Негодное вложение или лишний объём следующую попытку не держат: их приложат заново. PDF, чьи страницы ещё готовятся, остаётся
      const each = this.heldFiles.map((id) => ({ id, why: this.filesProblem([id]) }));
      this.heldFiles = each.some((x) => x.why) ? each.filter((x) => !x.why || x.why === PDF_PENDING).map((x) => x.id) : [];
      this.levelBack();
      this.error = problem;
      this.note(problem, "coral");
      this.setStatus("error");
      if (attempt) this.deps.onDelivery?.(this, { type: "delivery", attempts: [attempt], state: "rejected" });
      this.deps.onError?.(this);
      return;
    }
    const text = this.held ?? "";
    const files = this.heldFiles;
    const by = this.heldBy;
    const items = this.heldItems.splice(0);
    // Настройки могли ждать вместе с текстом, а модель, её список уровней и запреты за это время — измениться
    const off = this.turnOff();
    // Уровень хода программа берёт до сообщения (deepen); не взяла — ход идёт на обычном, и лента это говорит
    const late = !off && !!this.heldTurnSet && !this.dial.took(this.heldTurnSet) && this.heldTurnSet;
    if (off) this.levelBack();
    if (off || late) this.dropTurn();
    if (off) this.note(`Настройки на этот ход не включились: ${off}. Он идёт как обычно.`, "amber");
    if (late) this.note(`${turnTitle(late)} на этот ход не включилось: он идёт как обычно.`, "amber");
    const turn = this.heldTurnSet;
    this.held = null;
    this.heldFiles = [];
    this.heldTurnSet = undefined;
    // Новое сообщение — новая работа: отметка мягкой остановки снята (саму просьбу об остановке ядро ставит после отправки)
    this.softStop = null;
    // Запуску написали (владелец или Джарвис): счёт автопродолжений начинается заново, просьба об отчёте снята —
    // ход начинает это сообщение, инструменты в нём открыты
    this.resumes = 0;
    this.wrapping = null;
    // Новое сообщение ведущего или владельца — новая задача: счёт консультаций начинается заново (решение владельца 06.12).
    // Автопродолжение после предела шагов идёт sendSystem и счёт не сбрасывает
    this.consults.used = 0;
    this.post(by, text, files, attempt, items, turn);
  }

  /**
   * Разговор ведущего сменился, а сообщение не ушло (отказ по вложению): дальше его несёт carry, как и всё непрочитанное.
   * Возвращает вложения, оставшиеся при нём: новому разговору нужен доступ к ним.
   */
  heldToCarry(): string[] {
    if (this.held === null) return [];
    const files = this.heldFiles.splice(0);
    this.carry.push(`Сообщение владельца, которое не ушло из-за вложения (ты его ещё не видел):\n${this.held}${files.length ? `\nВложения этого сообщения: ${files.join(", ")}` : ""}`);
    this.held = null;
    this.heldItems = [];
    this.heldTurnSet = undefined;
    return files;
  }

  /** Разговор снова текущий у своего ведущего. Остановка и ошибка сняты, как после перезапуска ядра: процесс поднимет первое сообщение. */
  comeBack(at: number) {
    this.returnedAt = at;
    this.error = null;
    this.transportLost = false;
    this.setStatus("idle");
    this.deps.saveNow?.(this);
  }

  /** Строки, которые ждали следующего хода, забирает новый разговор: реплики этого больше ничего не ждут. */
  takeCarry(): string[] {
    this.mark(this.items.flatMap((x) => (x.k === "user" && x.miss === "lost" ? [x.id] : [])));
    return this.carry.splice(0);
  }

  private filesProblem(files: string[]): string | null {
    return files.length ? (this.deps.attachments?.documentProblem?.(files, this.deps.nativePdf?.(this.model) ?? true) ?? null) : null;
  }

  /** Отдать процессу сообщение вместе со строками ядра (carry); процесса нет — поднять. */
  private post(by: Author, text: string, files: string[], attempt?: string, items: string[] = [], turn?: TurnSettings) {
    // Ход уже идёт: модель увидит сообщение после текущего шага, а до него процесс могут снять (keepUnread)
    const midTurn = this.alive && !this.bgHold && (this.isActive || this.inTurn);
    // Процесс не подтвердил обычный уровень: новый ход начинает новый процесс
    if (this.alive && this.renewModes && !midTurn) this.retire();
    if (!midTurn) this.takeUnheard();
    const pure = !this.carry.length;
    const body = pure ? text : `${this.carry.map((c) => `(${c})`).join("\n")}\n\n${text}`;
    const uuid = attempt ?? randomUUID();
    const point = !midTurn && items.length === 1 && ownerSaid(by) && this.checkpoints;
    if (point) this.deps.changes?.point(this.id, uuid);
    let msg: Unread | null = null;
    // Пометка «уйдёт со следующим сообщением» исполнена: это сообщение уносит и прежние реплики
    const lost = this.items.flatMap((x) => (x.k === "user" && x.miss === "lost" ? [x.id] : []));
    this.mark(lost);
    // У хода ядра (повтор, разбор отчёта) своих слов для возврата нет, а уехавшие с ним письма и строки есть только здесь
    const lines = this.carry.filter((c) => !this.once.has(c));
    this.once.clear();
    if (by !== "system" || lines.length || files.length || lost.length) {
      msg = { by, text: by === "system" ? "" : text, lines, files, due: false, items: [...lost, ...items], ownItems: items, uuid, ...(turn?.word ? { word: true as const } : {}), ...(turn ? { turn } : {}) };
      if (!midTurn) this.opening = msg;
      else {
        this.unread.push(msg);
        this.mark(msg.items, "wait");
      }
    }
    this.unreadLeft = false;
    this.clearIdle();
    this.clearRetry();
    // Сообщение ждущему фоновую команду начинает новый ход сразу: ожидание снято, команда идёт дальше
    this.clearBgHold();
    this.inTurn = true;
    this.carry = [];
    this.suggestion = null;
    const nativePdf = this.deps.nativePdf?.(this.model) ?? true;
    // Сообщение без вложений уходит строкой, как раньше; с вложениями — блоками, собранными сейчас, а не при постановке в очередь.
    const made = files.length && this.deps.attachments ? this.deps.attachments.compose(body, files, { tool: this.kind === "jarvis", nativePdf }) : { content: body, mediaBytes: 0 };
    if (!this.alive) this.start(point);
    const message = {
      type: "user", message: { role: "user", content: made.content }, parent_tool_use_id: null, uuid, ...this.stamp(by, pure),
      // Набранное владельцем работает как в терминале («/compact», «@файл»). Слова ядра и ведущих — буквальный текст, но
      // только когда в них есть что исполнить: вместе с этим программа пропускает подсказки начала хода (workers.md)
      ...((!(by === "owner" && pure) && risksCommand(body)) ||
          (by === "owner" && pure && literalSlash(body, this.cwd, this.kind === "worker", () => this.init.skills?.().off ?? []))
          ? { client_composed: true as const } : {}),
    } as SDKUserMessage;
    if (msg) msg.raw = message;
    // Слово режима программа ищет в самом сообщении: разрешение приходит ей раньше (сообщение ждёт ответа в Inbox)
    if (!midTurn) this.wordTurn = !!turn?.word;
    else if (turn?.word) this.wordTurn = true;
    void this.dial.word().then((no) => no !== null && this.wordTurn && this.note(`Слово ultracode в этом ходе не сработает: ${no}.`, "amber"));
    this.inbox.push(guardedMessage(message, this.admissionCheck));
    if (attempt) this.submittedReport = attempt;
    // Сообщение запуску, который стоит на карточке, карточку не закрывает: он по-прежнему ждёт клика, а сообщение увидит после него.
    this.setStatus(this.cards.size ? "waiting" : "working");
    if (made.mediaBytes) {
      const before = this.media;
      this.media += made.mediaBytes;
      if (before <= MEDIA_NOTE && this.media > MEDIA_NOTE)
        this.note(
          `В разговоре накопилось ${Math.round(this.media / 1048576)} МБ изображений и PDF — ${this.kind === "jarvis" ? "сделай пересменку" : "начни новую сессию"}, иначе программа начнёт выбрасывать старые вложения из запроса.`,
          "amber",
        );
    }
  }

  /**
   * Метка происхождения. human — только у текста, который владелец набрал сам и к которому ядро ничего не приписало.
   * Поручение ведущего и строки ядра идут без метки, а не служебными (isSynthetic): служебное режим auto не считает
   * заданием и отказывает исполнителю даже в том, что ему прямо поручено (удалить названную папку, поправить свой коммит).
   * Опасное и так ждёт карточки владельца: жёсткий список решает ядро, а не режим.
   */
  private stamp(by: Author, pure: boolean): Partial<SDKUserMessage> {
    return by === "owner" && pure ? { origin: { kind: "human" } } : {};
  }

  /**
   * Процесс снят, а дописанное к ходу модель могла не увидеть: текст уходит со следующим сообщением запуску, каким бы
   * оно ни было (повтор, автопродолжение, реплика). Вложения ведущему названы по id — их открывает его инструмент.
   */
  private keepUnread() {
    this.takeUnheard();
    const list = this.unread.splice(0);
    if (!list.length) return;
    this.unreadLeft = true;
    this.toCarry(list, "дописанное к прошлому ходу: процесс закрылся раньше, чем ты его прочитал, или сразу после");
    this.note("Процесс закрылся, и дописанное к ходу сообщение агент мог не прочитать: ядро отдаст его вместе со следующим.", "amber");
  }

  /** Подсказка ядра, которую программа до конца хода не взяла, уходит со следующим сообщением, с пометкой, что она о прошлом ходе. */
  private takeUnheard() {
    const list = this.q?.unheard?.() ?? [];
    if (!list.length) return;
    this.carry.push(...list.map((text) => `Подсказка ядра к прошлому ходу: он кончился раньше, чем она до тебя дошла. ${text}`));
    this.note("Подсказка ядра до агента не дошла: ход кончился раньше. Ядро отдаст её вместе со следующим сообщением.", "plain");
  }

  /** Вернуть недошедшее в carry, впереди строк, которые легли туда позже: строки ядра — как были, слова людей — с причиной. */
  private toCarry(list: Unread[], how: string) {
    const back: string[] = [];
    for (const u of list) {
      const ids = this.kind === "jarvis" && u.files.length ? `\nВложения этого сообщения: ${u.files.join(", ")}` : "";
      back.push(...u.lines);
      if (u.text || ids) back.push(`Сообщение ${ownerSaid(u.by) ? "владельца" : "ведущего"}, ${how}. Если ты его ещё не учёл, учти сейчас:\n${u.text}${ids}`);
      if (this.kind === "worker") this.heldFiles.push(...u.files);
      this.mark(u.items, "lost");
    }
    this.carry.unshift(...back);
  }

  /** Процесс снят, а на начавшее ход модель не ответила: в разговор программы оно могло не попасть. */
  private keepOpening(why: string) {
    const u = this.opening;
    this.opening = null;
    if (u) this.toCarry([u], `на которое ты не ответил: ${why}`);
  }

  /**
   * Строки следующего сообщения, которые после сорванной доставки не возвращаются: отчёты вернёт ящик ведущего, а
   * состояние исполнителей к следующему ходу уже другое, и ведущий напишет его заново.
   */
  carryOnce(...lines: string[]) {
    this.carry.push(...lines);
    for (const l of lines) this.once.add(l);
  }

  /** Сообщение не ушло: такие строки ему больше не нужны. После отправки снимать уже нечего. */
  dropOnce() {
    if (this.once.size) this.carry = this.carry.filter((c) => !this.once.has(c));
    this.once.clear();
  }

  /**
   * Квитанция программы о сообщениях. Отказ и неизвестность решаются с концом хода: ответ модели на начавшее ход
   * главнее квитанции. Хода нет — сразу.
   */
  private delivered(m: DeliveryEvent) {
    const ids = new Set(m.attempts);
    // Уровень, с которым ход взяли: поднятый на один ход выбором запуска не считается
    const chosen = m.effort !== undefined && m.effort === this.effort && !this.dial.deep;
    if (m.state === "accepted") {
      if (chosen) this.provenEffort = this.effort;
      // Программа начала ход по дописанному: ждать его начала больше не нужно
      if (this.nextHold && this.unread.some((u) => ids.has(u.uuid))) {
        this.clearNextHold();
        this.inTurn = true;
      }
      return;
    }
    if (m.state === "rejected" && m.declined) {
      const { reason } = m.declined;
      // Новый уровень программа не взяла: дальше действует последний принятый. Выбор, сделанный за время ответа, остаётся
      if (chosen && this.effort !== this.provenEffort) void this.setEffort(this.provenEffort).catch(() => undefined);
      // Отказ до начала хода. Вернуть только набранное владельцем, иначе оно уйдёт ещё раз через settle и carry.
      if (this.returnUnread([...(this.opening ? [this.opening] : []), ...this.unread].filter((u) => ids.has(u.uuid)))) {
        this.note(`Программа не приняла сообщение: ${redact(reason).slice(0, 300)}. Текст возвращён в поле ввода.`, "amber");
        this.deps.saveNow?.(this);
      }
    }
    if (m.state !== "rejected" && m.state !== "uncertain") return;
    for (const u of [...(this.opening ? [this.opening] : []), ...this.unread]) if (ids.has(u.uuid)) u.doubt = true;
    if (!this.inTurn) this.settle();
  }

  /** Сообщения, про которые программа ответила отказом или промолчала, уйдут со следующим сообщением запуску. */
  private settle() {
    const late = this.unread.filter((u) => u.doubt);
    const list = [...(this.opening?.doubt ? [this.opening] : []), ...late];
    if (!list.length) return;
    if (this.opening?.doubt) this.opening = null;
    this.unread = this.unread.filter((u) => !u.doubt);
    if (late.length) this.unreadLeft = true;
    this.toCarry(list, "которое могло до тебя не дойти: программа его не подтвердила");
    this.note("Программа не подтвердила, что сообщение дошло до агента: ядро отдаст его вместе со следующим.", "amber");
    this.deps.saveNow?.(this);
    // Ждать хода по нему уже нечего. Итог отказа, если он идёт следом, придёт раньше этого срока и назовёт причину
    if (this.nextHold && !this.unread.length) this.waitNext(0);
  }

  /** Сообщение владельца, отложенное пересменкой (Lead.late): до отправки оно лежит в журнале, чтобы пережить падение ядра. null — ушло. */
  park(m: { text: string; files: string[] } | null) {
    this.parked = m ? [...this.parked, { by: "owner", text: m.text, lines: [], files: m.files, due: false, items: [], uuid: "" }] : [];
    this.deps.saveNow?.(this);
  }

  /** Модель увидела эти сообщения: пометка «ещё не прочитано» снята, и журнал знает об этом сразу. */
  private readUp(read: (u: Unread) => boolean) {
    const seen = this.unread.filter(read);
    for (const u of seen) this.confirmMessage(u);
    if (!seen.length) return;
    if (!this.isActive) this.lateRead = true;
    this.unread = this.unread.filter((u) => !seen.includes(u));
    this.mark(seen.flatMap((u) => u.items));
    this.deps.saveNow?.(this);
  }

  /**
   * Программа назвала сообщения, которые этот ход уже прочитал; ответ модели значит, что начавшее ход до неё дошло.
   * Итог (final) того же не значит, если программа от сообщения отказалась: хода не было.
   */
  private confirmMessage(u: Unread) {
    if (!ownerSaid(u.by) || !u.uuid || !u.ownItems?.length || u.doubt || !this.can().includes("rewindFiles")) return;
    for (const id of u.ownItems) {
      const it = this.find(id, "user");
      if (it) this.upsert({ ...it, uuid: u.uuid });
    }
  }

  private heard(m: { user_message_uuid?: string; user_message_uuids?: string[] }, final = false) {
    if (!this.unread.length && !this.opening) return;
    const ids = new Set(m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []));
    if (ids.size) this.readUp((u) => ids.has(u.uuid) && !u.doubt);
    if (!this.opening || (final && this.opening.doubt)) return;
    if (!final || ids.has(this.opening.uuid)) this.confirmMessage(this.opening);
    this.opening = null;
    this.deps.saveNow?.(this);
  }

  /**
   * Внутреннее системное сообщение в тот же разговор (например, сжатый отчёт от воркера или запрос пересменки):
   * в ленте не рисуется как реплика человека, но запускает ход модели.
   */
  sendSystem(text: string, attempt?: string) {
    // Вложения непрочитанного сообщения (keepUnread) едут с ним; не готовы или их текст ещё не ушёл (held) — ждут следующего
    const files = this.held !== null || this.filesProblem(this.heldFiles) ? [] : this.heldFiles.splice(0);
    this.post("system", text, files, attempt);
  }

  /**
   * Итог крайнего хода агента (очищенный от секретов): отчёт Джарвису, резюме пересменки, сводка обхода.
   * Ход — всё после предыдущего result или реплики: системные сообщения (sendSystem) реплик в ленте не оставляют.
   * Итог — финальное сообщение, то есть текст после последнего инструмента. Если оно короче MIN_FINAL
   * («Готово» после записи в журнал), добираются реплики перед ним, пока влезают в лимит. Итог длиннее
   * лимита теряет середину, а не хвост: в хвосте отчёта стоит «что нужно от владельца».
   */
  lastReplyText(maxLen: number, minFinal = MIN_FINAL): string {
    const said = (it: RunItem): it is Extract<RunItem, { k: "text" }> => it.k === "text" && !it.inserted;
    const step = (it: RunItem) => it.k === "tool" || it.k === "ask" || it.k === "plan";
    let i = this.items.length - 1;
    // result только что закрытого хода и всё, что ядро положило после него, к ответу не относятся
    while (i >= 0 && !said(this.items[i]!) && !step(this.items[i]!) && !turnEdge(this.items[i]!)) i--;
    if (i >= 0 && this.items[i]!.k === "result") i--;
    const parts: string[] = [];
    let len = 0;
    for (; i >= 0; i--) {
      const it = this.items[i]!;
      if (turnEdge(it) || (step(it) && len >= minFinal)) break;
      if (!said(it)) continue;
      const t = redact(it.text.trim());
      if (!t) continue;
      if (parts.length && len + t.length + 2 > maxLen) break;
      parts.unshift(t);
      len += t.length + 2;
    }
    return squeeze(parts.join("\n\n"), maxLen);
  }

  fileCheckpoints = false;

  private start(ownerTurn = ownerSaid(this.heldBy)) {
    this.sessionFloor = this.adjustEffort(null);
    this.alive = true;
    this.transportLost = false;
    this.stopping = false;
    this.error = null;
    this.inbox = new Inbox(() => this.dial.busy);
    this.respawn = false;
    this.pages = NO_PAGES;
    // Два процесса на одной сессии не живут: остановленный снимается до подъёма нового
    this.closeStopped?.();
    // Уровень фоновых задач — на процесс: при старте Claude Code его не присылает, набор начинается пустым
    this.bgTasks = [];
    this.bgNoticed.clear();
    // Прошлый ход мог кончиться без итога (остановка, падение): его признаки новому не достаются
    this.resetTurn();
    this.standIn = null;
    this.said.clear();
    this.bgAgent = false;
    // Браузер — сервер chrome-devtools в наборе MCP процесса: решение принимается здесь, а не при создании запуска, поэтому
    // выключатель владельца действует со следующим процессом. Отказ по выключенному браузеру перехват даёт сразу.
    const devtools = this.init.browser?.on() ? this.init.browser.server() : null;
    this.chrome = !!devtools;
    const base = this.init.options;
    // Сервер браузера в наборе — с блок-листом адресов ядра, откуда бы он ни пришёл: запуск с браузером, имя в задаче,
    // свой сервер проекта под тем же именем
    const named = (base.mcpServers as Record<string, McpConfig> | undefined)?.[AGENT_BROWSER];
    this.namedBrowser = !!named;
    const agentBrowser = devtools ?? named;
    const mcpServers = agentBrowser ? { ...base.mcpServers, [AGENT_BROWSER]: withBlocklist(agentBrowser) as NonNullable<Options["mcpServers"]>[string] } : null;
    const prompt = base.systemPrompt;
    const preset = prompt && typeof prompt === "object" && !Array.isArray(prompt) && prompt.type === "preset" ? prompt : null;
    const note = this.init.browser?.note ? `${BROWSER_NOTE}\n${this.init.browser.note}` : BROWSER_NOTE;
    // В системный промпт этого процесса: предел шагов — исполнителю с рамкой (у ручной сессии рамки нет, у ведущего и
    // обхода предел назван в их заметке), правила браузера — только тому, кому браузер подключён,
    // а исполнителю с рамкой без сервера браузера — что его нет
    const skills = this.init.skills?.();
    this.skillDirs = skills?.dirs ?? [];
    const framed = this.kind === "worker" && !!preset;
    const tail = [this.job ? LONG_NOTE : "", framed ? this.budgetLine() : "", skills?.note ?? "", devtools ? note : framed && !agentBrowser ? NO_BROWSER_NOTE : ""].filter(Boolean).join("\n");
    const compact = this.init.compactWindow?.() ?? null;
    // Уровень из журнала или настроек сверяется с программой заново перед каждым подъёмом: выбор запуска остаётся, а
    // процесс, которому он сейчас не подходит, идёт на уровне модели
    const unfit = this.effort && !this.job ? (this.deps.effortProblem?.(this) ?? null) : null;
    if (unfit) this.note(`${unfit}. Работа идёт на уровне модели по умолчанию.`, "amber");
    // Переключатель, который этой модели или месту уже не положен, выключается вслух, а не остаётся пустой меткой
    for (const id of this.on) {
      const why = this.deps.modeProblem?.(this, id);
      if (why) this.modesDropped([id], why);
    }
    // Уровень прошлого хода кончился вместе с прежним процессом
    this.dial.start(unfit ? null : this.effort, this.on);
    this.fileCheckpoints = !!(ownerTurn && this.checkpoints);
    const temp = makeTemp(this.id, this.createdAt);
    const inTemp = (fn: HookCallback): HookCallback => (...args) => commandTemp.run(temp ?? tempRoot, fn, ...args);
    const workflow = this.kind === "worker" && !base.disallowedTools?.includes("Workflow") && !Array.isArray(base.tools);
    const skillOptions = withoutSkills(base, skills?.off ?? []);
    const options: Options = {
      cwd: this.cwd,
      ...(this.model && this.model !== "default" ? { model: this.model } : {}),
      // Слово программы, а не пять имён SDK: у чужого движка уровень свой, у Claude Code список уровней пришёл от него же
      ...(this.effort && !unfit ? { effort: this.effort as Options["effort"] } : {}),
      // Встроенный советник Claude Code в запусках ядра выключен (решение владельца 06.12): старшая модель приходит
      // консультантом, которого объявляет и считает ядро. Проба 2026-12-06: без переменной советник есть и тратит лимит
      // старшей модели, с ней его нет. Сессии владельца в десктопе живут по его настройкам.
      // Окно автосжатия — число токенов (документация Claude Code: CLAUDE_CODE_AUTO_COMPACT_WINDOW, от 100000 до 1000000)
      // Инструменты плана у моделей новее Opus 4.7 выключены, пока их не попросят (документация Agent SDK, Track todos;
      // проба 2026-12-25). Они — тому, кто ведёт работу с правками: у остальных плана в несколько шагов нет.
      env: {
        ...cleanEnv(), ...tempEnv(temp), CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1", ...(compact ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compact) } : {}),
        ...(this.kind === "worker" && (this.rights === "work" || this.rights === null) ? { CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" } : {}),
      },
      // Текст мыслей у Opus 4.7 и новее по умолчанию не приходит (display: omitted). Сводка расхода не меняет: проба
      // 2026-12-25 — 202–221 токен размышлений без неё и 220–221 с ней; платится размышление, а не его пересказ.
      thinking: { type: "adaptive", display: "summarized" },
      permissionMode: this.mode,
      maxTurns: this.maxTurns,
      includePartialMessages: true,
      // Подсказка следующей реплики — отдельный запрос модели после каждого хода (кроме первого) с полным контекстом
      // разговора. Панель показывает её только у разговора ведущего, и там она — настройка владельца (по умолчанию
      // выключена, решение 06.12); исполнителю, ручной сессии и обходу её нет (замер 29.11–06.12: ~96 млн токенов чтения
      // из кэша рабочей модели у исполнителей, ~137 млн у ведущего).
      promptSuggestions: this.kind === "jarvis" && this.init.suggest?.() === true,
      // Проверка режима auto бывает недоступна: такой вызов приходит сюда с пометкой и решается обычным порядком ядра,
      // где отвечает владелец. Без этого программа его не выполняет, и запуск кончается ошибкой
      ...(this.kind === "worker" ? { askWhenAutoModeCannotCheck: true } : {}),
      canUseTool: (name, input, o) => commandTemp.run(temp ?? tempRoot, async (): Promise<PermissionResult> => {
        const guard = this.deps.writeGuard;
        const id = o.toolUseID ?? "";
        const conflict = guard?.check(this, id, name, input);
        if (conflict) guard?.finished(this, id, false);
        if (conflict) return { behavior: "deny", message: conflict };
        let answer = await this.cards.decideTool(name, input, o);
        // Карточку могли одобрить через час: память и место сверяются ещё раз
        const flow = name === "Workflow" && answer.behavior === "allow" ? this.flowRefusal(name, false, id) : null;
        if (flow) answer = { behavior: "deny", message: flow };
        const stale = answer.behavior === "allow" && guard?.check(this, id, name, input, true);
        if (answer.behavior !== "allow" || stale) guard?.finished(this, id, false);
        if (answer.behavior !== "allow" || stale) this.deps.changes?.drop(this, id);
        else this.deps.changes?.before(this, id, name, answer.updatedInput ?? input);
        return stale ? { behavior: "deny", message: stale } : answer;
      }),
      // Своей сессии ещё нет, а запуск продолжает чужую — копия: в файл исходной не пишет никто, кроме её хозяина
      ...(this.sessionId ? { resume: this.sessionId } : this.init.origin ? { resume: this.init.origin.sessionId, forkSession: true, ...(this.init.origin.at ? { resumeSessionAt: this.init.origin.at } : {}) } : {}),
      // Настройки, которые добавляет ядро (исключения, выключенные скиллы и серверы), идут сообщением протокола, а не
      // аргументом запуска: командную строку claude.exe видят снимок процессов и другие программы
      settingsDelivery: "initialize",
      ...base,
      ...(this.fileCheckpoints ? { enableFileCheckpointing: true } : {}),
      ...skillOptions,
      ...(workflow || temp ? { settings: withEnv(skillOptions.settings ?? base.settings, {
        ...(workflow ? workflowEnv(this.cwd) : {}), ...tempEnv(temp),
      }) } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      ...(tail
        ? {
            systemPrompt: preset
              ? { ...preset, append: `${preset.append ?? ""}\n${tail}` }
              : prompt === undefined
                ? // ручная сессия своего промпта не задаёт: правила браузера идут к штатному промпту Claude Code, как у исполнителей Джарвиса
                  { type: "preset" as const, preset: "claude_code" as const, append: tail, snapshot: false }
                : prompt,
          }
        : {}),
      // После init.options, чтобы вид запуска не мог снять перехват. Сбой перехвата блокирует команду, а не пропускает её.
      // Без matcher перехват видит все инструменты исполнителя, включая унаследованные MCP владельца. Запуску с браузером
      // перехват нужен в любом виде: часть инструментов браузера Claude Code одобряет сам, до canUseTool.
      // Stop — у всех: только читает уровень мышления конца хода и ничего не решает.
      hooks: {
        Stop: [{ hooks: [this.stopHook] }],
        // Только признак жизни Workflow: ничего не решает
        ...(this.kind === "worker" ? { SubagentStop: [{ hooks: [this.stopHook] }] } : {}),
        // Таймаут — с запасом на тормоз памяти (BRAKE_MAX_MS, 10 минут): остальное перехват решает сразу
        ...(this.kind === "worker" || agentBrowser ? { PreToolUse: [{ onFailure: "block" as const, timeout: BRAKE_HOOK_S, hooks: [inTemp(this.gateHook)] }] } : {}),
        // Подсказка у лимита ходов — только исполнителю: у Джарвиса обрыв хода ядро показывает заметкой с кнопкой.
        ...(this.kind === "worker" ? { PostToolUse: [{ hooks: [inTemp(this.turnHook), inTemp(this.changesHook)] }] } : {}),
      },
    };
    // Корень дерева процессов запуска — модулю ресурсов: учёт памяти, бронь и снятие хвостов после выхода
    const res = this.deps.res;
    const info = { cwd: this.cwd, role: this.rights, browser: this.chrome, worker: this.kind === "worker" };
    this.meter.process(!!options.resume);
    const proc: FlowProc = (this.proc = { runId: this.id, pid: null, out: false });
    const inboxAtStart = this.inbox;
    this.q = this.deps.query({
      prompt: this.inbox, options,
      run: {
        kind: this.kind, role: this.rights, modes: this.on,
        guardPct: () => this.deps.guardPct?.(this.model) ?? 100,
        shutdown: this.shutdown,
        ...(res ? { loose: () => res.loose(this.id) } : {}),
        job: this.job,
        note: (text) => this.note(text, "amber"),
        usage: (key, total) => {
          if (this.inbox === inboxAtStart) this.meter.codex(key, total);
        },
      },
      proc: {
        spawned: (pid: number) => {
          proc.pid = pid;
          res?.spawned(this.id, pid, info);
        },
        exited: (pid: number) => {
          // Место для Workflow свободно только теперь: до выхода его агенты могли работать
          proc.out = true;
          this.deps.flows?.gone(proc);
          res?.exited(this.id, pid);
        },
      },
    });
    void this.consume(this.q);
    this.dial.check();
    // Модели субагентов программы — для узнавания вызова старшей модели под чужим именем типа (reviewer на старшей)
    if (this.init.consult) void this.loadAgents(this.q);
  }

  /**
   * Список субагентов программы с их моделями: один повтор через AGENTS_RETRY_MS, потом заметка в ленте (приёмка 06.12).
   * Пока списка нет, субагент без названной в вызове модели считается обычным (consultCall).
   */
  private async loadAgents(q: EngineSession) {
    if (!q.agents) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, this.deps.agentsRetryMs ?? AGENTS_RETRY_MS));
      if (q !== this.q) return;
      const list = await q.agents().catch(() => null);
      if (list && q === this.q) {
        this.agentModels = new Map(list.filter((a) => typeof a.model === "string" && a.model).map((a) => [a.name, a.model!]));
        return;
      }
    }
    if (q === this.q)
      this.note("Список субагентов программы не получен: субагент проекта на старшей модели без названной в вызове модели посчитается обычным, мимо счёта консультаций", "amber");
  }

  /**
   * Перехват перед инструментом. Исполнитель: команду из жёсткого списка отправляет на запрос разрешения, даже когда
   * режим одобрил бы её сам. Проба 2026-11-21 на живой сессии в режиме auto: с решением "ask" git push дошёл до
   * canUseTool, а git status прошёл без запроса. Браузер (любой вид запуска): отказ — сразу, новый сайт и отправка
   * файла — на карточку, остальное решает режим запуска.
   */
  private gateHook: HookCallback = async (input, _id, opts) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    this.noteEffort(input);
    const name = String((input as { tool_name?: unknown }).tool_name ?? "");
    const args = (input.tool_input ?? {}) as Record<string, unknown>;
    // Вызов изнутри субагента (agent_id): то, что у исполнителя ждёт клика владельца, субагенту закрыто отказом. Проба 2026-11-24
    // проверила отказ перехвата внутри субагента; дойдёт ли оттуда «спросить» до карточки в режиме auto, живьём не проверено.
    const sub = !!(input as { agent_id?: unknown }).agent_id;
    this.trace(input, args);
    const gate = preGate({ name, input: args }, this.facts(), sub);
    const claimId = String(input.tool_use_id ?? _id ?? "");
    if (gate?.decision === "deny") this.deps.writeGuard?.finished(this, claimId, false);
    const consult = !sub && this.consultCall(name, args);
    if (gate?.decision !== "deny") {
      const conflict = this.deps.writeGuard?.check(this, claimId, name, args);
      if (conflict) this.deps.writeGuard?.finished(this, claimId, false);
      if (conflict) return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: conflict } };
      const flow = this.flowRefusal(name, sub, claimId);
      if (flow) this.deps.writeGuard?.finished(this, claimId, false);
      if (flow) return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: flow } };
      if ((name === "Agent" || name === "Task") && typeof args.name === "string" && args.name.trim()) this.ownAgents.add(args.name.trim());
      this.deps.changes?.before(this, claimId, name, args, sub);
    }
    if (gate) {
      // Отказ консультации — заметка владельцу: работа идёт дальше на рабочей модели
      if (consult && gate.decision === "deny") this.consultDenied(gate.reason);
      return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: gate.decision, permissionDecisionReason: gate.reason } };
    }
    // Тормоз памяти — после политики: её отказ отвечает сразу. При тревоге команда оболочки самых тяжёлых ждёт, пока
    // память вернётся; остановка процессов, git и чтение идут сразу — ими исполнитель освобождает память и сохраняет работу
    const brake = SHELL_TOOLS.has(name) ? await this.brake(String(args.command ?? ""), sub, opts?.signal) : null;
    if (brake) this.deps.writeGuard?.finished(this, claimId, false);
    if (brake) return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: brake } };
    // Консультация старшей модели прошла перехват (политика отказала бы выше потолка и порога): место в счёте занято
    if (consult) this.reserveConsult(String((input as { tool_use_id?: unknown }).tool_use_id ?? randomUUID()), args);
    return {};
  };

  /** Чья это команда — для уборки процессов, и признак жизни Workflow: вызов его агента. */
  private trace(input: { transcript_path?: unknown; agent_id?: unknown; agent_type?: unknown }, args: Record<string, unknown>) {
    if (typeof input.transcript_path === "string") this.transcript = input.transcript_path;
    const agent = typeof input.agent_id === "string" ? input.agent_id : "";
    const flow = !!agent && this.workflows > 0 && isFlowAgent(this.transcript, agent, input.agent_type);
    if (flow) this.flowSeen = Date.now();
    if (typeof args.command === "string") this.deps.res?.command(this.id, args.command, flow ? "flow" : agent && this.workflows && !this.ownAgents.has(agent) ? "unknown" : "main");
  }

  /** Имя запуска для чужой ленты и отказа. */
  private get who(): string {
    return `«${redact(this.title).slice(0, 80)}» (#/r/${this.id})`;
  }

  /** Почему Workflow сейчас нельзя; null — можно, и место занято этим вызовом. На мягкой паузе закрыты и новые субагенты. */
  private flowRefusal(name: string, sub: boolean, call: string): string | null {
    const flow = name === "Workflow";
    if (this.softStop && !sub && (flow || name === "Agent" || name === "Task")) return `Не запущено: исполнитель на мягкой паузе ядра (${this.softStop.why}). Новых агентов не начинай: сохрани работу, погаси свои процессы и закончи ход коротким отчётом.`;
    if (!flow || !this.deps.flows) return null;
    if (sub) return "Workflow не запущен: его начинает только сам исполнитель, а не субагент и не агент другого Workflow. Сделай работу сам или верни её исполнителю.";
    return this.deps.flows.take(this.proc, this.who, call);
  }

  /**
   * Тормоз памяти (core/resources.ts): null — команда идёт, иначе причина отказа. Пока ждёт, запуск числится работающим
   * с припиской «ждёт памяти»; ожидание снимают возврат памяти, сигнал хука (прерывание хода) и остановка запуска.
   */
  private async brake(command: string, sub: boolean, signal?: AbortSignal): Promise<string | null> {
    const res = this.deps.res;
    if (!res || this.kind !== "worker" || !res.isBraked(this.id) || res.brakeFree(command)) return null;
    // Пауза: ждать памяти незачем — исполнителю сказано сохранить работу, погасить процессы и отчитаться
    if (res.isPaused(this.id)) return `Команда не запущена: ${this.pauseWhy ?? "исполнитель на мягкой паузе ядра — на машине мало памяти. Сохрани работу коммитом, погаси свои процессы и закончи ход коротким отчётом."}`;
    const q = this.q;
    const stop = new AbortController();
    let why: string | null = null;
    const off = (w?: string) => {
      if (w) why = w;
      stop.abort();
    };
    const interrupted = () => stop.abort();
    signal?.addEventListener("abort", interrupted, { once: true });
    this.brakeStops.set(off, { sub });
    const was = this.doing;
    this.doing = `ждёт памяти · ${res.brakeWords()}`;
    if (!this.brakeNoted) {
      this.brakeNoted = true;
      this.note(`Ждёт памяти: на машине тревога, ${res.brakeWords()}. Команды оболочки этого исполнителя ждут, пока память вернётся (до ${Math.round(BRAKE_HOOK_MAX_MS / 60_000)} мин); остановка процессов, git и чтение идут сразу.`, "amber");
    }
    this.deps.emit("runs", null);
    try {
      const got = await res.brakeWait(this.id, stop.signal);
      if (got === "go") return null;
      if (why) return `Команда не запущена: ${why}`;
      if (got === "aborted" || q !== this.q) return "Команда не запущена: ход прерван.";
      return `Команда не запущена: на машине владельца мало памяти (${res.brakeWords()}), и за ${Math.round(BRAKE_HOOK_MAX_MS / 60_000)} мин она не вернулась. Тяжёлого (сборка, dev-сервер, браузер, расшифровка) не запускай: сохрани работу коммитом, погаси свои фоновые процессы и закончи ход отчётом — что сделано и с чего продолжить.`;
    } finally {
      signal?.removeEventListener("abort", interrupted);
      this.brakeStops.delete(off);
      if (this.doing?.startsWith("ждёт памяти")) this.doing = was;
      this.deps.emit("runs", null);
    }
  }

  /** Имена инструментов, которые ядро объявило этому запуску на встроенном сервере owner (лист опроса, сообщение о проблеме). */
  private ownerTools(): string[] {
    return coreToolsOf((this.init.options.mcpServers as Record<string, unknown> | undefined)?.owner)?.map((t) => t.name) ?? [];
  }

  /** Факты о запуске для политики инструментов (core/policy.ts): читаются на каждый вызов, переключатели владельца действуют сразу. */
  private facts(): PolicyFacts {
    return {
      kind: this.kind,
      role: this.rights,
      mode: this.mode,
      cwd: this.cwd,
      skills: this.skillDirs,
      toolPolicy: this.init.toolPolicy,
      ...(this.init.access ? { access: this.init.access() } : {}),
      ...(this.init.normal ? { normal: this.init.normal() } : {}),
      planAuto: !!this.init.planAuto,
      runGrants: !!this.init.runGrants,
      // Что дал встроенный сервер ядра owner — по его объявленным инструментам, а не по самому наличию сервера
      ownerServer: this.ownerTools().includes("survey"),
      ownerProblem: this.ownerTools().includes("report_problem"),
      ownerWake: this.ownerTools().includes("wake_me"),
      ownerFiles: this.ownerTools().includes("show_files"),
      ownerJob: !!this.job,
      grants: this.cards.grants,
      ownAgents: [...this.ownAgents],
      browser: (name, input) => this.browserGate(name, input),
      ...(this.init.engine ? { engine: this.init.engine } : {}),
      ...(this.wrapping !== null ? { wrapUp: true } : {}),
      ...(this.init.consult ? { consult: { call: (n: string, i: Record<string, unknown>) => this.consultCall(n, i), refusal: () => this.consultRefusal() } } : {}),
    };
  }

  /**
   * Перехват после инструмента: незадолго до лимита ходов ядро один раз за ход подсказывает исполнителю довести работу
   * до коммита и отчёта. Текст идёт моделью вместе с ответом инструмента (additionalContext), в конец разговора:
   * начало разговора не меняется, и кэш запроса остаётся цел. Счёт — по готовым репликам модели в этом ходе:
   * так же считает сам Claude Code (сверено по транскриптам 18–24.11: на обрыве с лимитом 150 реплик в ходе ровно 150).
   */
  private turnHook: HookCallback = async (input, id) => {
    // У Codex PostToolUse приходит и при ненулевом коде выхода. Для команд ждём tool_result с исходом.
    if (input.hook_event_name === "PostToolUse" && input.tool_name !== "Bash" && input.tool_name !== "PowerShell")
      this.deps.writeGuard?.finished(this, String(input.tool_use_id ?? id ?? ""), true);
    // Вызов изнутри субагента (agent_id): подсказка нужна основному разговору, субагент её не увидел бы там, где решается судьба хода
    if (input.hook_event_name !== "PostToolUse" || (input as { agent_id?: unknown }).agent_id) return {};
    this.noteEffort(input);
    // Консультация состоялась — засчитывается сейчас
    this.consultDone(String((input as { tool_use_id?: unknown }).tool_use_id ?? ""));
    const text = [this.cards.takeUnlinked(), this.takeTurnHint()].filter(Boolean).join("\n\n");
    return text ? { hookSpecificOutput: { hookEventName: "PostToolUse" as const, additionalContext: text } } : {};
  };

  /** Инструмент ответил, в том числе у субагента: журнал правок снимает «после» сразу, пока файл не тронул кто-то ещё. */
  private changesHook: HookCallback = async (input, id) => {
    if (input.hook_event_name === "PostToolUse") this.deps.changes?.after(this, String(input.tool_use_id ?? id ?? ""));
    return {};
  };

  /** Конец хода: перехват только узнаёт уровень мышления, с которым ход шёл, и ничего не решает. */
  private stopHook: HookCallback = async (input) => {
    if (input.hook_event_name === "Stop") {
      this.noteEffort(input);
      // До ответа перехвата программа следующий ход не начнёт: дописанное к этому, что уже у неё, пойдёт на прежнем уровне
      this.levelBack();
      await this.dial.settled();
    }
    // Программа сама перечисляет, что ещё работает: Workflow в списке — он жив
    const live = (input as { background_tasks?: { type?: unknown }[] }).background_tasks;
    if (Array.isArray(live) && live.some((t) => String(t?.type).includes("workflow"))) this.flowSeen = Date.now();
    return {};
  };

  /**
   * Уровень мышления, на котором процесс работает на деле. Claude Code под Agent SDK не шлёт его в init (поле там есть
   * только у хостов Remote Control; замер 2026-12-08 по живому ядру: ни у одного запуска), а во вход перехватов кладёт
   * effort.level — уровень хода после настроек и понижения под модель. Вызов изнутри субагента не в счёт: у субагента свой уровень.
   */
  private noteEffort(input: unknown) {
    const i = input as { agent_id?: unknown; effort?: { level?: unknown } | null };
    // Уровень одного хода — не уровень запуска
    if (i.agent_id || this.dial.deep) return;
    const level = i.effort?.level;
    if (!validEffort(level) || level === this.appliedEffort) return;
    this.appliedEffort = level;
    this.deps.emit("runs", null);
  }

  /** Ход только читает: коммита от него не ждут. */
  private get reads(): boolean {
    return this.rights === "inspect" || this.rights === "plan" || this.mode === "plan";
  }

  /** Подсказка у лимита ходов, если её пора дать: порог пройден и в этом ходе её ещё не было. Владелец видит заметку в ленте. */
  private takeTurnHint(): string | null {
    const max = this.maxTurns;
    const done = this.turnMsgs.size;
    if (this.hinted || this.wrapping || done < turnHintAt(max)) return null;
    this.hinted = true;
    const read = this.reads;
    // Продолжит ли ядро на обрыве — тем же решением, что на самом обрыве; признак зацикливания — по действиям до сих пор
    const goOn = !read && this.deps.cutPlan?.(this, loopSign(this.acts), this.resumes)?.act === "resume";
    this.note(
      goOn
        ? `Сделано ${done} шагов из ${max}: ядро подсказало исполнителю сохранить точку коммитом и работать дальше — на пределе оно продолжит его само`
        : `Сделано ${done} ходов из ${max}: ядро подсказало исполнителю довести работу до отчёта, пока ход не оборвался по лимиту`,
      "plain",
    );
    return turnHintText(done, max, read ? "read" : goOn ? "goOn" : "work", elapsedText(Date.now() - this.createdAt));
  }

  /**
   * Строка о пределе шагов для рамки исполнителя: читается при подъёме процесса, как сам предел. Продолжит ли ядро на
   * пределе — тем же решением, что на обрыве (cutPlan), без счёта продолжений подряд: текст рамки между процессами
   * одного запуска не должен меняться без причины, иначе кэш начала разговора пропадает.
   */
  private budgetLine(): string {
    const read = this.reads;
    const goOn = !read && this.deps.cutPlan?.(this, null, 0)?.act === "resume";
    return budgetText(this.maxTurns, read ? "read" : goOn ? "goOn" : "work");
  }

  /** Вердикт на вызов браузера по состоянию этого запуска. Попытка открыть панель остаётся заметкой в ленте — один раз. */
  private browserGate(name: string, input: Record<string, unknown>): BrowserVerdict {
    // Запуску с браузером — пока включён выключатель; запуску, которому сервер назвали в задаче, — без выключателя, как и
    // раньше; остальным (ручная сессия с сервером из настроек владельца, утренний обход) — отказ
    const b = this.init.browser;
    const v = browserVerdict(name, input, { on: b ? this.chrome && b.on() : this.namedBrowser, pages: this.pages });
    if (v.kind === "deny" && v.core && !this.browserNoted.core) {
      this.browserNoted.core = true;
      this.note("Браузер: агент обратился к панели или ядру Jarvis — вызов отклонён. Эти адреса браузеру агента закрыты всегда.", "coral");
    }
    return v;
  }

  /** Владелец переключил браузер: флаг запуска у живого процесса прежний, поэтому простаивающий процесс закрывается, а занятый — после хода. */
  browserSwitched() {
    if (!this.init.browser || !this.alive || this.chrome === this.init.browser.on()) return;
    if (this.status === "idle" && !this.cards.size && !this.workflows) this.sleep();
    else this.respawn = true;
  }

  async interrupt() {
    this.byHand = true;
    // Хода ещё нет: очередь ждёт список режимов программы, и отложенное сообщение не уйдёт (releaseTurn)
    if (this.releasing) return this.releasing.abort();
    // Процесса между ходами нет или он молчит: прервать надо само ожидание, иначе ядро продолжит работу по таймеру
    if (this.retryTimer) {
      this.clearRetry();
      this.wrapping = null;
      this.turnCut = { kind: "other", why: "ход прерван" };
      this.note("Ход прерван: сам он не продолжится", "amber");
      return this.finishTurn();
    }
    const q = this.q;
    if (this.workflows) this.flowCut = true;
    // Ход уже кончился, работает только Workflow: прерывается он, вместе с процессом, как у прерванного хода
    if (this.bgHold?.flow && q) {
      const live = this.workflows > 0;
      // Общее прерывание сняло бы и фоновый сервер исполнителя (проба 2026-12-26): останавливаются только сценарии
      if (live && q.stopTask) for (const t of this.liveBg()) t.type === FLOW && void q.stopTask(t.id).catch(() => undefined);
      else if (live) void q.interrupt().catch(() => undefined);
      if (live) this.note("Workflow прерван вместе со своими агентами", "amber");
      else {
        // Он успел закончить раньше клика: прерванным его не называем, а хода по его итогу уже не будет
        this.note("Workflow закончился раньше, чем ты нажал «Прервать»; ход по его итогу отменён. Напиши агенту, и он продолжит.", "amber");
        this.carry.push(`${this.bgWhatLast} закончился, но ход по его итогу прервали. Нужен итог — запусти Workflow с resumeFromRunId: ответы его агентов он возьмёт готовыми.`);
      }
      this.turnCut = { kind: "other", why: live ? "Workflow прерван" : "ход по итогу Workflow прерван" };
      return this.finishTurn();
    }
    if (this.bgHold) return this.releaseBg("owner");
    if (!q) return;
    // Хода ещё нет: сообщение ждёт уровня и после прерывания не уйдёт (deepen)
    if (this.raising) return void (this.raising.cut = true);
    if (this.opening?.raw && this.opening.raw === this.inbox.first) return this.unsend();
    // Дописанное к ходу программа начнёт сразу после прерывания: уровень возвращается раньше
    this.levelBack();
    this.cutAsked = this.isActive;
    const no = await this.asked(q.interrupt()).then((a) => ("no" in a ? a.no : null));
    // Пока ждали ответа, ход мог кончиться сам: прерывать уже нечего
    if (no === null || q !== this.q || !this.isActive) return;
    this.flowCut = this.cutAsked = false;
    this.byHand = false;
    this.note(`Прервать не удалось: ${no}. Ход идёт дальше; «Остановить» снимет процесс целиком.`, "amber");
    throw fail(`${no}. Ход идёт дальше. «Остановить» снимет процесс целиком`, 502);
  }

  /**
   * «Прервать», пока сообщение, начинающее ход, ждёт ответа программы о режимах (Inbox): у программы его ещё нет, и попросить
   * её прервать — значит отпустить его следом. Набранное владельцем возвращается в поле, остальное уйдёт со следующим сообщением.
   */
  private unsend() {
    const taken = new Set(this.inbox.take());
    const mine = [this.opening!, ...this.unread].filter((u) => u.raw && taken.has(u.raw));
    if (this.kind === "jarvis") this.deps.onDelivery?.(this, { type: "delivery", attempts: mine.map((u) => u.uuid), state: "rejected" });
    const back = this.returnUnread(mine);
    this.turnCut = { kind: "other", why: "ход прерван" };
    this.note(`Ход прерван до отправки: агент сообщения не получил.${back ? " Текст и выбор вернулись в поле ввода." : ""}`, "amber");
    this.finishTurn();
  }

  /**
   * О чём можно просить программу этого запуска: у живого процесса — методы, которые у него есть, у спящего — что программа
   * умеет вообще. Панель смотрит на этот список, а не на имя программы.
   */
  private can(): LiveMethod[] {
    const able = this.deps.can?.(this.model) ?? [];
    const q = this.alive ? this.q : null;
    const can = able.filter(m => available(m, q) && (m !== "branch" || this.kind === "worker"));
    if (q?.canCompact?.() && can.includes("supportedCommands")) can.push("compact");
    return can;
  }

  private get checkpoints() {
    return !!this.deps.changes && this.kind === "worker" && !this.reads && this.deps.can?.(this.model).includes("rewindFiles");
  }

  readonly action = new SessionAction();

  async compact(hint: string): Promise<Asked<boolean>> {
    if (this.job) return { no: "Persistent сам управляет ходами. Ручное сжатие недоступно.", off: true };
    if (!this.isAlive) return { no: "Программа спит. Сначала напиши ей", off: true };
    if (!this.can().includes("compact")) return { no: "Программа не объявила сжатие", off: true };
    if (hint && !this.can().includes("compactHint")) return { no: "Программа не принимает указание для сжатия" };
    if (!this.sessionId || !this.items.some(i => i.k === "result")) return { no: "Сначала дождись ответа" };
    if (this.status !== "idle" || this.inTurn || this.waitsSomething || this.hasBackground || this.unread.length || this.shutdown.holding || this.dial.busy || this.action.busy)
      return { no: "Дождись завершения работы и разбери ожидающие сообщения" };
    const why = this.admissionCheck?.();
    if (why) return { no: why };
    return this.asked(this.action.once(async () => {
      this.clearIdle();
      this.inTurn = true;
      const done = this.action.start();
      this.setStatus("working");
      this.note("Сжимаю разговор", "plain");
      const message: SDKUserMessage = { type: "user", uuid: randomUUID(), parent_tool_use_id: null,
        message: { role: "user", content: hint ? `/compact ${hint}` : "/compact" }, ...this.stamp("owner", true) };
      compactRequests.add(message);
      this.inbox.push(guardedMessage(message, this.admissionCheck));
      if (!(await done)) throw new Error("Программа не подтвердила сжатие. Проверь ленту");
      return true;
    }), 120_000);
  }

  /**
   * Просьба к живой программе со сроком ответа (asked): run.live((q) => q.mcpServerStatus?.()). Процесса нет или метода у
   * программы нет — не ошибка, а «недоступно» (off); ради справки процесс не поднимается.
   */
  async live<T>(ask: (q: EngineSession) => Promise<T> | undefined): Promise<Asked<T>> {
    const q = this.alive ? this.q : null;
    if (!q) return { no: "недоступно: программа сейчас не запущена", off: true };
    let p: Promise<T> | undefined;
    try {
      p = ask(q);
    } catch (e) {
      p = Promise.reject(e);
    }
    return p ? this.asked(p) : { no: "недоступно: программа этого запуска так не умеет", off: true };
  }

  /** Просьба живой программе: ok — её ответ, no — почему не выполнена (отказ или молчание дольше ASK_MS), словами. */
  private async asked<T>(p: Promise<T>, ms = ASK_MS): Promise<Asked<T>> {
    ms = this.deps.askMs ?? ms;
    let t: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        p.then((ok) => ({ ok })),
        new Promise<{ no: string; late: true }>((r) => {
          t = setTimeout(() => r({ no: `программа не ответила за ${Math.max(1, Math.round(ms / 1000))} с`, late: true }), ms);
        }),
      ]);
    } catch (e) {
      return { no: `программа отказала: ${redact((e as Error).message).replace(/\s+/g, " ").trim().slice(0, 200)}` };
    } finally {
      clearTimeout(t);
    }
  }

  /** Процесс жив (между ходами очередь открыта и claude.exe ждёт). */
  get isAlive() {
    return this.alive;
  }

  private clearIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** Отменить повтор после перегрузки: запуску уже написали (сообщение само продолжит задачу) или его остановили. */
  private clearRetry() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.heldTurn = null;
  }

  /**
   * Сбой на стороне сервера модели (перегрузка 529, ошибка 5xx) или обрыв связи с ним: ядро один раз повторяет ход само. Процесс снимается, как у любого оборванного хода,
   * а запуск на время паузы остаётся «работает»: отчёта от него до повтора нет, и как работающий он держит свою папку
   * от исполнителей других ведущих. Разрешения «до конца запуска» к этому моменту сняты:
   * повтор начинает с карточки. Сообщение запуску или остановка паузу отменяют.
   */
  private retryLater(why: string, left: string[]) {
    const ms = this.deps.retryPauseMs ?? (this.kind === "jarvis" ? 20e3 : 60e3);
    this.retire();
    this.note(`${why[0]!.toUpperCase()}${why.slice(1)}: ход не состоялся. Через ${Math.round(ms / 1000)} с ядро повторит его само, один раз.`, "amber");
    this.pauseThen("retry", ms, `пауза перед повтором: ${why}`, why, () => {
      this.meter.retry();
      this.sendSystem(retryPrompt(why, left));
      this.retried = true;
    });
  }

  /**
   * Предел шагов оборвал исполнителя посреди дела: ядро продолжает его само, без хода ведущего (решение владельца
   * 2026-11-24; до RESUME_MAX раз подряд и без признака зацикливания — 2026-12-05). Устроено как повтор после перегрузки:
   * процесс снят, запуск на время паузы «работает», отчёта нет, разрешения «до конца запуска» уже сняты.
   * Пауза нужна, чтобы прежний процесс успел завершиться: два процесса на одной сессии не живут. Когда она кончается,
   * решение сверяется заново (лимит мог дойти до порога, владелец — открыть лист); сообщение и остановка её отменяют.
   */
  private resumeLater() {
    const ms = this.deps.resumePauseMs ?? 10e3;
    const max = this.maxTurns;
    this.retire();
    this.resumes++;
    const n = this.resumes;
    this.note(`Предел шагов (${max}). Через ${Math.round(ms / 1000)} с ядро продолжит исполнителя само, без хода ведущего (${n}-й раз подряд из ${RESUME_MAX}).`, "amber");
    this.pauseThen("resume", ms, "пауза перед автопродолжением: предел шагов", "исчерпан лимит ходов", () => {
      const again = this.deps.cutPlan?.(this, null, n - 1) ?? { act: "report" as const, why: "" };
      // строка ведущему и подпись карточки — когда продолжение действительно началось: за паузу лимит мог дойти до порога
      if (again.act === "resume") {
        this.deps.cutResumed?.(this, n);
        this.meter.retry();
        this.sendSystem(resumePrompt(max, elapsedText(Date.now() - this.createdAt)));
      } else if (again.act === "wrap") this.wrapNow(again.why);
      else this.cutNow(again.why);
    });
  }

  /**
   * Ядро больше не продолжает исполнителя (зацикливание, потолок подряд, разведка или план, выключенная автоцепочка):
   * через ту же паузу оно просит у него короткий отчёт без инструментов, и только потом отчёт уходит ведущему со статусом
   * «оборван» и причиной. Так у ведущего есть «что сделано, что осталось» у любого движка (#/r/0fd8d09d, Gemini, 05.12).
   */
  private wrapLater(why: string) {
    const ms = this.deps.resumePauseMs ?? 10e3;
    this.retire();
    this.note(`Предел шагов (${this.maxTurns}): ${why}. Ядро попросит исполнителя коротко отчитаться без инструментов, и отчёт уйдёт ведущему.`, "amber");
    this.pauseThen("wrap", ms, "пауза перед отчётом: остановлен на пределе шагов", `исчерпан лимит ходов; ${why}`, () => this.wrapNow(why));
  }

  private wrapNow(why: string) {
    this.wrapping = why;
    this.sendSystem(wrapPrompt(why));
  }

  /** Пауза кончилась, а продолжать уже нельзя (лимит, ожидание владельца): отчёт «оборван» сразу, без вызова модели. */
  private cutNow(why: string) {
    this.turnCut = { kind: "turns", why: why ? `исчерпан лимит ходов; ${why}` : "исчерпан лимит ходов" };
    this.note(`Остановлено: исчерпан лимит ходов${why ? ` — ${why}` : ""}`, "amber");
    this.finishTurn();
  }

  /**
   * Пауза, после которой ядро само начинает новый ход через resume. На это время запуск числится работающим. cause — чем
   * кончился прошлый ход: не вышло начать новый — ведущий узнаёт обе причины, а не только последнюю.
   */
  private pauseThen(kind: "retry" | "resume" | "wrap", ms: number, doing: string, cause: string, then: () => void) {
    this.pauseKind = kind;
    this.doing = doing;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      const problem = this.deps.restartProblem?.(this);
      if (problem) {
        const why = problem.why.replace(/\.$/, "");
        const missed = { retry: "повтор не начат", resume: "продолжение не начато", wrap: "отчёт не запрошен" }[kind];
        this.turnCut = { kind: problem.kind ?? (kind === "retry" ? "api" : "turns"), why: `${cause}; ${missed}: ${why}` };
        this.note(`Автоматический ход отложен: ${why}. Продолжить можно вручную.`, "amber");
        this.finishTurn();
        return;
      }
      // Нехватка ресурса проходит сама: ход встаёт в общую очередь, как любой старт, а не считается оборванным
      const wait = this.deps.restartWaits?.(this);
      if (wait) {
        this.note(`Автоматический ход ждёт: ${wait}. Ядро начнёт его само.`, "plain");
        this.heldTurn = then;
        this.doing = null;
        this.queuedAt = Date.now();
        this.setStatus("queued");
        return;
      }
      then();
    }, ms);
    this.retryTimer.unref();
    this.setStatus("working");
    this.deps.emit("runs", null);
  }

  /**
   * Простаивающий процесс закрывается, статус остаётся «ход завершён»: следующее сообщение
   * поднимет сессию через resume с той же историей. Иначе каждая открытая сессия держит claude.exe.
   */
  private scheduleSleep() {
    this.clearIdle();
    const ms = this.kind === "jarvis" ? 20 * 60e3 : 10 * 60e3;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // Ход с открытым листом опроса кончается сразу, а Workflow идёт дальше: сон снял бы его вместе с процессом
      if (this.workflows) this.scheduleSleep();
      else if (this.alive && this.status === "idle" && !this.cards.size) this.sleep();
    }, ms);
    this.idleTimer.unref();
  }

  /**
   * Закрыть простаивающий процесс. О чём программа так и не сказала «прочитано», этот процесс уже не подтвердит: реплики
   * уйдут со следующим сообщением (keepUnread), отчёты становятся спорными.
   */
  private sleep() {
    if (this.kind === "jarvis") this.deps.onDelivery?.(this, { type: "delivery", attempts: [], state: "uncertain" });
    this.retire();
  }

  /**
   * Фоновые команды, ради которых ход ждут: не служебные (ambient), не субагенты (у них свой путь — agentLeft) и не
   * запущенные изнутри субагента: уведомление о такой команде уходит субагенту, а не основному разговору.
   */
  get hasBackground() { return this.liveBg().length > 0; }

  private liveBg(): BgTask[] {
    return this.bgTasks.filter((t) => !t.ambient && !t.parent && t.type !== "local_agent");
  }

  /** Сколько Workflow живёт в процессе. Ход, запустивший Workflow, кончается раньше его работы (проба 2026-12-26). */
  get workflows(): number {
    return this.liveBg().filter((t) => t.type === FLOW).length;
  }

  /**
   * Остановить все Workflow процесса, не прерывая самого агента: мягкая пауза и тревога памяти. Остановку подтверждает
   * набор живых задач программы; не подтвердила за FLOW_STOP_MS — снимается процесс. tell — сказать об этом модели.
   */
  stopWorkflows(why: string, tell = false) {
    const list = this.liveBg().filter((t) => t.type === FLOW && !this.flowStops.has(t.id));
    if (!this.q || !list.length) return;
    this.note(`Ядро останавливает ${this.bgWhat(list)}: ${why}`, "amber");
    void this.haltFlows(this.q, list.map((t) => t.id));
    if (tell) this.send("system", `Ядро Jarvis остановило твой Workflow: ${why}. Не запускай его снова, пока ядро отказывает. Сохрани сделанное и продолжи обычным ходом, без тяжёлых команд, или закончи отчётом: что сделано и с чего продолжить.`, [], [], `Ядро остановило Workflow: ${why}`);
  }

  private async haltFlows(q: EngineSession, ids: string[]) {
    const gone = () => q !== this.q || !this.alive || !this.bgTasks.some((t) => ids.includes(t.id));
    for (const id of ids) {
      this.flowStops.add(id);
      void q.stopTask?.(id).catch(() => undefined);
    }
    const ms = this.deps.flowStopMs ?? FLOW_STOP_MS;
    for (const end = Date.now() + ms; !gone() && Date.now() < end; ) await new Promise((r) => setTimeout(r, Math.min(ms, 100)));
    for (const id of ids) this.flowStops.delete(id);
    if (gone()) return;
    this.note(`Workflow не подтвердил остановку за ${Math.max(1, Math.round(ms / 1000))} с: ядро сняло процесс вместе с его агентами`, "coral");
    this.turnCut = { kind: "other", why: "Workflow не остановился, процесс снят" };
    this.finishTurn();
  }

  /**
   * Чего ждёт запуск после итога хода. Workflow — всегда: в нём и идёт работа, кто бы её ни запустил. Фоновую команду — только
   * исполнитель Джарвиса с правками: ручную сессию владелец ведёт сам («подними dev-сервер и покажи» — штатный конец хода).
   */
  private awaited(): BgTask[] {
    return this.liveBg().filter((t) => t.type === FLOW || this.delegatedWork);
  }

  private get delegatedWork(): boolean {
    return this.role === "work" && !!this.parentRunId;
  }

  private bgWhat(list: BgTask[]): string {
    const words = redact(list[0]?.description ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "без описания";
    const first = list[0]?.type === FLOW ? `Workflow «${words}»` : words;
    return list.length > 1 ? `${first} и ещё ${list.length - 1}` : first;
  }

  /** Ждать ли после итога хода то, что ещё работает (awaited). Ход дошёл до итога, ничего не ждёт клика и ответов на лист. */
  private shouldHoldBg(): boolean {
    if (this.kind !== "worker" || !this.alive || this.turnCut) return false;
    // Живой Workflow держит запуск и при открытой карточке (её могли поднять его агенты) или листе опроса
    if (this.workflows) return true;
    return !this.cards.size && !this.openSurvey() && (this.awaited().length > 0 || (this.bgNoticed.size > 0 && (this.delegatedWork || this.midFlow)));
  }

  /** Непройденные уведомления — только от Workflow, закончившихся посреди реплики. */
  private get midFlow(): boolean {
    return this.bgNoticed.size > 0 && [...this.bgNoticed.values()].every(Boolean);
  }

  /**
   * Уведомление о конце фоновой команды: между ходами Claude Code начнёт по нему свой ход — запоминаем до его итога. Посреди
   * хода запоминается только Workflow: набор задач мог опустеть раньше уведомления, поэтому он узнаётся и по ленте.
   */
  private onBgNotice(m: Record<string, unknown>) {
    const id = String(m.task_id ?? "");
    const t = this.liveBg().find((x) => x.id === id);
    if (!this.inTurn && t) this.bgNoticed.set(String(m.run_id ?? t.run), false);
    else if (this.inTurn && (t?.type === FLOW || this.taskItem(id)?.task?.kind === "workflow")) this.bgNoticed.set(String(m.run_id ?? t?.run ?? id), true);
  }

  /**
   * Ход кончился при живой фоновой команде: Claude Code сам начнёт ход по её уведомлению (проба 2026-11-26). До него
   * запуск работает — не засыпает (сон снял бы процесс вместе с командой), Джарвису отчёта нет; текст хода
   * уйдёт началом следующего отчёта.
   */
  private holdBg(kept = false) {
    const live = this.awaited();
    const what = live.length ? this.bgWhat(live) : this.bgWhatLast;
    const ms = this.deps.bgWaitMs ?? BG_WAIT_MS;
    // Ручная сессия отчёта не даёт: держать для него текст незачем
    if (this.parentRunId && !kept) this.holdReply();
    this.bgHold = { what, limit: this.bgLimit(ms), grace: null, flow: this.workflows > 0 || this.midFlow };
    if (this.workflows) {
      this.doing = `ждёт ${what}`;
      this.note(`Ход кончился, а ${what} ещё работает: запуск ждёт его и числится работающим. Итог придёт следующим ходом; «Прервать» остановит и Workflow.`, "plain");
      // Лист опроса открыт: ведущий узнаёт, что ждут ответов, сейчас, а не после Workflow
      if (this.openSurvey()) this.deps.onTurnEnd?.(this);
    } else if (live.length) {
      this.doing = `ждёт фоновую команду · ${what}`;
      this.note(`Ход кончился, а фоновая команда ещё идёт (${what}): запуск ждёт её конца и числится работающим. Отчёт уйдёт Джарвису после хода, который программа начнёт по её уведомлению, — не позже чем через ${mins(ms)} мин.`, "plain");
    } else {
      // Команд нет, но уведомление, по которому хода ещё не было, есть: ход придёт следом
      this.startGrace(this.bgHold);
      if (!this.midFlow) this.note("Ход кончился, а по уведомлению о ещё одной фоновой команде программа начнёт следующий ход: отчёт уйдёт Джарвису после него.", "plain");
    }
    this.deps.emit("runs", null);
  }

  /**
   * Потолок ожидания. Workflow жив, пока за этот срок есть хоть один признак: слова программы о нём, список фоновых задач в
   * перехвате конца хода или субагента, вызов инструмента его агентом, запись в транскрипт агента (flowSeen, flowWrote). Срок
   * считается от последнего. Ни одного — сверка (askFlows). Всё закончилось — ждать хода ограничивает запас (startGrace).
   */
  private bgLimit(ms: number, left = ms): NodeJS.Timeout {
    const t = setTimeout(() => {
      const h = this.bgHold;
      if (h && (this.workflows || h.grace)) {
        if (this.workflows) this.flowSeen = Math.max(this.flowSeen, flowWrote(this.transcript));
        const quiet = this.workflows ? Date.now() - this.flowSeen : 0;
        h.limit = this.bgLimit(ms, quiet < ms ? Math.max(10, ms - quiet) : ms);
        if (quiet >= ms) void this.askFlows(ms);
      } else this.releaseBg("limit");
    }, left);
    t.unref();
    return t;
  }

  /**
   * Workflow молчал весь срок: завис или событие о его конце потерялось. Прочитать его состояние программа не даёт
   * (get_task_output отвечает только о командах оболочки), поэтому вопрос один — «останови». Конец доказывает только явное
   * «такой задачи нет». Любой другой ответ ничего не доказывает: 2.1.358 говорит «готово» и о несуществующей (проба
   * 2026-12-26), а ошибка бывает и у живой. Тогда место держится, и дальше общий путь — подтверждение или снятие процесса.
   */
  private async askFlows(ms: number) {
    const q = this.q;
    const lost = this.liveBg().filter((t) => t.type === FLOW && !this.flowStops.has(t.id));
    if (!q?.stopTask || !lost.length) return;
    const what = this.bgWhat(lost);
    this.note(`${what} молчит дольше ${mins(ms)} мин: ядро сверяется с программой`, "amber");
    const said = await Promise.all(lost.map((t) => this.asked(q.stopTask!(t.id))));
    if (q !== this.q || !this.alive) return;
    const unknown = lost.filter((_, i) => "no" in said[i]! && /\b(no task found|task not found)\b/i.test(said[i]!.no));
    if (unknown.length) {
      this.note(`Программа такого Workflow уже не знает: он закончился, а событие о конце потерялось. Запуск его больше не ждёт.`, "amber");
      for (const t of unknown) this.onTask({ subtype: "task_notification", task_id: t.id, status: "stopped" });
      this.setBg(this.bgTasks.filter((t) => !unknown.includes(t)));
    }
    if (unknown.length < lost.length) await this.haltFlows(q, lost.filter((t) => !unknown.includes(t)).map((t) => t.id));
  }

  /** Подпись последней ждавшей команды: нужна, когда в итоге хода живых команд уже нет, а уведомление ещё ждёт хода. */
  private bgWhatLast = "без описания";

  private startGrace(h: NonNullable<Run["bgHold"]>) {
    if (h.grace) return;
    h.grace = setTimeout(() => this.releaseBg("quiet"), this.midFlow ? (this.deps.flowGraceMs ?? FLOW_GRACE_MS) : (this.deps.bgGraceMs ?? BG_GRACE_MS));
    h.grace.unref();
    this.doing = `${h.flow ? "Workflow закончился" : "фоновая команда закончилась"} · ждёт хода программы`;
  }

  /** Набор живых фоновых задач (`background_tasks_changed`): заменяется целиком, пары начала и конца не сводятся. */
  private onBgTasks(list: unknown) {
    this.setBg((Array.isArray(list) ? list : [])
      .filter((t): t is Record<string, unknown> => !!t && typeof t === "object")
      .map((t) => ({ id: String(t.task_id ?? ""), run: String(t.run_id ?? t.task_id ?? ""), type: String(t.task_type ?? ""), description: String(t.description ?? ""), ambient: t.ambient === true, parent: typeof t.parent_task_id === "string" && t.parent_task_id !== "" })));
  }

  private setBg(list: BgTask[]) {
    this.bgTasks = list;
    if (this.workflows) this.flowSeen = Date.now();
    const slot = this.deps.flows?.holder;
    if (slot && slot.proc === this.proc && slot.task && !list.some((t) => t.id === slot.task)) this.deps.flows!.ended(this.proc, slot.task);
    const live = this.awaited();
    if (live.length) this.bgWhatLast = this.bgWhat(live);
    const h = this.bgHold;
    if (!h) return;
    if (live.length) {
      // Пока жива хоть одна команда, ждём до потолка
      if (h.grace) clearTimeout(h.grace);
      h.grace = null;
      h.what = this.bgWhat(live);
      h.flow ||= this.workflows > 0;
      this.doing = this.workflows ? `ждёт ${h.what}` : `ждёт фоновую команду · ${h.what}`;
    } else this.startGrace(h); // пустой набор приходит раньше реплики нового хода (на пробе — за 3 с): отпускать сразу значило бы два отчёта
    this.deps.emit("runs", null);
  }

  /** Ожидание кончилось без нового хода: потолок, команд не осталось, а Claude Code молчит, или ожидание прервал владелец. Отчёт — с пометкой. */
  private releaseBg(kind: "limit" | "quiet" | "owner") {
    const h = this.bgHold;
    if (!h) return;
    this.clearBgHold();
    // Workflow закончился посреди реплики, и следующего хода нет: его итог достался тому же ходу, пометка не нужна
    const taken = this.midFlow;
    // Хода по уведомлениям не будет: следующий итог не должен ждать их снова
    this.bgNoticed.clear();
    if (kind === "quiet" && taken) return this.finishTurn();
    const min = mins(kind === "limit" ? (this.deps.bgWaitMs ?? BG_WAIT_MS) : (this.deps.bgGraceMs ?? BG_GRACE_MS));
    this.bgLeft = { kind, what: h.what, min };
    if (kind === "limit") this.note(`Фоновая команда (${h.what}) идёт дольше ${min} мин, а нового хода нет: ядро отдаёт отчёт как есть. Через 10 минут простоя процесс исполнителя закроется, и команда кончится вместе с ним.`, "amber");
    else if (kind === "owner") this.note(`Ожидание фоновой команды (${h.what}) прервано: ядро отдаёт отчёт как есть.`, "amber");
    else this.note(`${h.flow ? h.what : `Фоновая команда (${h.what})`} ${h.flow ? "закончился" : "закончилась"}, а программа нового хода по ней не начала: ядро отдаёт отчёт как есть.`, "plain");
    this.finishTurn();
  }

  /** Новый ход начался (сообщение, реплика модели), запуск остановлен или снят: ожидание фоновой команды больше не нужно. */
  private clearBgHold() {
    const h = this.bgHold;
    if (!h) return;
    clearTimeout(h.limit);
    if (h.grace) clearTimeout(h.grace);
    this.bgHold = null;
    this.doing = null;
  }

  /**
   * Ход кончился раньше, чем модель увидела дописанное к нему (сообщение пришло во время последней реплики): программа
   * сама начинает по нему следующий ход. До его начала запуск работает — «Прервать» на месте, отчёта ведущему нет; текст
   * кончившегося хода уйдёт началом отчёта. Пересменку и обход (afterTurn) не держит: им нужен итог именно этого хода.
   */
  private holdNext() {
    if (this.kind === "worker") this.holdReply();
    this.waitNext(this.deps.nextWaitMs ?? NEXT_WAIT_MS);
    this.doing = "берёт сообщение, дописанное к ходу";
    this.deps.emit("runs", null);
  }

  private waitNext(ms: number) {
    clearTimeout(this.nextHold ?? undefined);
    this.nextHold = setTimeout(() => {
      this.clearNextHold();
      if (this.unread.length) this.note("Сообщение, дописанное к концу хода, программа отдельным ходом не взяла: ядро отдаёт итог как есть. Если агент его не учёл, напиши ещё раз.", "amber");
      // За это время мог стартовать или остаться фон: запуск ждёт его, как после обычного итога
      if (this.shouldHoldBg()) return this.holdBg(true);
      this.finishTurn();
    }, ms);
    this.nextHold.unref();
  }

  private clearNextHold() {
    if (!this.nextHold) return;
    clearTimeout(this.nextHold);
    this.nextHold = null;
    this.doing = null;
    this.deps.emit("runs", null);
  }

  /** Конец хода для ядра: статус, сон по простою, отчёт. Ход, ждавший фоновую команду, доходит сюда позже итога. */
  private finishTurn() {
    const deliver = this.shutdown.holding && this.held !== null && !this.stopping && this.turnCut?.kind === "other";
    this.shutdown.holding = false;
    // Оборванный ход остаётся оборванным, пока запуску не напишут: живой процесс продолжил бы работу сам по первому же
    // уведомлению о фоновой задаче, с новым счётчиком ходов (22.11 — через 86 секунд после отчёта «оборван»).
    if (this.turnCut || this.respawn || this.job) this.retire();
    if (deliver) {
      this.turnCut = null;
      return this.deliver();
    }
    // Ход, который процесс начал сам, мог идти у запуска, ждущего старта: его задача модели ещё не ушла, и он ждёт дальше.
    // Ждёт старта только исполнитель (pumpQueue): неушедшее сообщение ведущему уйдёт со следующей репликой
    this.setStatus(this.cards.size ? "waiting" : this.kind === "worker" && this.held !== null ? "queued" : "idle");
    if (this.alive && this.status === "idle") this.scheduleSleep();
    if (this.afterTurn) {
      const fn = this.afterTurn;
      this.afterTurn = null;
      fn();
    }
    if (this.job && this.shutdown.pending) {
      void this.job.settled(this.shutdown.pending, () => this.deps.onTurnEnd?.(this)).catch(e => this.note(String(e), "coral"));
      return;
    }
    this.deps.onTurnEnd?.(this);
  }

  /** Признаки хода кончаются вместе с ним — с итогом или, если итога не было, с подъёмом следующего процесса. */
  private resetTurn() {
    this.consultUnreserve();
    this.apiError = this.apiKind = null;
    this.quotaFail = null;
    this.authFail = null;
    this.retried = false;
    this.acts = [];
    this.actAt.clear();
    this.doing = null;
    this.wake = null;
    this.seenHints.clear();
    this.turnMsgs.clear();
    this.turnOut = 0;
    this.hinted = false;
    this.bgLeft = null;
    this.inTurn = false;
    this.brakeNoted = false;
    this.refused = null;
    this.netFail = this.cutAsked = false;
    this.limitNoted = false;
    this.textCut();
    // Ход оборвался посреди мысли: что успело прийти, остаётся законченной записью
    this.thoughtDone();
    this.planCalls.clear();
    this.unanswered.clear();
    this.waitWords = this.toolWords = null;
    this.streamed.clear();
    this.consumed.clear();
  }

  /** Отпустить команды, которые держит тормоз памяти: процесса, ради которого они ждали, больше нет. */
  private releaseBrakes() {
    for (const off of [...this.brakeStops.keys()]) off();
    this.brakeNoted = false;
  }

  /**
   * Мягкая пауза ядра по памяти (core/control.ts, softStop): команды, которые сейчас ждут памяти, получают отказ с текстом паузы, а
   * следующие тяжёлые — сразу. true — ждала команда самого исполнителя: текст паузы до него уже дошёл (отказ команде его агента
   * основной разговор не видит).
   */
  refuseBrakes(text: string): boolean {
    this.pauseWhy = text;
    const waiting = [...this.brakeStops];
    for (const [off] of waiting) off(text);
    return waiting.some(([, w]) => !w.sub);
  }

  /**
   * Завершить процесс между ходами. Закрыть ему ввод мало: Claude Code сам начинает новый ход, когда кончается его
   * фоновая задача, и после конца ввода этот ход доигрывает. Поэтому процесс снимается (close: конец ввода, через
   * несколько секунд — принудительно), а его хвост от запуска отвязывается: состояние запуска он больше не трогает.
   * Фоновые задачи процесса кончаются вместе с ним. Следующее сообщение поднимет сессию через resume.
   */
  private retire() {
    // Вместе с Workflow уходит то, что запустили его агенты; сервер, который поднял сам исполнитель, остаётся
    if (this.workflows || this.flowCut) this.deps.res?.cutFlow(this.id, (main, unknown) => this.flowLeft(main, unknown));
    this.flowCut = false;
    this.deps.flows?.leave(this.proc);
    this.releaseBrakes();
    this.clearIdle();
    this.clearBgHold();
    this.clearNextHold();
    this.standIn = null;
    this.bgTasks = [];
    this.bgNoticed.clear();
    this.inTurn = false;
    this.takeUnheard();
    const q = this.q;
    this.q = null;
    this.action.finish();
    this.alive = false;
    this.wake = null;
    this.doing = null;
    this.cards.expirePending("Процесс завершён");
    this.tasksCut();
    this.keepUnread();
    this.keepOpening("процесс закрылся раньше");
    this.inbox.close();
    try {
      q?.close();
    } catch {
      // процесс уже завершился сам
    }
  }

  /** Процессы, которые пережили снятие Workflow. */
  private flowLeft(main: string[], unknown: string[]) {
    if (main.length) this.note(`Workflow снят, а запущенное самим исполнителем работает дальше: ${redact(main.join(", "))}. Не нужно — останови сам.`, "plain");
    if (unknown.length) this.note(`Workflow снят, но кто запустил эти процессы — его агенты или сам исполнитель, — ядро не знает и не трогает их: ${redact(unknown.join(", "))}. Не нужны — останови сам.`, "amber");
  }

  /**
   * Ход, который начало не ядро: после итога пришла реплика модели. Так Claude Code отвечает на уведомление о фоновой
   * задаче (dev-сервер остановлен по времени, сборка закончилась). Процесс занят — значит, запуск работает: он виден
   * в списке, сон по простою отменён, сообщение ему допишется к идущему ходу, а итог уйдёт обычным отчётом.
   */
  private selfTurn(why?: string) {
    this.clearIdle();
    this.suggestion = null;
    this.note(
      why ?? ((this.lateRead || this.unread.length) && !this.wake ? "Агент отвечает на сообщение, дописанное к прошлому ходу" : `Программа начала новый ход сама: ${this.wake ?? "без сообщения от ядра, обычно это уведомление о фоновой задаче"}`),
      "plain",
    );
    this.wake = null;
    this.lateRead = false;
    this.setStatus("working");
    this.deps.onSelfTurn?.(this);
  }

  /** Остановить по чьей-то воле — владельца, его ведущего или вместе с ядром. */
  halt() {
    this.byHand = true;
    this.stop();
  }

  stop() {
    if (this.kind === "jarvis") this.deps.onDelivery?.(this, { type: "delivery", attempts: [], state: "uncertain" });
    this.releasing?.abort();
    this.releasing = null;
    this.clearIdle();
    this.clearRetry();
    this.clearBgHold();
    this.clearNextHold();
    this.standIn = null;
    this.heldReplies = [];
    this.bgNoticed.clear();
    this.stopping = true;
    this.deps.flows?.leave(this.proc);
    this.releaseBrakes();
    this.cards.dropGrants("сессия остановлена");
    this.cards.expirePending("Сессия остановлена");
    this.thoughtDone();
    this.textCut();
    this.tasksCut();
    this.keepUnread();
    this.keepOpening("запуск остановили раньше");
    this.inbox.close();
    const q = this.q;
    void q?.interrupt().catch(() => undefined);
    this.shutdown.holding = false;
    // Конец ввода процесс сам не всегда закрывает (фоновая команда держит его живым): после прерывания процесс снимается
    // (close: конец ввода, затем принудительно), и модуль ресурсов снимает его дерево по выходу корня
    if (q) {
      const close = () => {
        clearTimeout(t);
        if (this.closeStopped === close) this.closeStopped = null;
        try {
          q.close();
        } catch {
          // процесс уже вышел сам
        }
      };
      const t = setTimeout(close, STOP_CLOSE_MS);
      t.unref?.();
      this.closeStopped = close;
    }
    this.alive = false;
    this.setStatus("stopped");
    this.action.finish();
    this.doing = null;
  }

  /**
   * Владелец меняет режим: у живой программы он действует, когда она его подтвердила, и показывается тот, который она
   * назвала. Отказ — словами, режим остаётся прежним.
   */
  async setMode(mode: Mode) {
    const q = this.alive ? this.q : null;
    if (q) {
      const a = await this.asked(q.setPermissionMode(mode));
      const now = "ok" in a ? (a.ok ?? mode) : null;
      const no = "no" in a ? a.no : now === mode ? null : `программа оставила режим «${String(now)}»`;
      // Программа назвала другой режим из известных ядру — он и действует
      if (now !== mode && MODES.includes(now as Mode) && q === this.q) this.mode = now as Mode;
      if (no !== null && q === this.q) throw this.refusal("Режим не сменился", no);
    }
    this.mode = mode;
    // Процесс за это время сменился: новый поднят ещё с прежним режимом
    if (q && this.q && q !== this.q) return this.enterMode(mode);
    this.deps.emit("runs", null);
  }

  /**
   * Режим вслед за решением владельца на карточке (план утверждён, «всегда»). Политика ядра нужна уже на следующий вызов,
   * поэтому режим действует сразу; не подтвердила программа — владелец видит это в ленте.
   */
  private enterMode(mode: Mode) {
    this.mode = mode;
    const q = this.alive ? this.q : null;
    if (q)
      void this.asked(q.setPermissionMode(mode)).then((a) => {
        const no = "no" in a ? a.no : a.ok && a.ok !== mode ? `программа оставила режим «${a.ok}»` : null;
        if (no !== null && q === this.q) this.note(`Программа не подтвердила смену режима: ${no}. Ядро работает по новому режиму; если агент спрашивает лишнее или не правит, смени режим ещё раз.`, "amber");
      });
    this.deps.emit("runs", null);
  }

  /** Отказ программы на просьбу владельца: в ленту и ответом панели. */
  private refusal(what: string, why: string) {
    this.note(`${what}: ${why}.`, "amber");
    this.deps.emit("runs", null);
    return fail(`${what}: ${why}`, 502);
  }

  /** Смена модели на лету (SDK streaming input mode) или к следующему пробуждению через resume. */
  async setModel(model: Model) {
    if (model === this.model) return;
    const local = this.deps.localModel?.(this.model, model) ?? model;
    const took = () => {
      this.model = model;
      this.provenEffort = null;
      this.standIn = null;
      this.window = null;
      this.deps.emit("runs", null);
    };
    const session = this.alive ? this.q : null;
    if (!session) return took();
    if (!session.setModel) throw fail("Программа не поддерживает смену модели в живом разговоре.", 409);
    // Отказ программы отдаётся как есть, вместе с кодом ответа
    let refused: unknown;
    const change = () => session.setModel!(local === "default" ? undefined : local).catch((e) => Promise.reject((refused = e)));
    const r = await this.dial.model(change, took);
    if (!r) throw fail("Сессия завершилась во время смены модели.", 409);
    if (r.no !== null) throw refused ?? this.refusal("Модель не сменилась", r.no);
  }

  /**
   * Смена уровня мышления на лету: живому процессу — как умеет его движок, спящему — к следующему пробуждению.
   * null возвращает уровень самой модели.
   */
  async setEffort(effort: Effort | null) {
    if (this.job) throw fail("Уровень долгой работы закреплён до остановки", 409);
    const was = this.appliedEffort;
    // Прежний применённый уровень больше не верен; новый придёт со следующим ходом (перехват) или init-сообщением движка
    this.appliedEffort = null;
    const no = await this.dial.choose({ effort: this.adjustEffort(effort) }, () => (this.chosenEffort = effort));
    if (no !== null) {
      this.appliedEffort ??= was;
      throw this.refusal("Уровень мышления не сменился", no);
    }
    this.deps.emit("runs", null);
  }

  /**
   * Включить или выключить переключатель запуска. Живая программа подтверждает его сразу, со спящей он сверится на
   * подъёме. Выключение идущего Workflow не останавливает: следующий ход пойдёт без него. Не подтвердила она выключение —
   * запуск всё равно идёт без переключателя: следующий ход берёт новый процесс (RunDial.choose).
   */
  async setSwitch(id: string, on: boolean) {
    const title = switchTitle(id);
    const no = await this.dial.choose({ id, on }, () => {
      if (this.on.includes(id) === on) return;
      this.on = on ? [...this.on, id] : this.on.filter((x) => x !== id);
      this.note(on ? `${title} включён: крупную работу исполнитель раздаёт агентам` : `${title} выключен${this.workflows ? ": начатый Workflow доработает, новых не будет" : ""}`, "plain");
    });
    if (no !== null) throw this.refusal(`${title} не ${on ? "включился" : "выключился"}`, no);
    this.deps.emit("runs", null);
  }

  /** Программа переключатель не держит: владелец видит его выключенным и знает почему. */
  private modesDropped(ids: string[], why: string) {
    this.on = this.on.filter((x) => !ids.includes(x));
    this.note(`${ids.map(switchTitle).join(", ")} выключен: ${why}.`, "amber");
    this.deps.emit("runs", null);
  }

  // ---------- карточки (core/run-cards.ts) ----------

  /** Чем карточки держатся за запуск: статус, лента, режим и захват папки остаются здесь. */
  private cardsHost(): CardsHost {
    return {
      kind: this.kind,
      cwd: this.cwd,
      mode: () => this.mode,
      facts: () => this.facts(),
      item: (id) => this.items.find((x) => x.id === id),
      show: (item) => this.upsert(item),
      note: (text, tone) => this.note(text, tone),
      enterMode: (mode) => this.enterMode(mode),
      claim: (mode) => this.deps.claim?.(this, mode) ?? null,
      requirement: (text) => this.deps.onRequirement?.(this, text),
      waiting: (item) => {
        this.setStatus("waiting");
        this.deps.emit("runs", null);
        this.deps.onWaiting?.(this, item);
      },
      resumed: () => {
        if (this.status !== "waiting") return false;
        this.setStatus("working");
        return true;
      },
      changed: () => this.deps.emit("runs", null),
    };
  }

  /** Утверждённый план, который ждёт свободной папки проекта. */
  get planHeld() {
    return this.cards.planHeld;
  }
  needsProof(itemId: string): boolean {
    return this.cards.needsProof(itemId);
  }
  decide(itemId: string, d: Decision, from?: From): void {
    this.cards.decide(itemId, d, from);
  }
  revokeGrant(tool: string) {
    this.cards.revokeGrant(tool);
  }
  releasePlan(): boolean {
    return this.cards.releasePlan();
  }
  recheck(from?: From): number {
    return this.cards.recheck(from);
  }
  pendingSummary(brief = false): string | null {
    return this.cards.summary(brief);
  }

  // ---------- поток сообщений ----------

  private async consume(q: EngineSession) {
    // После «остановил и сразу написал» прежний процесс ещё доигрывает: его хвост не должен
    // трогать состояние запуска, которым уже владеет новый процесс (this.q).
    const stale = () => this.q !== q;
    try {
      for await (const m of q) {
        // Диск не принял записи программы: это правда и про снятый процесс, его последние строки пропали
        if (m.type === "system" && m.subtype === "session_writes_lost") this.writesLost(m as unknown as Record<string, unknown>);
        else if (!stale()) this.onMessage(m);
      }
      if (!stale() && !this.stopping && this.isActive) throw new Error("Программа завершилась до итога хода");
      if (!stale() && this.status !== "stopped") this.setStatus(this.error ? "error" : "idle");
    } catch (e) {
      if (stale()) return;
      this.shutdown.holding = false;
      if (this.stopping) this.note("Сессия остановлена", "plain");
      else if (this.status === "idle") {
        this.transportLost = true;
        // Транспорт уже простаивал. Завершившийся ход не переходит задним числом в ошибку и не даёт второй отчёт.
        this.note(`Соединение закрылось после завершения хода: ${redact((e as Error).message).slice(0, 300)}`, "amber");
        if (this.kind === "jarvis") this.deps.onDelivery?.(this, { type: "delivery", attempts: [], state: "uncertain" });
      } else {
        // Без рабочей папки процесс не стартует, и программа говорит об этом своими словами: владельцу — причина и что делать
        this.error = fs.existsSync(this.cwd) ? (e as Error).message
          : this.kind === "jarvis" ? lostMemory(this.cwd) : `Папки ${this.cwd} нет на месте: её перенесли, удалили или отключили диск. Верни папку и напиши ещё раз либо запусти задачу заново`;
        // Не вошла в подписку — это просьба владельцу, а не падение: слова программы идут как есть
        this.note(`${this.authFail === null ? "Сессия упала: " : ""}${redact(this.error).slice(0, 300)}`, "coral");
        this.setStatus("error");
        this.deps.onError?.(this);
      }
    } finally {
      if (!stale()) {
        this.alive = false;
        this.action.finish();
        // Процесса нет — ждать Workflow и фоновых команд больше нечего; запущенное его агентами уходит, как и при снятии
        if (this.workflows) this.deps.res?.cutFlow(this.id, (main, unknown) => this.flowLeft(main, unknown));
        this.clearBgHold();
        this.bgTasks = [];
        this.bgNoticed.clear();
        this.deps.flows?.leave(this.proc);
        // Поток кончился, а процесс ещё нет: место Workflow ждёт его выхода, поэтому процесс снимается
        if (this.proc.pid !== null && !this.proc.out) {
          try {
            q.close();
          } catch {
            // уже выходит
          }
        }
        this.cards.dropGrants("процесс исполнителя завершился");
        this.cards.expirePending("Процесс завершился");
        this.clearNextHold();
        this.textCut();
        this.tasksCut();
        this.keepUnread();
        this.keepOpening("программа упала раньше");
        this.standIn = null;
        this.doing = null;
        this.deps.emit("runs", null);
      }
    }
  }

  onMessage(m: EngineEvent) {
    if (m.type === "delivery") {
      if (this.stopping || !m.attempts.length) return;
      if (this.kind === "jarvis") this.deps.onDelivery?.(this, m);
      this.delivered(m);
      return;
    }
    // У Claude SDK эхо UUID бывает на первом фрагменте ответа и на итоге. Потоки субагентов и
    // синтетические ошибки не подтверждают приём. Вход инструмента и подпись в ленте тоже не квитанции.
    if (this.kind === "jarvis" && !this.stopping && (m.type === "assistant" || m.type === "stream_event") &&
        !m.parent_tool_use_id && !("isApiErrorMessage" in m && m.isApiErrorMessage) && !("error" in m && m.error)) {
      const attempts = m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []);
      if (attempts.length) this.deps.onDelivery?.(this, { type: "delivery", state: "accepted", attempts });
    }
    if ((m.type === "assistant" || m.type === "stream_event") && !m.parent_tool_use_id && !("error" in m && m.error) && !("isApiErrorMessage" in m && m.isApiErrorMessage)) this.heard(m);
    switch (m.type) {
      case "system":
        if (m.subtype === "init") {
          this.sessionId = m.session_id;
          // Программа начала ход по дописанному сообщению. Там, где в сообщении есть effort, это лишь ответ о смене уровня
          if (!("effort" in m)) this.clearNextHold();
          // Поле effort шлёт движок Antigravity и Claude Code у хостов Remote Control; нет поля — уровень придёт с перехватом хода,
          // а до него остаётся прежний (из журнала). null в поле — у модели уровня нет.
          if ("effort" in m && !this.dial.deep && !this.raising) {
            const applied = (m as { effort?: unknown }).effort;
            this.appliedEffort = validEffort(applied) ? applied : null;
          }
          if (m.apiKeySource && m.apiKeySource !== "none") {
            // Предохранитель: запуск ушёл бы на платный ключ API вместо подписки.
            this.error = `Запуск через ключ API (${m.apiKeySource}) заблокирован: Jarvis работает только на подписке. ${signInText(this.deps.subscription?.(this.model) ?? "программу")} — и повтори`;
            this.note(this.error, "coral");
            this.stop();
            this.setStatus("error");
            this.deps.onError?.(this);
          }
          this.deps.emit("runs", null);
        } else if (m.subtype === "compact_boundary") {
          this.action.boundary();
          // Сжатие выбрасывает изображения и документы из запроса: счётчик накопленного начинается заново.
          this.media = 0;
          this.note("Контекст сжат", "plain");
        } else if (m.subtype === "task_notification") {
          this.wake = redact(String(m.summary ?? "")).replace(/\s+/g, " ").trim().slice(0, 200) || null;
          this.onBgNotice(m as unknown as Record<string, unknown>);
        } else if ((m.subtype as string) === "background_tasks_changed") {
          this.onBgTasks((m as unknown as { tasks?: unknown }).tasks);
        } else if (m.subtype === "api_retry") {
          const words = retryWords(m as unknown as Record<string, unknown>);
          this.waitFrom(words);
          // Ждать сброса можно часами: в ленте остаётся, почему ход стоит
          if (m.usage_limit && !this.limitNoted) {
            this.limitNoted = true;
            this.note(`${words[0]!.toUpperCase()}${words.slice(1)}. Программа продолжит ход сама; «Прервать» его закончит.`, "amber");
          }
        } else if (m.subtype === "status") {
          if (m.status === "compacting") this.waitFrom("сжимаю память");
          else this.waitOver();
          if (m.compact_result === "failed") this.note(`Сжать память не удалось${m.compact_error ? `: ${redact(m.compact_error).slice(0, 200)}` : ""}. Разговор продолжается с полным контекстом.`, "amber");
        } else if (m.subtype === "model_refusal_fallback") this.onRefusal(m as unknown as Record<string, unknown>);
        else if (m.subtype === "model_refusal_no_fallback") {
          this.refused = { why: `модель ${this.modelName(m.original_model)} отказалась отвечать${refusalWords(m.api_refusal_category)}`, said: m.api_refusal_explanation ?? "" };
        } else if (m.subtype === "permission_denied") {
          const said = redact(m.decision_reason ?? m.message ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
          this.note(`Программа сама отклонила действие ${m.agent_id ? "субагента " : ""}«${shortTool(m.tool_name)}»${said ? `: ${said}` : ""}`, "amber");
        } else if (m.subtype === "informational" && m.prevent_continuation) {
          this.note(`Программа остановила ход: ${redact(m.content).replace(/\s+/g, " ").trim().slice(0, 300)}`, "amber");
        }
        if (isTaskEvent(m.subtype)) this.onTask(m as unknown as Record<string, unknown>);
        break;
      case "tool_progress":
        this.onToolProgress(m as unknown as Record<string, unknown>);
        break;
      case "stream_event":
        // Поток субагента в ленту не идёт: его текст — не реплика исполнителя
        if (!(m as unknown as { parent_tool_use_id?: string | null }).parent_tool_use_id) {
          this.clearNextHold();
          this.waitOver();
          this.onStream(m.event as unknown as Record<string, any>);
        }
        break;
      case "assistant": {
        // Реплика субагента (parent_tool_use_id): в ленте остаются его шаги, текст и счётчики основного разговора она не трогает.
        // Claude Code запускает субагента в фоне (проба 2026-11-24, Agent SDK 0.3.327): он работает и после итога хода —
        // тогда запуск снова числится работающим и не засыпает, пока Claude Code не закончит ход по его ответу.
        if ((m as unknown as { parent_tool_use_id?: string | null }).parent_tool_use_id) {
          if (this.status === "idle" && this.alive && !this.stopping) this.selfTurn("Субагент ещё работает после итога хода: запуск снова числится работающим, итог придёт следующим ходом");
          this.onAssistant(m.message as unknown as Record<string, any>, (m as unknown as { parent_tool_use_id: string }).parent_tool_use_id);
          break;
        }
        this.inTurn = true;
        this.clearNextHold();
        // Признак хода — готовая реплика модели, а не событие потока.
        if (this.status === "idle" && this.alive && !this.stopping) this.selfTurn();
        // Запуск ждал фоновую команду: это ход по её уведомлению. Статус уже «работает», отчёт уйдёт его итогом.
        else if (this.bgHold) {
          this.clearBgHold();
          this.note(`Программа продолжила ход сама: ${this.wake ?? "по уведомлению о фоновой задаче"}`, "plain");
          this.wake = null;
          this.deps.onSelfTurn?.(this);
        }
        // «API Error: …» пишет Claude Code, а не модель: это не реплика и не отчёт. Текст уйдёт в заметку итога хода.
        const flag = m as unknown as { error?: string; isApiErrorMessage?: boolean };
        if (flag.isApiErrorMessage || (flag.error && flag.error !== "max_output_tokens")) {
          const blocks = (m.message as unknown as { content?: { type?: string; text?: string }[] }).content;
          this.apiError = (Array.isArray(blocks) ? blocks : []).map((c) => (c?.type === "text" ? (c.text ?? "") : "")).join(" ");
          this.apiKind = flag.error ?? null;
          break;
        }
        // Ответ заменяет прежние (модель отказалась, её продолжила другая): прежние из ленты уходят
        if (m.supersedes?.length) this.retract(m.supersedes);
        this.apiError = this.apiKind = null;
        this.netFail = false;
        // Лимит ходов считает ответы основного разговора: реплики субагента сюда не доходят.
        const mid = (m.message as unknown as { id?: string }).id;
        if (mid && !this.turnMsgs.has(mid)) {
          this.turnMsgs.add(mid);
          this.readUp((u) => u.due);
        }
        this.trackActs(m.message as unknown as Record<string, any>);
        this.saidNow = [];
        this.onAssistant(m.message as unknown as Record<string, any>, null, this.can().includes("branch") ? m.uuid : undefined);
        if (m.uuid) this.said.set(m.uuid, this.saidNow.filter((id) => id !== "todos"));
        this.saidNow = null;
        if (this.said.size > 512) this.said.delete(this.said.keys().next().value!);
        break;
      }
      case "user":
        // Дописанное к ходу Claude Code отдаёт модели вместе с ответом инструмента. Программы без классификатора — не
        // всегда: у них сообщение считается прочитанным только с концом хода
        if (!m.parent_tool_use_id && this.init.engine?.classifier !== false) for (const u of this.unread) u.due = true;
        this.onToolResults(m.message as unknown as Record<string, any>, (m as unknown as { tool_use_result?: unknown }).tool_use_result);
        break;
      case "result": {
        if (this.stopping) return;
        if (m.uuid) {
          if (this.finishedResults.has(m.uuid)) return;
          this.finishedResults.add(m.uuid);
          if (this.finishedResults.size > 256) this.finishedResults.delete(this.finishedResults.values().next().value!);
        }
        const r = m as unknown as Record<string, any>;
        if (this.status === "idle") {
          // Накопительная статистика консультаций иногда доезжает после итога. Нового хода при этом нет.
          this.measureTop(r.modelUsage);
          return;
        }
        // Проснувшись после снятого Workflow, Claude Code сперва закрывает свой ход по его уведомлению: модель не отвечала, нашего
        // сообщения в нём нет (живая проба 2026-12-26). Ход запуска ещё впереди
        if (this.opening && !this.turnMsgs.size && r.subtype === "success" && r.origin?.kind === "task-notification" && !(m.user_message_uuids ?? []).includes(this.opening.uuid)) return;
        // Чем бы ход ни кончился: повтор, автопродолжение и дописанное идут на прежнем уровне
        this.levelBack();
        // Вывод — из итога: у события с репликой счётчик ещё не окончательный, и приходит она несколькими событиями
        this.output += r.usage?.output_tokens ?? this.turnOut;
        this.upsert({ k: "result", id: randomUUID(), t: Date.now(), ms: r.duration_ms ?? 0, turns: r.num_turns ?? 0, ctx: this.ctx, output: this.output });
        // Реплики консультанта в поток не приходят (проба 2026-12-06): его расход виден только в modelUsage итога
        this.measureTop(r.modelUsage);
        const loop = loopSign(this.acts);
        this.job?.actions(this.acts);
        const lastOk = loop ? this.items.findLast(i => i.k === "tool" && i.status === "ok")?.id : undefined;
        this.meter.result(this.sessionId ?? this.id, r.num_turns, r.modelUsage, loop, { wrap: this.wrapping !== null, lastOk });
        const why = turnTrouble(r.terminal_reason, this.kind);
        // Отказ модели без замены: повтор упрётся в то же, это не сбой сервера
        const refused = why ? null : this.refused;
        const unchecked = why || refused !== null ? null : uncheckedTrouble(r);
        // Сбой запроса к модели приходит итогом с пометкой «успех»: без этой проверки «API Error: 529» уходил Джарвису готовым отчётом.
        const limit = typeof r.limitReason === "string" ? redact(r.limitReason).slice(0, 200) : null;
        const api = why || refused !== null || unchecked || limit ? null : apiTrouble(r, this.apiError, this.apiKind, this.netFail);
        if (this.action.compacting) {
          const cause = limit || this.authFail || (this.quotaFail !== null ? this.quotaFail || "лимит подписки исчерпан" : "")
            || why || refused?.why || unchecked || api?.why || (r.is_error || r.subtype !== "success" ? r.result || "ход прерван" : "")
            || (!this.action.confirmed && "программа не подтвердила сжатие");
          if (cause) this.note(`Сжатие не удалось — ${redact(String(cause)).slice(0, 300)}`, "amber");
          this.action.finish(!cause);
          this.resetTurn();
          this.shutdown.holding = false;
          this.setStatus("idle");
          this.scheduleSleep();
          return;
        }
        // Итог хода: начавшее его сообщение уже в транскрипте программы, прочитанные она назвала
        this.heard(m, true);
        // Сбой хода после отказа квоты — не сбой сервера: повтора нет, причина и путь продолжения другие
        const quota = api ? this.quotaFail : null;
        // Программа не вошла в подписку: повтор упрётся в то же, а причина уже сказана её словами
        const auth = api ? this.authFail : null;
        // Явный отказ API до первого ответа не оставляет побочных действий этого хода.
        // После первого шага или без совпадающего UUID автоматической повторной доставки нет.
        if (this.kind === "jarvis" && api && r.api_error_status === 429 && !this.turnMsgs.size && !this.acts.length) {
          const attempts = m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []);
          if (attempts.length) this.deps.onDelivery?.(this, { type: "delivery", state: "rejected", attempts });
        }
        if (api && (r.declined || quota !== null || auth !== null)) api.again = false;
        const second = this.retried;
        // Сбой после передачи отчётов не доказывает, что ведущий не начал выполнять действия.
        const retry = !this.job && !!api?.again && !second && !this.stopping && !this.deps.hasInFlightReports?.(this);
        const cut = r.subtype && r.subtype !== "success"
          ? r.subtype === "error_max_turns" ? "исчерпан лимит ходов" : this.cutAsked ? "ход прерван" : r.subtype === "error_during_execution" ? "программа прервала ход сама" : `ход завершился с ошибкой: ${r.subtype}`
          : null;
        // Ответ программы вместо итога: уходит в отчёт и в ленту рядом с причиной. Просьба войти в нём уже стоит причиной
        const words = programWords(refused?.said || (this.apiError ?? (r.is_error ? [r.result, ...(Array.isArray(r.errors) ? r.errors : [])].filter((x) => typeof x === "string").join(" ") : "")));
        const answer = auth && words.startsWith(auth) ? words.slice(auth.length).replace(/^[.\s]+/, "") : words;
        const said = answer ? { said: answer } : {};
        // Ход-отчёт после остановки на пределе шагов: его итог уходит ведущему «оборван» с причиной остановки, что бы ни
        // ответила модель. Повтор после перегрузки сервера остаётся ходом-отчётом: инструменты в нём по-прежнему закрыты.
        const wrapped = this.wrapping;
        this.wrapping = retry ? wrapped : null;
        // Предел шагов: продолжить самому, попросить короткий отчёт или отдать отчёт сразу — решает ядро управления (cutPlan)
        const plan: CutPlan | null =
          !this.job && r.subtype === "error_max_turns" && !why && !api && !this.stopping && wrapped === null ? (this.deps.cutPlan?.(this, loopSign(this.acts), this.resumes) ?? { act: "report", why: "" }) : null;
        const resume = plan?.act === "resume";
        const wrap = plan?.act === "wrap";
        this.turnCut = retry || resume || wrap
          ? null
          : limit
            ? { kind: "quota", why: limit, ...(r.threshold ? { threshold: true as const } : {}) }
          : why
            ? { kind: "input", why: "запрос не прошёл из-за вложений или размера" }
            : refused !== null
            ? { kind: "refusal", why: refused.why, ...said }
            : unchecked
              ? { kind: "unchecked", why: unchecked }
              : auth !== null
                ? { kind: "auth", why: auth, ...said }
                : quota !== null
                  ? { kind: "quota", why: `лимит подписки исчерпан${quota ? ` (${quota.slice(0, 160)})` : ""}`, ...said }
                  : api
                    ? { kind: api.known ? "api" : "unknown", why: second ? `${api.why}, повтор тоже не прошёл` : api.why, ...said }
                    : wrapped !== null
                      ? { kind: "turns", why: `исчерпан лимит ходов; ${wrapped}`, wrapped: true }
                      : cut
                        ? r.subtype === "error_max_turns"
                          ? { kind: "turns", why: plan?.why ? `${cut}; ${plan.why}` : cut }
                          : this.cutAsked ? { kind: "other", why: cut } : { kind: "unknown", why: cut, ...said }
                        : null;
        const told = answer ? ` Ответ ${this.deps.program?.(this.model) ?? "программы"}: ${answer}${/[.!?…]$/.test(answer) ? "" : "."}` : "";
        if (limit && !this.stopping) this.note(limit, "amber");
        else if (why && !this.stopping) this.note(why, "coral");
        else if (refused !== null) this.note(`Ход оборван: ${refused.why}.${told} Повтор того же не поможет: уточни задачу или смени модель.`, "coral");
        else if (unchecked) this.note(`Ход оборван: ${unchecked}. Это не сбой модели и не отказ: действия некому было проверить. Продолжить можно новым сообщением, а если повторится — в другом режиме запуска.`, "coral");
        else if (auth !== null && !this.stopping)
          this.note(`${auth}. Программа не вошла в подписку, поэтому ход не состоялся; после входа ${this.kind === "jarvis" ? "напиши ещё раз" : "продолжи новым сообщением"}.${told}`, "coral");
        else if (quota !== null && !this.stopping)
          this.note(`Ход оборван: ${this.turnCut!.why}. Дело не в задаче: ${this.kind === "jarvis" ? "напиши после сброса лимита или смени программу вкладки" : "продолжить можно новым сообщением после сброса лимита"}.`, "coral");
        else if (this.turnCut?.kind === "unknown" && !this.stopping)
          this.note(`Ход оборван: ${this.turnCut.why}.${told || " Причину программа не назвала."} Продолжить можно новым сообщением; если обрыв повторится, дело не в случайном сбое.`, "coral");
        else if (api && !retry && !this.stopping)
          this.note(`Ход оборван: ${this.turnCut!.why}.${told} Дело не в задаче: ${this.kind === "jarvis" ? "напиши ещё раз немного позже" : "продолжить можно новым сообщением"}.`, "coral");
        else if (wrapped !== null && !this.stopping) this.note("Ход-отчёт после остановки на пределе шагов закончен; отчёт уходит ведущему со статусом «оборван»", "amber");
        else if (cut && !resume && !wrap && !this.stopping)
          this.note(r.subtype === "error_max_turns" ? `Остановлено: исчерпан лимит ходов${plan?.why ? ` — ${plan.why}` : ""}` : cut[0]!.toUpperCase() + cut.slice(1), "amber");
        // Ход дошёл до итога: счёт продолжений подряд начинается заново
        if (!cut && !why && !api && wrapped === null) this.resumes = 0;
        const left = retry ? this.leftOpen() : [];
        this.resetTurn();
        // Место занято вызовом, который так и не стартовал и не получил ответа: ход кончился — держать его нечему
        const slot = this.deps.flows?.holder;
        if (slot && !slot.task && !this.workflows) this.deps.flows!.ended(this.proc, slot.call);
        this.settle();
        // Не прочитанное в этом ходе начинает следующий. Прочитанное назвал итог: у Codex и Antigravity это сообщения,
        // которые программа приняла в ход, остальные движок отправит следующим
        for (const u of this.unread) u.due = true;
        // Ход по уведомлению о фоновой команде: run_id этой команды Claude Code ставит в origin итога (проба 2026-11-26)
        const origin = r.origin as { kind?: unknown; runId?: unknown } | undefined;
        if (origin?.kind === "task-notification" && typeof origin.runId === "string") this.bgNoticed.delete(origin.runId);
        const next = !this.job && !retry && !resume && !wrap && !this.stopping && this.alive && !this.turnCut && !this.cards.size && !this.afterTurn && this.unread.length > 0;
        const hold = !next && !retry && !resume && !wrap && !this.stopping && this.shouldHoldBg();
        // Ход, который ждёт фоновую команду или своё продолжение, отчёта не даёт: признак фонового субагента переходит к ходу, который даст
        if (!hold && !next) {
          this.agentLeft = this.bgAgent;
          this.bgAgent = false;
        }
        // Ход кончился — кончилось и разрешение «до конца запуска»: продолжение (в том числе от Джарвиса) начнёт с карточки.
        this.cards.dropGrants("ход завершён");
        // Итог прерванного хода SDK может прислать уже после остановки: остановленный запуск остаётся остановленным,
        // иначе он вернулся бы в «ход завершён» и отчитался Джарвису как готовый.
        if (this.stopping) break;
        if (this.kind === "jarvis") {
          const attempts = m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []);
          if (!retry && !this.turnCut && !r.is_error && attempts.length)
            this.deps.onDelivery?.(this, { type: "delivery", state: "reviewed", attempts });
        }
        // Перегрузка сервера: итога у хода нет, отчёта тоже — ядро повторит ход после паузы. Второй сбой подряд уже отчёт «оборван».
        if (retry) {
          this.retryLater(api!.why, left);
          break;
        }
        if (resume) {
          this.resumeLater();
          break;
        }
        if (wrap) {
          this.wrapLater(plan!.why);
          break;
        }
        // Ход дошёл на другой модели (своя отказалась): со следующего — снова своя
        if (this.standIn && !this.turnCut) void this.backToModel();
        if (next) {
          this.holdNext();
          // Уровень прошлого хода программа не подтвердила: дописанное берёт новый процесс
          if (this.dial.bad) this.swap();
          break;
        }
        // Фоновая команда пережила ход: итог придёт ходом, который Claude Code начнёт по её уведомлению
        if (hold) {
          this.holdBg();
          break;
        }
        this.finishTurn();
        break;
      }
      case "prompt_suggestion":
        this.suggestion = (m as unknown as { suggestion: string }).suggestion;
        this.deps.emit("runs", null);
        break;
      case "quota":
        if (this.deps.onQuota(m.signal, this.model) === true) this.quotaFail ??= "";
        break;
      case "failure":
        if (m.kind === "quota") this.quotaFail = redact(m.text).replace(/\s+/g, " ").trim();
        if (m.kind === "auth") this.authFail = redact(m.text).replace(/\s+/g, " ").trim();
        if (m.kind === "network") this.netFail = true;
        // Claude Code перед таким сбоем может назвать и саму модель (model_refusal_no_fallback): её слова точнее
        if (m.kind === "policy") this.refused ??= { why: `поставщик модели отклонил задание по своим правилам${refusalWords(m.category)}`, said: m.text };
        break;
      case "context":
        this.ctx = m.used;
        this.deps.emit("runs", null);
        break;
      case "commands":
        this.deps.emit("runs", null);
        break;
      case "window":
        this.window = m.window;
        this.deps.emit("runs", null);
        break;
      default:
        break;
    }
  }

  /** Имя модели для ленты. */
  private modelName(id: unknown): string {
    const m = String(id ?? "");
    return this.deps.modelLabel?.(m) ?? m;
  }

  /**
   * Модель отказалась отвечать, и программа довела ответ другой (model_refusal_fallback). Отозванные куски уходят из ленты,
   * запуск подписан той моделью, которая отвечает на деле. scope local — так ответил субагент: модель разговора прежняя.
   */
  private onRefusal(m: Record<string, unknown>) {
    const local = m.scope === "local";
    if (Array.isArray(m.retracted_message_uuids)) this.retract(m.retracted_message_uuids.map(String));
    const [from, to] = [this.modelName(m.original_model), this.modelName(m.fallback_model)];
    if (m.direction === "revert" && !local) {
      this.standIn = null;
      this.note(`Снова отвечает ${from}`, "plain");
    } else if (local) this.note(`Субагент: модель ${from} отказалась отвечать${refusalWords(m.api_refusal_category)}, за неё ответила ${to}.`, "amber");
    else if (this.standIn !== String(m.fallback_model)) {
      this.standIn = String(m.fallback_model);
      this.note(`Модель ${from} отказалась отвечать${refusalWords(m.api_refusal_category)}: ход доводит ${to}, отозванный ответ из ленты убран. Со следующего хода — снова ${from}.`, "amber");
    }
    this.deps.emit("runs", null);
  }

  /** Отозванные сообщения программы: их записи уходят из ленты вместе с недописанным потоком прежнего ответа. */
  private retract(uuids: string[]) {
    const live = new Set(this.streamed.get(this.curMsgId) ?? []);
    const partial = this.items.flatMap((x) => (x.k === "text" && x.streaming && !live.has(x.id) ? [x.id] : []));
    this.dropItems([...uuids.flatMap((u) => this.said.get(u) ?? []), ...partial]);
  }

  /** Вернуть программе выбранную модель после хода, который довела другая. Не вышло — подпись остаётся за той, что отвечает. */
  private async backToModel() {
    const q = this.q;
    if (!q?.setModel) return;
    const own = this.deps.localModel?.(this.model, this.model) ?? this.model;
    const a = await this.asked(q.setModel(own === "default" ? undefined : own));
    if (q !== this.q || !this.standIn) return;
    if ("no" in a) this.note(`Вернуть модель ${this.modelName(this.model)} не удалось: ${a.no}. Дальше отвечает ${this.modelName(this.standIn)}; выбери модель ещё раз.`, "amber");
    else this.standIn = null;
    this.deps.emit("runs", null);
  }

  /** Программа не смогла дописать свои файлы (место на диске): после перезапуска разговор может вернуться не целиком. */
  private writesLost(m: Record<string, unknown>) {
    const lost = Array.isArray(m.lost) ? m.lost : [];
    const what = lost.includes("transcript") ? "часть этого разговора не сохранена: если программа перезапустится, агент её не вспомнит" : "настройки программы не сохранены";
    this.note(`${m.error_code === "EDQUOT" ? "Дисковая квота исчерпана" : "На диске кончилось место"}, ${what}. Освободи место.`, "coral");
  }

  /** Поток текста оборвался: что успело прийти, остаётся законченной репликой. Последнее слово могло быть началом ключа — оно не остаётся. */
  private textCut() {
    this.streamItem = null;
    for (const it of this.items.filter((x) => x.k === "text" && x.streaming) as Extract<RunItem, { k: "text" }>[]) {
      clearTimeout(this.flushTimers.get(it.id));
      this.flushTimers.delete(it.id);
      const text = it.text.replace(/\S+$/, "").trimEnd();
      if (text) this.upsert({ ...it, text: `${text} …`, streaming: false });
      else this.dropItems([it.id]);
    }
  }

  private onStream(ev: Record<string, any>) {
    if (ev.type === "message_start") this.curMsgId = ev.message?.id ?? randomUUID();
    else if (ev.type === "content_block_start" && ev.content_block?.type === "text") {
      const id = randomUUID();
      this.streamItem = { id, msgId: this.curMsgId };
      const list = this.streamed.get(this.curMsgId) ?? [];
      list.push(id);
      this.streamed.set(this.curMsgId, list);
      this.upsert({ k: "text", id, t: Date.now(), text: "", streaming: true }, { quiet: true });
    } else if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && this.streamItem) {
      const it = this.find(this.streamItem.id, "text");
      if (it) {
        it.text += ev.delta.text;
        this.scheduleFlush(it.id);
      }
    } else if (ev.type === "content_block_stop" && this.streamItem) {
      this.flushNow(this.streamItem.id);
      this.streamItem = null;
    } else if (ev.type === "content_block_start" && ev.content_block?.type === "thinking") {
      this.thinking = { id: randomUUID(), msgId: this.curMsgId, at: Date.now() };
      const key = thinkKey(this.curMsgId);
      this.streamed.set(key, [...(this.streamed.get(key) ?? []), this.thinking.id]);
      // Модель снова думает: прошлый шаг в «чем занят» — уже неправда
      if (this.doing) {
        this.doing = null;
        this.deps.emit("runs", null);
      }
    } else if (ev.type === "content_block_delta" && ev.delta?.type === "thinking_delta" && ev.delta.thinking && this.thinking) {
      const it = this.find(this.thinking.id, "think");
      if (!it) this.upsert({ k: "think", id: this.thinking.id, t: this.thinking.at, text: ev.delta.thinking, streaming: true });
      else if (it.text.length < THINK_MAX) {
        it.text += ev.delta.thinking;
        this.scheduleFlush(it.id);
      }
    } else if (ev.type === "content_block_stop" && this.thinking) this.thoughtDone();
  }

  /** Мысль кончилась: готовым сообщением программы или концом блока в потоке — что придёт раньше. full — текст целиком. */
  private thoughtDone(full?: string) {
    const th = this.thinking;
    if (!th) return;
    this.thinking = null;
    clearTimeout(this.flushTimers.get(th.id));
    this.flushTimers.delete(th.id);
    const text = redact(full ?? this.find(th.id, "think")?.text ?? "").trim().slice(0, THINK_MAX);
    if (!text) return;
    const ms = Date.now() - th.at;
    this.upsert({ k: "think", id: th.id, t: th.at, text, streaming: false, ...(ms >= THINK_MIN_MS ? { ms } : {}) });
  }

  // ---------- чем занят ----------

  /** Ожидание словами в «чем занят»: владелец видит причину, а не вечное «думает…». */
  private waitFrom(words: string) {
    if (this.doing === words) return;
    this.waitWords = this.doing = words;
    this.deps.emit("runs", null);
  }

  private waitOver() {
    if (this.waitWords === null) return;
    // Строку мог уже сменить новый шаг
    if (this.doing === this.waitWords) {
      this.doing = null;
      this.deps.emit("runs", null);
    }
    this.waitWords = null;
  }

  /** Инструмент ещё работает (tool_progress): сколько идёт. Повтор запроса внутри субагента — в строку его задачи. */
  private onToolProgress(m: Record<string, any>) {
    const retry = m.subagent_retry;
    if (retry && typeof retry === "object") {
      const it = this.find(String(m.parent_tool_use_id ?? m.tool_use_id), "tool") ?? this.find(String(m.tool_use_id), "tool");
      if (it?.task?.state === "run") this.upsert({ ...it, task: { ...it.task, now: retryWords(retry) } });
      return;
    }
    const w = this.toolWords;
    const s = Math.floor(Number(m.elapsed_time_seconds) || 0);
    if (!w || m.parent_tool_use_id || m.tool_use_id !== w.id || s < w.shown + LONG_TOOL_S) return;
    if (this.find(w.id, "tool")?.status !== "run" || (this.doing !== w.text && this.doing !== this.waitWords)) return;
    w.shown = s;
    this.waitFrom(`${w.text} · идёт ${s < 60 ? `${s} с` : `${Math.floor(s / 60)} мин ${s % 60} с`}`);
  }

  /** Событие субагента или фоновой команды — в шаг, который её запустил. */
  private onTask(m: Record<string, unknown>) {
    if (m.subtype === "task_started" && m.task_type === "local_agent" && typeof m.task_id === "string" && m.task_id) this.ownAgents.add(m.task_id);
    const it = typeof m.tool_use_id === "string" ? this.find(m.tool_use_id, "tool") : this.taskItem(String(m.task_id ?? ""));
    if (!it) return;
    const task = taskAfter(it.task, m);
    if (task) this.upsert({ ...it, task });
    if (task?.kind !== "workflow") return;
    this.flowSeen = Date.now();
    if (task.state !== "run") this.deps.flows?.ended(this.proc, task.id);
    else if (m.subtype === "task_started" && this.deps.flows?.started(this.proc, this.who, it.id, task.id) === false) {
      this.note("Этот Workflow стартовал, когда место занял другой: ядро его останавливает. Во всём Jarvis одновременно идёт один.", "amber");
      if (this.q) void this.haltFlows(this.q, [task.id]);
    }
  }

  private taskItem(taskId: string) {
    return this.items.findLast((x): x is Extract<RunItem, { k: "tool" }> => x.k === "tool" && !!taskId && x.task?.id === taskId);
  }

  /** Процесса больше нет: его шаги, субагенты и фоновые команды кончились вместе с ним. */
  private tasksCut() {
    this.waitWords = this.toolWords = null;
    for (const it of [...this.items]) {
      if (it.k !== "tool" || !stepOpen(it)) continue;
      if (flowOpen(it)) this.carry.push(flowCutWords(it.task!.what));
      this.upsert(stepCut(it));
    }
  }

  /** Что у хода осталось без исхода: фоновые команды и субагенты, которые снимут вместе с процессом, и шаги без ответа. */
  private leftOpen(): string[] {
    const out: string[] = [];
    const tasks = new Set<string>();
    for (const it of this.items) {
      if (it.k !== "tool" || !(stepOpen(it) || this.unanswered.has(it.id))) continue;
      const t = it.task?.state === "run" ? it.task : null;
      if (t) tasks.add(t.id);
      if (flowOpen(it)) continue; // о нём говорит tasksCut
      const what = (t?.what || it.target).replace(/\s+/g, " ").trim().slice(0, 160);
      out.push(t ? cutWords(t.kind === "agent", what) : `шаг ${shortTool(it.name)} без ответа, исход неизвестен: ${what}`);
    }
    for (const t of this.bgTasks)
      if (!t.ambient && !tasks.has(t.id)) out.push(cutWords(t.type === "local_agent", redact(t.description).replace(/\s+/g, " ").trim().slice(0, 160)));
    return out.length > LEFT_MAX ? [...out.slice(0, LEFT_MAX), `и ещё ${out.length - LEFT_MAX}`] : out;
  }

  /**
   * Остановить одного субагента или одну фоновую команду, не прерывая агента: кнопка владельца. Итог приходит событием
   * программы, до него шаг остаётся «работает»; агент узнаёт об остановке от самой программы.
   */
  async stopTask(taskId: string) {
    const it = this.taskItem(taskId);
    if (!it?.task) throw fail("Такой задачи в запуске нет", 404);
    if (it.task.state !== "run") throw fail("Эта задача уже закончилась", 409);
    if (!this.alive || !this.q?.stopTask) throw fail("Программа этого запуска не умеет останавливать задачу отдельно. Прерви ход целиком", 409);
    try {
      await this.q.stopTask(taskId);
    } catch (e) {
      throw fail(`Программа не остановила задачу: ${redact((e as Error).message).slice(0, 200)}`, 502);
    }
    this.note(`Остановлено владельцем: ${it.task.kind === "agent" ? "субагент" : it.task.kind === "workflow" ? "Workflow" : "фоновая команда"} · ${it.task.what || it.target}`, "amber");
  }

  /** План агента: один элемент ленты, который обновляется на месте. */
  private setTodos(items: TodoLine[] | null) {
    if (items) this.upsert({ k: "todos", id: "todos", t: this.find("todos", "todos")?.t ?? Date.now(), items: items.map((x) => ({ ...x, text: redact(x.text) })) });
  }

  private scheduleFlush(id: string) {
    if (this.flushTimers.has(id)) return;
    this.flushTimers.set(id, setTimeout(() => this.flushNow(id), STREAM_FLUSH_MS));
  }

  private flushNow(id: string) {
    clearTimeout(this.flushTimers.get(id));
    this.flushTimers.delete(id);
    const it = this.items.find((x) => x.id === id);
    if (!it) return;
    const was = this.sent.get(id);
    const now = (it.k === "text" || it.k === "think") && it.streaming ? maskVault(it.text) : null;
    // Панель уже держит начало: идёт только прирост. Маскировка изменила начало (ключ дописался целиком) — запись целиком
    if (now === null || was === undefined || !now.startsWith(was)) return this.emitItem(it);
    if (now === was) return;
    this.sent.set(id, now);
    this.rev++;
    this.deps.emit("run-item", { runId: this.id, rev: this.rev, id, at: was.length, add: now.slice(was.length) });
  }

  /** sub — вызов, который запустил субагента, чья это реплика: контекст основного разговора она не меняет, её текст в ленту и в отчёт не идёт, шаги помечены. */
  private onAssistant(msg: Record<string, any>, sub: string | null = null, uuid?: string) {
    const msgId: string = msg.id ?? randomUUID();
    if (sub) this.meter.subagent(msgId);
    if (msg.usage) {
      const c = contextOf(msg.usage);
      if (c > 0 && !sub) this.ctx = c;
      this.turnOut += msg.usage.output_tokens ?? 0;
    }
    for (const c of msg.content ?? []) {
      if (sub && (c.type === "text" || c.type === "thinking")) continue;
      if (c.type === "thinking") {
        const key = thinkKey(msgId);
        const n = this.consumed.get(key) ?? 0;
        this.consumed.set(key, n + 1);
        const sid = this.streamed.get(key)?.[n];
        const text = redact(String(c.thinking ?? "")).trim().slice(0, THINK_MAX);
        if (sid && this.thinking?.id === sid) this.thoughtDone(text || undefined);
        else if (sid ? !this.find(sid, "think") && text : text) this.upsert({ k: "think", id: sid ?? randomUUID(), t: Date.now(), text, streaming: false });
      } else if (c.type === "text" && c.text?.trim()) {
        const n = this.consumed.get(msgId) ?? 0;
        this.consumed.set(msgId, n + 1);
        const sid = this.streamed.get(msgId)?.[n];
        const prev = sid ? this.find(sid, "text") : undefined;
        this.upsert({ k: "text", id: prev?.id ?? randomUUID(), t: prev?.t ?? Date.now(), ...prev,
          text: c.text, streaming: false, ...(uuid ? { uuid } : {}) });
        this.doing = null;
      } else if (c.type === "tool_use") {
        const name = String(c.name ?? "?");
        // Вопросы и план показываются карточками, отдельная строка инструмента для них не нужна.
        if (name === "AskUserQuestion" || name === "ExitPlanMode") continue;
        // План — закреплённым списком: TodoWrite несёт его целиком, у TaskCreate и TaskUpdate ждём ответа
        if (!sub && isTodoTool(name)) {
          if (name === "TodoWrite") this.setTodos(todosAfter([], name, c.input ?? {}, null));
          else if (c.id) this.planCalls.set(c.id, { name, input: c.input ?? {} });
          continue;
        }
        const target = (sub ? "субагент · " : "") + redact(isBrowserTool(name) ? browserLine(name, c.input, this.pages) : toolTarget(c.input));
        this.doing = `${isBrowserTool(name) ? "браузер" : shortTool(name)}${target ? ` · ${target.slice(0, 60)}` : ""}`;
        const id: string = c.id ?? randomUUID();
        if (this.kind === "worker") this.review.changes.start(id, name, c.input);
        if (!sub) {
          this.review.start(this, id, name, c.input);
          this.toolWords = { id, text: this.doing, shown: 0 };
        }
        this.upsert({ k: "tool", id, t: Date.now(), name, target, status: "run", ...stepFile(name, c.input), ...(sub ? { parent: sub } : {}) });
        const hint = seenHint(name, c.input);
        if (hint) this.seenHints.set(id, hint);
      }
    }
    this.deps.emit("runs", null);
  }

  /**
   * Вызовы основного разговора — в окно признака зацикливания (loopSign): имя и полный вход. Тот же вызов приходит
   * событием потока и готовой репликой — считается один раз, по id. Вызовы субагента сюда не идут.
   */
  private trackActs(msg: Record<string, any>) {
    for (const c of msg.content ?? []) {
      if (c?.type !== "tool_use" || !c.id || this.actAt.has(c.id)) continue;
      const act: TurnAct = { sig: actSig(String(c.name), c.input), ok: true, edit: EDIT_TOOLS.test(String(c.name)) };
      if (this.job) act.startedAtWorkMs = this.job.data.spent;
      this.acts.push(act);
      this.actAt.set(c.id, act);
      // окно: самое старое действие уходит из обоих — Map хранит порядок вставки
      if (this.acts.length > LOOP_WINDOW) {
        this.acts.shift();
        const oldest = this.actAt.keys().next().value;
        if (oldest !== undefined) this.actAt.delete(oldest);
      }
    }
  }

  /** result — структурный ответ инструмента (tool_use_result): он один на сообщение, поэтому верен, когда ответ в нём один. */
  private onToolResults(msg: Record<string, any>, result?: unknown) {
    if (!Array.isArray(msg.content)) return;
    const only = msg.content.filter((c) => c?.type === "tool_result").length === 1 ? result : undefined;
    for (const c of msg.content) {
      if (c?.type !== "tool_result") continue;
      if (c.unanswered) this.unanswered.add(c.tool_use_id);
      const plan = this.planCalls.get(c.tool_use_id);
      if (plan) {
        this.planCalls.delete(c.tool_use_id);
        if (!c.is_error) this.setTodos(todosAfter(this.find("todos", "todos")?.items ?? [], plan.name, plan.input, only, resultPreview(c.content)));
      }
      // ответ инструмента — в действие для признака зацикливания: тот же ответ на тот же вызов без правок между ними — топтание
      this.deps.writeGuard?.finished(this, c.tool_use_id, !c.is_error);
      // Отказ, ошибка сценария или ответ сразу: задачи нет — место свободно. Живую освободит её конец
      const slot = this.deps.flows?.holder;
      if (slot && slot.call === c.tool_use_id && (c.is_error || (!slot.task && !this.workflows))) this.deps.flows!.ended(this.proc, slot.call);
      this.review.finish(c.tool_use_id, c.is_error, c.exitCode);
      this.deps.changes?.after(this, c.tool_use_id);
      const act = this.actAt.get(c.tool_use_id);
      if (act) {
        act.ok = !c.is_error;
        if (this.job && act.startedAtWorkMs !== undefined) act.waitedMs = this.job.data.spent - act.startedAtWorkMs;
        act.out = resultPreview(c.content).slice(0, 600);
      }
      const it = this.find(c.tool_use_id, "tool");
      // Вкладки — до картинок: адрес страницы скриншота берётся из этого же ответа сервера, если он прислал список.
      if (it && isBrowserTool(it.name)) this.trackPages(c.content);
      // Так Claude Code отвечает на запуск субагента в фоне: ход может кончиться раньше, чем субагент
      if (it && (it.name === "Agent" || it.name === "Task") && /^Async agent launched/.test(resultPreview(c.content))) this.bgAgent = true;
      const patch = !c.is_error ? resultPatch(only) : null;
      const unchanged = this.review.changes.finish(this, c.tool_use_id, !!c.is_error, only, patch, this.deps.changes);
      const diff = patch && !unchanged ? stepDiff(patch) : null;
      if (it) this.upsert({ ...it, status: c.is_error ? "err" : "ok", preview: redact(resultPreview(c.content)), ...this.keepImages(it, c.content), ...(diff ? { diff } : {}) });
      this.seenHints.delete(c.tool_use_id);
    }
  }

  /**
   * Картинки из ответа инструмента — что увидел агент: прочитанный файл, скриншот браузера, открытое вложение, ответ
   * MCP. Байты сохраняет хранилище вложений под случайным id, в элемент ленты идут только ссылки и источник.
   * Что не сохранилось (больше предела, не картинка, нет места), лента называет словами.
   */
  private keepImages(it: Extract<RunItem, { k: "tool" }>, content: unknown): Pick<Extract<RunItem, { k: "tool" }>, "images" | "origin" | "imagesLost"> {
    const blocks: Record<string, any>[] = Array.isArray(content) ? content.filter((c) => c?.type === "image") : [];
    if (!blocks.length) return {};
    const hint = this.seenHints.get(it.id) ?? {};
    const origin = this.seenOrigin(it, hint);
    const name = hint.file ? (hint.file.split(/[\\/]/).pop() ?? "") : origin.kind === "browser" ? "скриншот" : origin.kind === "attachment" ? origin.text : shortTool(it.name);
    const store = this.deps.attachments;
    const images: FileRef[] = [];
    const lost = new Set<string>();
    for (const [i, b] of blocks.entries()) {
      if (i >= LIMITS.seenPerResult) {
        lost.add(`ещё ${blocks.length - i} — в одном ответе храню до ${LIMITS.seenPerResult}`);
        break;
      }
      // Блок модели несёт байты в source.data, блок MCP — в data.
      const data: unknown = b.source?.data ?? b.data;
      try {
        if (!store) throw fail("хранилище вложений недоступно", 400);
        if (typeof data !== "string" || !data) throw fail("инструмент вернул ссылку, а не саму картинку", 400);
        // base64 длиннее байтов на треть: слишком большое не раскодируется вовсе
        if (data.length > LIMITS.image * 1.4) throw fail(`больше ${sizeText(LIMITS.image)}`, 400);
        images.push(store.saveSeen(Buffer.from(data, "base64"), name || "изображение", this.id));
      } catch (e) {
        // Свои отказы идут с числовым кодом; у сбоя записи в тексте путь папки данных — в ленту он не идёт.
        lost.add(typeof (e as { code?: unknown }).code === "number" ? (e as Error).message : "не удалось записать файл");
      }
    }
    return { origin, ...(images.length ? { images } : {}), ...(lost.size ? { imagesLost: [...lost].join("; ") } : {}) };
  }

  private seenOrigin(it: Extract<RunItem, { k: "tool" }>, hint: SeenHint): SeenOrigin {
    if (hint.page) {
      const url = pageOf(this.pages);
      return { kind: "browser", text: url ? redact(url).slice(0, 300) : "вкладка агента" };
    }
    if (hint.att !== undefined) return { kind: "attachment", text: this.deps.attachments?.refs([hint.att])[0]?.name ?? "вложение владельца" };
    if (hint.file) return { kind: "file", text: redact(hint.file).slice(0, 400) };
    const mcp = /^mcp__(.+?)__(.+)$/.exec(it.name);
    return { kind: "tool", text: redact([mcp ? `${mcp[1]} · ${mcp[2]}` : it.name, it.target].filter(Boolean).join(" · ")).slice(0, 300) };
  }

  /**
   * Учёт вкладок по ответу сервера браузера. Панель Jarvis во вкладке — растяжка: браузер этого запуска закрыт, пока
   * вкладка не закрыта, владелец видит заметку. Открыть её не даёт блок-лист сервера (withBlocklist); растяжка — на случай,
   * когда сервер поднят без него.
   */
  private trackPages(content: unknown) {
    const pages = pagesFrom(content);
    if (!pages) return;
    this.pages = pages;
    const bad = corePage(pages);
    if (bad !== null && !this.browserNoted.tab) this.note(`Браузер: во вкладке ${bad} открылась панель Jarvis. Действия агента в браузере закрыты, пока он не закроет эту вкладку.`, "coral");
    this.browserNoted.tab = bad !== null;
  }

  // ---------- хранение ----------

  /**
   * Журнал запуска для диска. carry, held и heldFiles хранятся тоже: резюме пересменки и задача, ждущая старта,
   * с её вложениями ждут в них первого сообщения и не должны пропасть при перезапуске ядра. Вложения — только id.
   */
  snapshot() {
    return {
      view: { ...this.view(), cleanupReady: this.cleanupReady }, rev: this.rev, items: this.items.filter((x) => !((x.k === "text" || x.k === "think") && x.streaming)), ...this.journalRest(),
      ...(this.kind === "worker" ? { meter: this.meter.snapshot() } : {}),
    };
  }

  /** Журнал без вида, ленты и счётчиков: небольшие поля, которые можно сравнить при каждой попытке записи. */
  private journalRest() {
    return {
      init: { ...this.init, options: undefined, maxTurns: this.maxTurns },
      carry: this.carry, held: this.held, heldFiles: this.heldFiles, media: this.media,
      ...(this.heldTurnSet ? { heldTurnSet: this.heldTurnSet } : {}),
      // Уровень идущего хода: после перезапуска ядра его продолжение пойдёт на обычном, и лента это скажет (revive)
      ...(this.dial.deep && this.inTurn ? { deep: this.dial.deep } : {}),
      // Что модель ещё не видела: после падения ядра это уйдёт со следующим сообщением (revive)
      ...(this.opening || this.unread.length || this.parked.length ? { unread: [...(this.opening ? [this.opening] : []), ...this.unread, ...this.parked].map(({ by, text, lines, files, items }) => ({ by, text, lines, files, items })) } : {}),
      ...(this.taskState ? { taskState: this.taskState } : {}),
      ...(this.attachmentIds.size ? { attachmentIds: [...this.attachmentIds] } : {}),
      ...(this.kind === "worker" ? { review: this.review.snapshot() } : {}),
      // оборванный ход переживает перезапуск: по нему ведущий не пересменяет разговор, где лежит неразобранный отчёт
      turnCut: this.turnCut,
      restartCut: this.restartCut,
      softStop: this.softStop,
    };
  }

  /** Обратное к snapshot: вернуть запуску состояние из журнала после перезапуска ядра. Процесса у запуска при этом нет. */
  revive(s: { items: RunItem[]; carry: string[]; held: string | null; heldFiles: string[]; media: number; status: RunStatus; createdAt: number; returnedAt: number | null; updatedAt: number; ctx: number; output: number; turnCut: TurnCut | null; window?: number | null; consults?: unknown; appliedEffort?: unknown; restartCut?: "run" | "wait" | null; softStop?: unknown; unread?: unknown; rev?: unknown; heldTurnSet?: unknown; deep?: unknown }) {
    const { consults, appliedEffort, softStop, unread, rev, heldTurnSet, deep, ...rest } = s;
    Object.assign(this, rest);
    if (this.held !== null) [this.heldTurnSet, this.heldPrior] = [savedTurn(heldTurnSet), true];
    // Номер события ленты у поднятого запуска больше любого прежнего: вкладка со старой лентой видит разрыв и берёт её
    // заново. Номера из журнала мало: в старых журналах его нет, а после падения ядра вкладка успела увидеть больше
    this.rev = Math.max(Date.now(), typeof rev === "number" ? rev : 0) + 1;
    const at = this.updatedAt;
    // Ядро упало посреди Workflow: при штатной остановке строка о нём уже в carry, и задача помечена
    for (const x of this.items) if (x.k === "tool" && flowOpen(x)) this.carry.push(flowCutWords(x.task!.what));
    // Ядро остановилось раньше процесса: его шагов, субагентов и фоновых команд уже нет
    this.items = this.items.map((x) => (x.k === "tool" && stepOpen(x) ? stepCut(x, at) : x));
    // Имена субагентов журнал не хранит, а их id остались в шагах
    for (const x of this.items) if (x.k === "tool" && x.task?.kind === "agent") this.ownAgents.add(x.task.id);
    // Файлы законченных ходов ведущий уже получил с отчётами; у хода, который оборвал перезапуск, — ещё нет
    for (const x of this.items.slice(0, this.items.findLastIndex(turnEdge) + 1)) if (x.k === "files") this.toldFiles.add(x.id);
    // Дошли ли последние сообщения до модели, неизвестно: сами не уходят, ждут следующего сообщения запуску
    this.toCarry(savedUnread(unread), "которое ты мог не увидеть: ядро Jarvis перезапустилось раньше, чем ты ответил");
    if (validEffort(deep)) this.note(`Ядро перезапустилось посреди хода с «Подумать глубже» (${levelTitle(deep)}): продолжение пойдёт на обычном уровне.`, "amber");
    this.updatedAt = at;
    // журнал читается с диска: форма проверяется, в журналах до 2026-12-13 поля нет
    const st = softStop as Partial<SoftStop> | null | undefined;
    this.softStop = st && typeof st.why === "string" && typeof st.at === "number" ? { why: st.why, at: st.at, kind: st.kind === "limit" || st.kind === "lead" ? st.kind : "memory", ...(typeof st.alarm === "string" ? { alarm: st.alarm } : {}) } : null;
    // последний уровень, на котором запуск работал; в журналах до 2026-12-08 поля нет
    this.appliedEffort = validEffort(appliedEffort) ? appliedEffort : null;
    // журнал читается с диска: форма проверяется, в журналах до 2026-12-06 поля нет
    const c = consults as { used?: unknown; seen?: unknown } | undefined;
    if (c && typeof c.used === "number" && Number.isInteger(c.used) && c.used >= 0) {
      const seen: Record<string, UsageTotals> = {};
      for (const [k, v] of Object.entries(c.seen && typeof c.seen === "object" ? (c.seen as Record<string, unknown>) : {})) {
        const t = v as Partial<UsageTotals> | null;
        if (t && [t.input, t.cached, t.output].every((n) => typeof n === "number" && n >= 0)) seen[k] = { input: t.input!, cached: t.cached!, output: t.output! };
      }
      this.consults = { used: c.used, seen };
    }
  }

  /**
   * Вызов субагента на модели выше рабочего уровня: консультант ядра, Agent с параметром model такого уровня или тип
   * субагента, чья модель по списку программы (supportedAgents) такого уровня. Модель «inherit» и субагент без модели
   * идут на модели запуска или модели субагентов по умолчанию — не консультация.
   */
  private consultCall(name: string, input: Record<string, unknown>): boolean {
    const c = this.init.consult;
    if (!c) return false;
    // Продолжение консультанта сообщением (SendMessage {to}) — тоже консультация, когда адресат узнаётся: имя субагента
    // ядра или имя, которое исполнитель дал вызову консультанта. Обращение по скрытому id агента не узнаётся (принято)
    if (name === "SendMessage") return typeof input.to === "string" && (input.to === c.agent || this.consultNames.has(input.to));
    if (name !== "Agent" && name !== "Task") return false;
    const type = typeof input.subagent_type === "string" ? input.subagent_type : "";
    if (type === c.agent) return true;
    // Модель, названная в вызове, — главнее модели из описания субагента (так решает Claude Code)
    if (typeof input.model === "string" && input.model.trim()) return c.above(input.model.trim());
    // Список моделей субагентов не получен — тип без названной модели считается обычным (заметка в ленте об этом есть)
    const own = type ? this.agentModels.get(type) : undefined;
    return !!own && own !== "inherit" && c.above(own);
  }

  /** Отказ консультации со словами (потолок, выключено, лимит старшей модели) или null — можно. Карточки нет: работа идёт дальше. */
  private consultRefusal(): string | null {
    const c = this.init.consult!;
    const cap = c.cap();
    const after = "Реши сам на своей модели, а сомнение и что хотел спросить запиши в отчёт ведущему.";
    if (cap <= 0) return `Ядро Jarvis: консультант старшей модели выключен владельцем. ${after}`;
    if (this.consults.used >= cap) return `Ядро Jarvis: консультации старшей модели по этой задаче исчерпаны (${this.consults.used} из ${cap}). ${after}`;
    const no = c.problem();
    return no ? `Ядро Jarvis: старшая модель сейчас недоступна — ${no}. ${after}` : null;
  }

  /**
   * Консультация прошла перехват: место в счёте занято сразу (иначе два зова подряд прошли бы мимо потолка), а засчитана
   * и видна в ленте она, когда вызов состоялся (перехват после инструмента). Не состоявшийся к концу хода — место
   * возвращается (приёмка 06.12).
   */
  private reserveConsult(toolUseId: string, input: Record<string, unknown>) {
    this.consults.used++;
    this.consultPending.add(toolUseId);
    if (typeof input.name === "string" && input.name.trim() && input.subagent_type === this.init.consult?.agent) this.consultNames.add(input.name.trim());
  }

  /** Вызов консультации состоялся: заметка в ленте и строка для отчёта ведущему. */
  private consultDone(toolUseId: string) {
    if (!this.consultPending.delete(toolUseId)) return;
    this.consultTurn.used++;
    this.note(`Консультация старшей модели · ${this.consults.used} из ${this.init.consult!.cap()} за задачу`, "plain");
    this.deps.emit("runs", null);
  }

  /** Конец хода: несостоявшиеся консультации (вызов отклонил Claude Code или ход оборвался) счёт не занимают. */
  private consultUnreserve() {
    this.consults.used = Math.max(0, this.consults.used - this.consultPending.size);
    this.consultPending.clear();
  }

  /** Отказ консультации — заметка владельцу в ленте: что случилось и что дальше. Причина — из отказа перехвата. */
  private consultDenied(reason: string) {
    const why = reason
      .replace(/^Ядро Jarvis:\s*/, "")
      .replace(/\.\s*Реши сам[\s\S]*$/, "")
      .replace(/^(старшая модель сейчас недоступна — |консультант старшей модели )/, "")
      .trim();
    this.note(`Консультант старшей модели недоступен: ${why}. Исполнитель решает сам`, "amber");
  }

  /**
   * Расход моделей выше рабочего уровня по итогу хода: modelUsage накопительный за процесс, поэтому считается разница с
   * прошлым итогом; итог меньше прошлого (новый процесс без итогов транскрипта, /clear) — весь итог. Строка в ленте —
   * на каждый ход, где старшая модель тратилась, в том числе мимо консультанта (Workflow, продолжение субагента).
   */
  private measureTop(usage: unknown) {
    const c = this.init.consult;
    if (!c || !usage || typeof usage !== "object") return;
    for (const [model, raw] of Object.entries(usage as Record<string, Record<string, unknown>>)) {
      if (!c.above(model) || !raw || typeof raw !== "object") continue;
      const n = (k: string) => (typeof raw[k] === "number" && Number.isFinite(raw[k] as number) ? (raw[k] as number) : 0);
      const now: UsageTotals = { input: n("inputTokens") + n("cacheCreationInputTokens"), cached: n("cacheReadInputTokens"), output: n("outputTokens") };
      const was = this.consults.seen[model];
      const grew = was && now.input >= was.input && now.cached >= was.cached && now.output >= was.output;
      const d: UsageTotals = grew ? { input: now.input - was.input, cached: now.cached - was.cached, output: now.output - was.output } : now;
      this.consults.seen[model] = now;
      if (!d.input && !d.cached && !d.output) continue;
      this.consultTurn.input += d.input;
      this.consultTurn.cached += d.cached;
      this.consultTurn.output += d.output;
      this.note(`Расход ${c.label(model)} за ход, токенов: вход ${tokens(d.input)}, из кэша ${tokens(d.cached)}, выход ${tokens(d.output)}`, "plain");
    }
  }

  /**
   * Строка ядра для отчёта ведущему: консультации и расход старшей модели с прошлого отчёта; null — их не было.
   * Счёт с прошлого отчёта обнуляется.
   */
  takeConsultLine(): string | null {
    const t = this.consultTurn;
    this.consultTurn = { used: 0, input: 0, cached: 0, output: 0 };
    if (!t.used && !t.input && !t.cached && !t.output) return null;
    const cap = this.init.consult?.cap() ?? 0;
    const spent = t.input || t.cached || t.output ? `; расход старшей модели, токенов: вход ${tokens(t.input)}, из кэша ${tokens(t.cached)}, выход ${tokens(t.output)}` : "";
    return `консультаций старшей модели в этом ходе: ${t.used}, по задаче ${this.consults.used} из ${cap}${spent}`;
  }

  /**
   * Отметка состояния журнала, посчитанная без ленты: ленту представляет rev, он растёт с каждым её событием. Бегущих
   * счётчиков в отметке нет: с ними журнал ждущего запуска менялся бы от одних часов. Набор ключей хранилища есть —
   * с новым ключом журнал надо замаскировать заново.
   */
  private journalMark() {
    return JSON.stringify([vaultStamp(), this.rev, this.items.length, this.stableView(), this.journalRest(), this.meter.settled()]);
  }

  /**
   * Записать журнал запуска, если он изменился с прошлой записи. Ядро зовёт save у всех запусков на любое событие любого
   * из них (шаг исполнителя, карточка), поэтому «ничего не изменилось» узнаётся по отметке, до сборки и маскировки ленты.
   */
  save(runsDir?: string, required = false) {
    const mark = this.journalMark();
    if (mark === this.savedMark) return;
    const text = JSON.stringify(maskDeep(this.snapshot()));
    const file = path.join(journalDir(this.kind === "jarvis" && this.lead !== SENIOR, runsDir), `${this.id}.json`);
    try {
      writeAtomic(file, text);
      this.savedMark = mark;
      if (this.saveError !== null) {
        this.saveError = null;
        this.deps.onSave?.(this);
      }
    } catch (e) {
      // Ядро не падает: правда о ходе — в транскрипте программы, а журнал запишется следующей попыткой (отметка не сдвинута).
      // Но молча не теряется: строка в консоли ядра на каждый новый вид сбоя, а не на каждую попытку
      const why = (e as NodeJS.ErrnoException).code ?? (e as Error).name;
      if (why !== this.saveError) {
        console.error(`[run] журнал запуска ${this.id} не записан (${file}): ${why}`);
        this.saveError = why;
        this.deps.onSave?.(this);
      }
      if (required) throw fail("Не удалось сохранить журнал запуска. Освободи место или проверь права на папку журналов.", 500);
    }
  }
}

type Step = Extract<RunItem, { k: "tool" }>;
/** Шаг, который ещё идёт сам или чья задача (субагент, фоновая команда) ещё идёт. */
const stepOpen = (it: Step) => it.status === "run" || it.task?.state === "run";
const flowOpen = (it: Step) => it.task?.kind === "workflow" && it.task.state === "run";
/** Шаг после снятия процесса: ответа уже не будет. */
const stepCut = (it: Step, now?: number): Step => ({ ...it, ...(it.status === "run" ? { status: "cut" as const } : {}), ...(it.task?.state === "run" ? { task: taskCut(it.task, now) } : {}) });

/** Причина отказа модели для ленты: категория, если программа её назвала. */
const REFUSAL: Record<string, string> = { cyber: "кибербезопасность", bio: "биология" };
const refusalWords = (category: unknown) => (typeof category === "string" && category ? ` (${REFUSAL[category] ?? redact(category).slice(0, 40)})` : "");

/** Ключ мыслей сообщения в streamed и consumed: тексты и мысли одного сообщения считаются раздельно. */
const thinkKey = (msgId: string) => `${msgId}#think`;

/** Повтор запроса к модели словами: «повтор 3 из 10, жду 40 с»; ожидание сброса лимита — со временем. */
export function retryWords(m: Record<string, any>): string {
  const reset = Number(m.usage_limit?.resets_at);
  if (reset > 0) return `лимит подписки исчерпан, жду сброса в ${new Date(reset * 1000).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
  const s = Math.round((Number(m.retry_delay_ms) || 0) / 1000);
  const wait = s < 1 ? "" : `, жду ${s < 90 ? `${s} с` : `${Math.round(s / 60)} мин`}`;
  return `${m.no_response ? "сервер модели молчит" : m.error_status ? `сервер модели ответил ошибкой ${m.error_status}` : "нет связи с сервером модели"}: повтор ${Number(m.attempt) || 1} из ${Number(m.max_retries) || 1}${wait}`;
}

/** Число токенов словами для ленты: «820», «41 тыс.», «1,2 млн». */
export function tokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${Math.round(n / 1000)} тыс.`;
  return `${(Math.round(n / 1e5) / 10).toString().replace(".", ",")} млн`;
}

/**
 * На каком ходу из лимита исполнитель получает подсказку: за пятую часть лимита до конца, но не меньше чем за пять ходов.
 * У работы с правками (300) это 240-й ход, у плана (70) — 56-й, у разведки (50) — 40-й.
 */
export function turnHintAt(maxTurns: number): number {
  return Math.max(1, maxTurns - Math.max(5, Math.round(maxTurns * 0.2)));
}

/**
 * Строка рамки исполнителя о пределе шагов — с первого хода (правка 10.12 по статье Anthropic о рамках агентов: модель
 * с заниженным или невидимым запасом сворачивает работу раньше; до правки исполнитель узнавал о пределе на подсказке,
 * за пятую часть до конца). Режимы — те же, что у подсказки (turnHintText): goOn — ядро на пределе продолжит само.
 */
export function budgetText(maxTurns: number, mode: "read" | "work" | "goOn"): string {
  const left = maxTurns - turnHintAt(maxTurns);
  const head = `Предел хода — ${maxTurns} шагов (шаг — ответ с вызовом инструмента).`;
  if (mode === "goOn")
    return `${head} Это не потолок задачи: на пределе ядро Jarvis само продолжит тебя в этой же сессии, поэтому объём работы под предел не подгоняй и раньше времени её не сворачивай. За ${left} шагов до предела ядро напомнит сохранить начатое коммитом.`;
  if (mode === "read")
    return `${head} У роли без правок это потолок расхода на чтение: на пределе ядро ход не продолжит, а попросит короткий отчёт без инструментов. За ${left} шагов до предела оно напомнит; итог по найденному дай до предела.`;
  return `${head} На пределе ядро ход не продолжит, а попросит короткий отчёт без инструментов. За ${left} шагов до предела оно напомнит: к этому моменту держи сделанное сохранённым.`;
}

/** Сколько идёт запуск, словами для сообщений ядра модели: «47 мин», «2 ч 5 мин». Меньше минуты — пусто: сигнала в этом нет. */
export function elapsedText(ms: number): string {
  const min = Math.floor(ms / 60e3);
  if (min < 1) return "";
  return min < 60 ? `${min} мин` : `${Math.floor(min / 60)} ч ${min % 60} мин`;
}

/**
 * Текст подсказки у предела шагов. read — разведка и план: коммитить им нечего, нужен только отчёт. work — исполнитель
 * с правками, которого ядро на обрыве не продолжит: довести и отчитаться. goOn — ядро продолжит само: сохранить точку и
 * работать дальше. Замер 29.11–05.12: прежний текст «дай итоговый отчёт» сам останавливал ход на 121–145-м шаге из 150
 * у 54 исполнителей, и автопродолжению нечего было ловить.
 */
export function turnHintText(done: number, maxTurns: number, mode: "read" | "work" | "goOn", elapsed = ""): string {
  const spent = elapsed ? ` (запуск идёт ${elapsed})` : "";
  if (mode === "goOn")
    return `Ядро Jarvis: в этом ходе сделано ${done} шагов из ${maxTurns}${spent}. Это не сигнал заканчивать: после ${maxTurns}-го шага ядро само продолжит тебя в этой же сессии. Сохрани начатое коммитом-точкой в рабочую ветку, если бриф не запрещает коммит, и продолжай задачу; долгую фоновую команду сейчас не начинай — на пределе процесс перезапустится и она остановится. Итоговый отчёт — только когда задача закончена или упёрлась в решение владельца.`;
  const head = `Ядро Jarvis: в этом ходе сделано ${done} шагов из ${maxTurns}${spent}, после ${maxTurns}-го ход оборвётся без итога.`;
  return mode === "read"
    ? `${head} Заканчивай изучение и дай итоговый отчёт по тому, что уже найдено; чего не успел — назови в отчёте.`
    : `${head} Новую фазу не начинай. Доведи начатое до рабочего состояния, сохрани сделанное коммитом в рабочую ветку (если бриф не запрещает коммит) и дай итоговый отчёт: что готово, что осталось. Остальное продолжат следующим сообщением.`;
}

/** Причина, по которой ход не состоялся из-за вложений или размера запроса, — словами и с действием. null — причина другая. */
export function turnTrouble(reason: unknown, kind: RunKind): string | null {
  const fresh = kind === "jarvis" ? "сделай пересменку (кнопка контекста в шапке разговора)" : "начни новую сессию";
  if (reason === "image_error") return `Программа не смогла обработать изображение из этого разговора. Приложи его заново как PNG или JPEG; если ошибка повторится — ${fresh}.`;
  if (reason === "prompt_too_long") return `Разговор вместе с вложениями не помещается в запрос: ${fresh}. Вложения останутся в истории, нужное приложи снова.`;
  return null;
}

/**
 * Ход кончился ошибкой запроса к модели, а не ответом: итог приходит с пометкой «успех», но с признаком ошибки и текстом
 * «API Error: …» на месте ответа. heard — тот же текст, если Claude Code прислал его репликой, kind — её вид ошибки.
 * again — сбой на стороне сервера (перегрузка 529, ошибка 5xx) или обрыв связи: такой ход ядро один раз повторяет само.
 * Отказ в запросе (4xx: вход, лимит, негодный запрос) повтор не исправит. known — виноват сервер модели или связь: это
 * видно по ошибке или так её назвал адаптер (net). Иначе причина ядру неизвестна, и сервер в ней не обвиняют: 28.12 так
 * назвали отказ OpenAI по правилам и сообщение, которое не приняла сама программа Gemini. null — запрос прошёл.
 */
export function apiTrouble(r: Record<string, unknown>, heard: string | null = null, kind: string | null = null, net = false): { why: string; known: boolean; again: boolean } | null {
  if (heard === null && !(r.is_error === true && (!r.subtype || r.subtype === "success"))) return null;
  const said = (heard ?? (typeof r.result === "string" ? r.result : "")).replace(/\s+/g, " ").trim();
  const status = typeof r.api_error_status === "number" ? r.api_error_status : Number(/\bAPI Error:? (\d{3})\b/.exec(said)?.[1] ?? 0) || null;
  const overloaded = status === 529 || (!status && kind === "overloaded") || /overloaded/i.test(said);
  const server = !overloaded && (status ? status >= 500 : kind === "server_error" || /internal server error/i.test(said));
  const network = !overloaded && !server && !status && NETWORK.test(said);
  const code = status ? ` (${status})` : "";
  const again = overloaded || server || network;
  return {
    why: overloaded ? `сервер модели перегружен${code}`
      : server ? `сервер модели ответил ошибкой${code}`
      : network ? "оборвалась связь с сервером модели"
      : net ? `сбой сервера модели или связи с ним${code}`
      : status ? `сервер модели отклонил запрос${code}`
      : said ? "программа вернула ошибку, причину ядро не распознало" : "программа вернула ошибку без объяснения",
    known: again || net, again,
  };
}

/** Ответ программы о сбое одной строкой: без ключей и без приставки «API Error», с которой его шлют адаптеры. */
const programWords = (s: string) => redact(s).replace(/\s+/g, " ").trim().replace(/^API Error:\s*/i, "").slice(0, 800);

/** Обрыв связи словами Claude Code и Node: ответа сервера не было, поэтому нет и кода. */
const NETWORK = /connection (?:error|reset|closed|refused|lost|dropped)|unable to connect|network (?:error|connection)|socket hang up|fetch failed|premature close|stream (?:ended|disconnected|closed)|timed? ?out|\b(?:ECONN\w+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH)\b/i;

/**
 * Действия хода, которые Claude Code не выполнил, потому что проверка режима auto не сработала: словами или null. Итог
 * такого хода помечен ошибкой, но текст в нём — ответ модели, а не сбой запроса к ней.
 */
export function uncheckedTrouble(r: Record<string, unknown>): string | null {
  const list = (Array.isArray(r.permission_denials) ? r.permission_denials : []).filter((d) => d?.auto_mode_unchecked);
  if (r.is_error !== true || !list.length || typeof r.api_error_status === "number") return null;
  const names = [...new Set(list.map((d) => shortTool(String(d.tool_name ?? "?"))))].join(", ");
  return `проверка безопасности режима auto у Claude Code недоступна, не выполнено действий: ${list.length} (${names})`;
}

/** Сжать текст до лимита, вырезав середину: начало и хвост остаются, обрезка идёт по границам слов. gap — что стоит на месте середины. */
export function squeeze(s: string, max: number, gap = "\n[… середина сокращена …]\n"): string {
  if (s.length <= max) return s;
  const half = Math.max(0, Math.floor((max - gap.length) / 2));
  return s.slice(0, half).replace(/\s+\S*$/, "") + gap + s.slice(s.length - half).replace(/^\S*\s+/, "");
}

