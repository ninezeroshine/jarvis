// Запуски Claude Code из панели через Agent SDK: разговор с Джарвисом и рабочие сессии в проектах.
// Неизменённый Claude Code из SDK, вход подпиской (ключи API вычищены из окружения, предохранитель
// по apiKeySource). Опасное (жёсткий список и правила ядра в commands.ts) проходит через canUseTool и ждёт клика владельца в панели.
import fs from "node:fs";
import path from "node:path";
import type { WriteGuard } from "./claim.ts";
import { WorkReview } from "./work-result.ts";
import { TaskMeter } from "./task-usage.ts";
import { randomUUID } from "node:crypto";
import { guardedMessage } from "./admission.ts";
import type { HookCallback, PermissionResult, SDKUserMessage, Options } from "@anthropic-ai/claude-agent-sdk";
import { LIMITS, PDF_PENDING, sizeText, type ContentBlock, type FileRef } from "./attachments.ts";
import { AGENT_BROWSER, BROWSER_NOTE, browserLine, browserVerdict, corePage, isBrowserTool, NO_PAGES, pageOf, pagesFrom, withBlocklist, type BrowserVerdict, type Pages } from "./browser.ts";
import type { McpConfig } from "./mcp.ts";
import { withoutSkills } from "./skills.ts";
import type { Access } from "./access.ts";
import { DEPLOY_RULE } from "./commands.ts";
import { coreToolsOf } from "./engines/coretools.ts";
import { signInText } from "./engines/signin.ts";
import type { EngineEvent, EngineQuery, EngineSession } from "./engines/types.ts";
import type { QuotaSignal } from "./quota.ts";
import { cleanEnv } from "./env.ts";
import { writeAtomic } from "./files.ts";
import { contextOf } from "./history.ts";
import { SENIOR } from "./lead.ts";
import type { DeliveryEvent } from "./engines/types.ts";
import { journalDir, lostMemory } from "./paths.ts";
import { categoryOf, decide, deletionFuse, overDeny, PLAN_ACCEPTED, preGate, shortTool, toolTarget, type Grant, type PolicyFacts } from "./policy.ts";
import { maskDeep, maskVault, redact, vaultStamp } from "./redact.ts";
import { BRAKE_MAX_MS } from "./resources.ts";
import { rightsOf } from "./roles.ts";
import { validEffort, type Effort } from "./effort.ts";
import { fail } from "./errors.ts";
import { dropLinks } from "./owned.ts";
import type { TaskState } from "./task-state.ts";
import type {
  AskQuestion, Author, CutPlan, Decision, Mode, Model, RunInit, RunItem, RunKind, RunStatus, RunView, SeenOrigin,
  SoftStop, SpecRef, TurnCut, UsageTotals, WorkerRole,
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
  /** Название программы, которая ведёт модель запуска («Claude Code», «ChatGPT (Codex)»), для строк ленты; нет — «программа». */
  program?: (model: string) => string | null;
  /** Окно контекста модели из списка моделей её программы, токенов; null — программа его ещё не назвала. */
  windowOf?: (model: string) => number | null;
  /** Подписка этой программы, как её зовёт человек («Claude», «ChatGPT»): в неё просит войти отказ по ключу API. */
  subscription?: (model: string) => string | null;
  nativePdf?: (model: string) => boolean;
  writeGuard?: WriteGuard;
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
const mins = (ms: number) => Math.max(1, Math.round(ms / 60e3));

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
/** Сообщение, которым ядро повторяет ход после перегрузки сервера модели: задача уже лежит в истории сессии. */
const RETRY_PROMPT =
  "Это повтор от ядра Jarvis, а не новое поручение: прошлый ход оборвался, потому что сервер модели был перегружен (ошибка 529). " +
  "Продолжи с того места, где остановился. Если на последнее сообщение ты ещё не ответил и работу не начал — выполни его.";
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

/** Очередь входящих сообщений: async-итератор держит процесс живым между ходами. */
class Inbox {
  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  push(m: SDKUserMessage) {
    this.queue.push(m);
    this.wake?.();
  }
  close() {
    this.closed = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      while (this.queue.length) yield this.queue.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

const ownerSaid = (by: Author) => by === "owner" || by === "composed";

/** Сообщение, отданное процессу посреди хода: пока модель его не увидела, снятие процесса его потеряло бы. */
interface Unread {
  by: Author;
  text: string;
  files: string[];
  /** Шаг, после которого программа берёт сообщение из очереди, уже кончился: следующий ответ модели его видел. */
  due: boolean;
}

interface Pending {
  itemId: string;
  /** Инструмент вызова: при переключении уровня допуска открытая карточка проводится через политику заново (recheck). Нет — вопрос или план. */
  name?: string;
  input: Record<string, unknown>;
  resolve: (r: PermissionResult) => void;
  /** Что клик «до конца запуска» по этой карточке разрешит: программы деплоя или сайт для загрузки файлов. Нет поля — такого клика у карточки нет. */
  grant?: Grant[];
  /** Проверка режима auto для вызова не сработала (autoModeUnchecked): карточку закрывает только клик. */
  unchecked?: true;
}

const grantKey = (g: Grant) => `${g.rule}\n${g.tool}`;
/** Разрешение словами — для заметок в ленте запуска. */
const grantText = (g: Grant) => {
  const cat = categoryOf(g.rule);
  return cat ? cat.what : `деплой через ${g.tool}`;
};

export class Run {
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
  effort: Effort | null;
  private appliedEffort: Effort | null = null;
  mode: Mode;
  /** Запуск без единого сообщения свободен, а не «запускается»: процесс поднимает первый send. */
  status: RunStatus = "idle";
  readonly createdAt = Date.now();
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

  private inbox = new Inbox();
  private readonly finishedResults = new Set<string>();
  transportLost = false;
  submittedReport?: string;
  private q: EngineSession | null = null;
  private pending = new Map<string, Pending>();
  /**
   * Утверждённый план, который ждёт свободной папки проекта (core/claim.ts): карточка остаётся в pending, процесс ждёт
   * ответа на ExitPlanMode, режим plan. Снимает его releasePlan — Control, когда папка освободилась, или «Запустить
   * всё равно». Только в памяти: после перезапуска ядра процесса нет, карточка истекает (expire в core/control.ts).
   */
  planHeld: { itemId: string; mode: Mode } | null = null;
  /**
   * Разрешения владельца «до конца запуска»: деплой через программу и загрузка файлов на сайт. Живут только в памяти
   * и только пока идёт ход: итог хода, остановка, падение процесса и перезапуск ядра их снимают. В журнал запуска и в restore не попадают.
   */
  private grants = new Map<string, Grant>();
  /** Сообщения идущего хода, которые модель ещё не видела (Unread). */
  private unread: Unread[] = [];
  /** Процесс снят раньше, чем модель увидела дописанное к ходу: оно уйдёт со следующим сообщением. Для отчёта ведущему. */
  unreadLeft = false;
  private streamed = new Map<string, string[]>(); // message id → id элементов текста из потока
  private consumed = new Map<string, number>();
  private streamItem: { id: string; msgId: string } | null = null;
  private flushTimers = new Map<string, NodeJS.Timeout>();
  private curMsgId = "";
  private alive = false;
  /** Последнее уведомление о фоновой задаче: причина хода, который Claude Code начнёт сам. */
  private wake: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  /** Текст ошибки запроса к модели, который Claude Code прислал вместо реплики: его разбирает итог хода. */
  private apiError: string | null = null;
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
  /** Что предохранитель ссылок снял перед удалением: модель узнаёт это с ответом инструмента (turnHook). */
  private unlinked: string | null = null;
  /** Карточки, которые закрыл уровень допуска при переключении (recheck), а не клик владельца. */
  private readonly byLevel = new Set<string>();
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
  private bgNoticed = new Set<string>();
  /** В идущем ходе уже была реплика основного разговора: уведомление посреди хода Claude Code может отдать этому же ходу. */
  private inTurn = false;
  /**
   * Ход кончился при живой фоновой команде: запуск ждёт хода по её уведомлению (`limit` — потолок, `grace` — команд
   * не осталось, а нового хода ещё нет). null — не ждёт.
   */
  private bgHold: { what: string; limit: NodeJS.Timeout; grace: NodeJS.Timeout | null } | null = null;
  /**
   * Тексты ходов, кончившихся в ожидании фоновой команды или будильника: Джарвис их не получал, они уходят началом
   * следующего отчёта. last — id последней реплики хода: если нового хода не было, второй раз она в отчёт не идёт.
   */
  private heldReplies: { text: string; last: string | null }[] = [];
  /** Чем кончилось ожидание фоновой команды без нового хода — для пометки в отчёте. Сбрасывается следующим итогом хода. */
  bgLeft: { kind: "limit" | "quiet" | "owner"; what: string; min: number } | null = null;
  /**
   * Команды, которые сейчас держит тормоз памяти: остановка и снятие процесса отпускают их сразу, пауза — отказом со
   * своим текстом (why).
   */
  private brakeStops = new Set<(why?: string) => void>();
  /** Текст паузы ядра: тяжёлая команда запуска на паузе получает его отказом сразу. */
  private pauseWhy: string | null = null;
  /** Заметка «ждёт памяти» в этом ходе уже есть. */
  private brakeNoted = false;
  /** О чём по браузеру лента уже сказала: чтобы не повторять заметку на каждый отклонённый вызов. */
  private browserNoted = { core: false, tab: false };
  /** Только для текущего входа. Для следующего хода новое решение принимает Control. */
  admissionCheck?: (pct?: number) => string | null;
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
    this.effort = init.effort ?? null;
    this.mode = init.mode;
    this.sessionId = init.resume ?? null;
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
    return {
      id: this.id, kind: this.kind, title: this.title, cwd: this.cwd, projectId: this.projectId, parentRunId: this.parentRunId, lead: this.lead, role: this.role,
      ...(this.kind === "worker" ? { taskId: this.taskId, requirementVersion: this.requirementVersion } : {}),
      model: this.model, effort: this.effort, ...(this.appliedEffort ? { appliedEffort: this.appliedEffort } : {}), mode: this.mode, status: this.status, createdAt: this.createdAt, updatedAt: this.updatedAt, sessionId: this.sessionId,
      ...(this.writeFiles.length ? { writeFiles: this.writeFiles } : {}),
      ctx: this.ctx, ...this.windowView(), output: this.output, pending: this.pending.size, waitingFor: this.pendingSummary(true), suggestion: this.suggestion, doing: this.doing, error: this.error,
      grants: [...this.grants.values()],
      access: this.access,
      ...(this.init.own ? { own: true as const } : {}),
      browser: !!this.init.browser,
      ...(this.init.mcp ? { mcp: this.init.mcp } : {}),
      survey: this.openSurvey(),
      ...(this.consults.used || Object.keys(this.consults.seen).length ? { consults: { used: this.consults.used, seen: { ...this.consults.seen } } } : {}),
      ...(this.softStop ? { softStop: { ...this.softStop } } : {}),
    };
  }

  /** Обрыв последнего хода словами. Не вошла в подписку — просьба самой программы: она говорит, что делать, а «ход оборвался» — нет. */
  cutWords(): string {
    const c = this.turnCut;
    return c?.kind === "auth" ? c.why : `Ход оборвался: ${c?.why ?? "причина неизвестна"}`;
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
      if (it.k === "user") break;
      if (it.k === "tool") tools.unshift(it);
    }
    if (!tools.length) return "";
    const changed = [...new Set(tools.filter((t) => /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(t.name) && t.status === "ok" && t.target).map((t) => t.target))];
    const last = tools.slice(-8).map((t) => `- ${shortTool(t.name)}${t.target ? ` · ${t.target.slice(0, 100)}` : ""}${t.status === "err" ? " (ошибка)" : ""}`);
    return [
      `Исполнитель не написал ни строки отчёта. Сводка ядра по ленте: шагов ${tools.length}${changed.length ? `, менялись файлы: ${changed.slice(0, 12).join(", ")}` : ", файлы не менялись"}.`,
      `Последние шаги:\n${last.join("\n")}`,
    ].join("\n");
  }

  /** Реплики модели в последнем ходе (очищенные от секретов), по порядку. Граница хода — как у lastReplyText. */
  private turnReplies(): string[] {
    let i = this.items.length - 1;
    while (i >= 0 && this.items[i]!.k !== "text" && this.items[i]!.k !== "user" && this.items[i]!.k !== "result" && this.items[i]!.k !== "tool") i--;
    if (i >= 0 && this.items[i]!.k === "result") i--;
    const out: string[] = [];
    for (; i >= 0; i--) {
      const it = this.items[i]!;
      if (it.k === "user" || it.k === "result") break;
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

  // ---------- элементы ленты ----------

  private upsert(item: RunItem, opts: { quiet?: boolean } = {}) {
    const i = this.items.findIndex((x) => x.id === item.id);
    if (i === -1) {
      this.items.push(item);
      if (this.items.length > MAX_ITEMS) this.items.splice(0, this.items.length - MAX_ITEMS);
    } else this.items[i] = item;
    this.updatedAt = Date.now();
    if (!opts.quiet) this.emitItem(item);
  }

  private emitItem(item: RunItem) {
    this.rev++;
    this.deps.emit("run-item", { runId: this.id, rev: this.rev, item });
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
    this.meter.transition(s);
    this.status = s;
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
  send(by: Author, text: string, files: string[] = [], alsoShown: string[] = [], shown?: string, attempt?: string) {
    this.say(shown ?? text, files, alsoShown, shown !== undefined && shown !== text ? text : undefined);
    this.keep(by, text, files);
    if (this.status !== "queued") this.deliver(attempt);
  }

  /** Дописать текст к тому, что модель ещё не видела. Смешанный текст человеком не помечается. */
  private keep(by: Author, text: string, files: string[]) {
    if (this.held === null) this.heldBy = by;
    else if (by !== this.heldBy) this.heldBy = ownerSaid(by) && ownerSaid(this.heldBy) ? "composed" : "lead";
    this.held = joinText(this.held, text);
    this.heldFiles.push(...files);
  }

  /**
   * Реплика владельца в ленте. files уйдут модели блоками; alsoShown — файлы, которые ядро уже положило копией
   * в папку проекта: модель получает их путём в тексте, а в ленте они видны рядом с остальными.
   */
  private say(text: string, files: string[], alsoShown: string[], full?: string) {
    const all = [...files, ...alsoShown];
    const refs = all.length ? (this.deps.attachments?.refs(all) ?? []) : [];
    if (all.length) this.deps.attachments?.markSent(all, this.id);
    for (const ref of refs) this.attachmentIds.add(ref.id);
    this.upsert({ k: "user", id: randomUUID(), t: Date.now(), text, ...(refs.length ? { files: refs } : {}), ...(full ? { full: maskVault(full).slice(0, USER_FULL_MAX) } : {}) });
  }

  /**
   * Поставить запуск ждать старта: сообщение видно в ленте, процесс не поднимается, пока ядро не вызовет release()
   * (pumpQueue зовёт его сразу, если запуск ничто не держит). Сообщение дописывается к тому, что модель ещё не видела;
   * время постановки у уже ждущего запуска сохраняется.
   */
  hold(by: Author, text: string, files: string[] = [], alsoShown: string[] = [], shown?: string) {
    this.clearRetry();
    this.say(shown ?? text, files, alsoShown);
    if (this.status !== "queued") this.deps.writeGuard?.begin(this);
    this.keep(by, text, files);
    if (this.status !== "queued") this.queuedAt = Date.now();
    this.setStatus("queued");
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
    this.deliver();
  }

  /** Отдать модели отложенный текст (held) с его вложениями. Отказ по вложению текст не теряет: он уйдёт следующим сообщением. */
  private deliver(attempt?: string) {
    const problem = this.filesProblem(this.heldFiles);
    if (problem) {
      // Негодное вложение или лишний объём следующую попытку не держат: их приложат заново. PDF, чьи страницы ещё готовятся, остаётся
      const each = this.heldFiles.map((id) => ({ id, why: this.filesProblem([id]) }));
      this.heldFiles = each.some((x) => x.why) ? each.filter((x) => !x.why || x.why === PDF_PENDING).map((x) => x.id) : [];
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
    this.held = null;
    this.heldFiles = [];
    // Новое сообщение — новая работа: отметка мягкой остановки снята (саму просьбу об остановке ядро ставит после отправки)
    this.softStop = null;
    // Запуску написали (владелец или Джарвис): счёт автопродолжений начинается заново, просьба об отчёте снята —
    // ход начинает это сообщение, инструменты в нём открыты
    this.resumes = 0;
    this.wrapping = null;
    // Новое сообщение ведущего или владельца — новая задача: счёт консультаций начинается заново (решение владельца 06.12).
    // Автопродолжение после предела шагов идёт sendSystem и счёт не сбрасывает
    this.consults.used = 0;
    this.post(by, text, files, attempt);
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
    return files;
  }

  private filesProblem(files: string[]): string | null {
    return files.length ? (this.deps.attachments?.documentProblem?.(files, this.deps.nativePdf?.(this.model) ?? true) ?? null) : null;
  }

  /** Отдать процессу сообщение вместе со строками ядра (carry); процесса нет — поднять. */
  private post(by: Author, text: string, files: string[], attempt?: string) {
    // Ход уже идёт: модель увидит сообщение после текущего шага, а до него процесс могут снять (keepUnread)
    if (by !== "system" && this.alive && !this.bgHold && (this.isActive || this.inTurn)) this.unread.push({ by, text, files, due: false });
    this.unreadLeft = false;
    this.clearIdle();
    this.clearRetry();
    // Сообщение ждущему фоновую команду начинает новый ход сразу: ожидание снято, команда идёт дальше
    this.clearBgHold();
    this.inTurn = true;
    const pure = !this.carry.length;
    const body = pure ? text : `${this.carry.map((c) => `(${c})`).join("\n")}\n\n${text}`;
    this.carry = [];
    this.suggestion = null;
    const nativePdf = this.deps.nativePdf?.(this.model) ?? true;
    // Сообщение без вложений уходит строкой, как раньше; с вложениями — блоками, собранными сейчас, а не при постановке в очередь.
    const made = files.length && this.deps.attachments ? this.deps.attachments.compose(body, files, { tool: this.kind === "jarvis", nativePdf }) : { content: body, mediaBytes: 0 };
    if (!this.alive) this.start();
    const message = { type: "user", message: { role: "user", content: made.content }, parent_tool_use_id: null, ...this.stamp(by, pure), ...(attempt ? { uuid: attempt } : {}) } as SDKUserMessage;
    this.inbox.push(guardedMessage(message, this.admissionCheck));
    if (attempt) this.submittedReport = attempt;
    // Сообщение запуску, который стоит на карточке, карточку не закрывает: он по-прежнему ждёт клика, а сообщение увидит после него.
    this.setStatus(this.pending.size ? "waiting" : "working");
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
    const list = this.unread.splice(0);
    if (!list.length) return;
    this.unreadLeft = true;
    for (const u of list) {
      const ids = this.kind === "jarvis" && u.files.length ? `\nВложения этого сообщения: ${u.files.join(", ")}` : "";
      this.carry.push(`Сообщение ${ownerSaid(u.by) ? "владельца" : "ведущего"}, дописанное к прошлому ходу: процесс закрылся раньше, чем ты его прочитал, или сразу после. Если ты его ещё не учёл, учти сейчас:\n${u.text}${ids}`);
      if (this.kind === "worker") this.heldFiles.push(...u.files);
    }
    this.note("Процесс закрылся, и дописанное к ходу сообщение агент мог не прочитать: ядро отдаст его вместе со следующим.", "amber");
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
  lastReplyText(maxLen: number): string {
    const said = (it: RunItem): it is Extract<RunItem, { k: "text" }> => it.k === "text" && !it.inserted;
    const turnEdge = (it: RunItem) => it.k === "user" || it.k === "result";
    const step = (it: RunItem) => it.k === "tool" || it.k === "ask" || it.k === "plan";
    let i = this.items.length - 1;
    // result только что закрытого хода и всё, что ядро положило после него, к ответу не относятся
    while (i >= 0 && !said(this.items[i]!) && !step(this.items[i]!) && !turnEdge(this.items[i]!)) i--;
    if (i >= 0 && this.items[i]!.k === "result") i--;
    const parts: string[] = [];
    let len = 0;
    for (; i >= 0; i--) {
      const it = this.items[i]!;
      if (turnEdge(it) || (step(it) && len >= MIN_FINAL)) break;
      if (!said(it)) continue;
      const t = redact(it.text.trim());
      if (!t) continue;
      if (parts.length && len + t.length + 2 > maxLen) break;
      parts.unshift(t);
      len += t.length + 2;
    }
    return squeeze(parts.join("\n\n"), maxLen);
  }

  /**
   * Краткое описание открытого запроса, на котором стоит сессия (если статус waiting). brief — только заголовок
   * карточки: в нём стоит причина, а текста команды, вопроса и плана нет. Так карточка названа в уведомлении вне вкладки.
   */
  pendingSummary(brief = false): string | null {
    for (const itemId of this.pending.keys()) {
      const it = this.items.find((x) => x.id === itemId);
      if (!it) continue;
      if (it.k === "permission") return brief ? redact(it.title).replace(/\s+/g, " ").slice(0, 90) : `разрешение: ${it.title}${it.detail ? ` — ${it.detail.split("\n")[0]!.slice(0, 100)}` : ""}`;
      if (it.k === "plan" && it.held) return brief ? "утверждённый план ждёт свободной папки" : "утверждённый план ждёт, пока в папке проекта закончит исполнитель другого ведущего";
      if (it.k === "plan") return brief ? "план ждёт утверждения" : `утверждение плана (${it.plan.split("\n").length} строк)`;
      if (it.k === "ask") return brief ? "вопрос к тебе" : `вопрос: ${it.questions[0]?.question?.slice(0, 120) ?? "уточнение"}`;
    }
    return null;
  }

  private start() {
    this.alive = true;
    this.transportLost = false;
    this.stopping = false;
    this.error = null;
    this.inbox = new Inbox();
    this.respawn = false;
    this.pages = NO_PAGES;
    // Два процесса на одной сессии не живут: остановленный снимается до подъёма нового
    this.closeStopped?.();
    // Уровень фоновых задач — на процесс: при старте Claude Code его не присылает, набор начинается пустым
    this.bgTasks = [];
    this.bgNoticed.clear();
    // Прошлый ход мог кончиться без итога (остановка, падение): его признаки новому не достаются
    this.resetTurn();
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
    // обхода предел назван в их заметке), правила браузера — только тому, кому браузер подключён
    const skills = this.init.skills?.();
    this.skillDirs = skills?.dirs ?? [];
    const tail = [this.kind === "worker" && preset ? this.budgetLine() : "", skills?.note ?? "", devtools ? note : ""].filter(Boolean).join("\n");
    const compact = this.init.compactWindow?.() ?? null;
    const options: Options = {
      cwd: this.cwd,
      ...(this.model && this.model !== "default" ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
      // Встроенный советник Claude Code в запусках ядра выключен (решение владельца 06.12): старшая модель приходит
      // консультантом, которого объявляет и считает ядро. Проба 2026-12-06: без переменной советник есть и тратит лимит
      // старшей модели, с ней его нет. Сессии владельца в десктопе живут по его настройкам.
      // Окно автосжатия — число токенов (документация Claude Code: CLAUDE_CODE_AUTO_COMPACT_WINDOW, от 100000 до 1000000)
      env: { ...cleanEnv(), CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1", ...(compact ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compact) } : {}) },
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
      canUseTool: async (name, input, o) => {
        const guard = this.deps.writeGuard;
        const id = o.toolUseID ?? "";
        const conflict = guard?.check(this, id, name, input);
        if (conflict) guard?.finished(this, id, false);
        if (conflict) return { behavior: "deny", message: conflict };
        const answer = await this.decideTool(name, input, o.signal, o.autoModeUnchecked);
        const stale = answer.behavior === "allow" && guard?.check(this, id, name, input, true);
        if (answer.behavior !== "allow" || stale) guard?.finished(this, id, false);
        return stale ? { behavior: "deny", message: stale } : answer;
      },
      ...(this.sessionId ? { resume: this.sessionId } : {}),
      // Настройки, которые добавляет ядро (исключения, выключенные скиллы и серверы), идут сообщением протокола, а не
      // аргументом запуска: командную строку claude.exe видят снимок процессов и другие программы
      settingsDelivery: "initialize",
      ...base,
      ...withoutSkills(base, skills?.off ?? []),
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
        // Таймаут — с запасом на тормоз памяти (BRAKE_MAX_MS, 10 минут): остальное перехват решает сразу
        ...(this.kind === "worker" || agentBrowser ? { PreToolUse: [{ onFailure: "block" as const, timeout: BRAKE_HOOK_S, hooks: [this.gateHook] }] } : {}),
        // Подсказка у лимита ходов — только исполнителю: у Джарвиса обрыв хода ядро показывает заметкой с кнопкой.
        ...(this.kind === "worker" ? { PostToolUse: [{ hooks: [this.turnHook] }] } : {}),
      },
    };
    // Корень дерева процессов запуска — модулю ресурсов: учёт памяти, бронь и снятие хвостов после выхода
    const res = this.deps.res;
    const info = { cwd: this.cwd, role: this.rights, browser: this.chrome, worker: this.kind === "worker" };
    this.meter.process(!!options.resume);
    const inboxAtStart = this.inbox;
    this.q = this.deps.query({
      prompt: this.inbox, options,
      run: {
        kind: this.kind, role: this.rights,
        usage: (key, total) => {
          if (this.inbox === inboxAtStart) this.meter.codex(key, total);
        },
      },
      ...(res ? { proc: { spawned: (pid: number) => res.spawned(this.id, pid, info), exited: (pid: number) => res.exited(this.id, pid) } } : {}),
    });
    void this.consume(this.q);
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
    const gate = preGate({ name, input: args }, this.facts(), sub);
    const claimId = String(input.tool_use_id ?? _id ?? "");
    if (gate?.decision === "deny") this.deps.writeGuard?.finished(this, claimId, false);
    const consult = !sub && this.consultCall(name, args);
    if (gate?.decision !== "deny") {
      const conflict = this.deps.writeGuard?.check(this, claimId, name, args);
      if (conflict) this.deps.writeGuard?.finished(this, claimId, false);
      if (conflict) return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: conflict } };
    }
    if (gate) {
      // Отказ консультации — заметка владельцу: работа идёт дальше на рабочей модели
      if (consult && gate.decision === "deny") this.consultDenied(gate.reason);
      return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: gate.decision, permissionDecisionReason: gate.reason } };
    }
    // Тормоз памяти — после политики: её отказ отвечает сразу. При тревоге команда оболочки самых тяжёлых ждёт, пока
    // память вернётся; остановка процессов, git и чтение идут сразу — ими исполнитель освобождает память и сохраняет работу
    const brake = SHELL_TOOLS.has(name) ? await this.brake(String(args.command ?? ""), opts?.signal) : null;
    if (brake) this.deps.writeGuard?.finished(this, claimId, false);
    if (brake) return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: brake } };
    // Консультация старшей модели прошла перехват (политика отказала бы выше потолка и порога): место в счёте занято
    if (consult) this.reserveConsult(String((input as { tool_use_id?: unknown }).tool_use_id ?? randomUUID()), args);
    return {};
  };

  /**
   * Тормоз памяти (core/resources.ts): null — команда идёт, иначе причина отказа. Пока ждёт, запуск числится работающим
   * с припиской «ждёт памяти»; ожидание снимают возврат памяти, сигнал хука (прерывание хода) и остановка запуска.
   */
  private async brake(command: string, signal?: AbortSignal): Promise<string | null> {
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
    this.brakeStops.add(off);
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
      grants: [...this.grants.values()],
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
    if (input.hook_event_name === "PostToolUse") this.deps.writeGuard?.finished(this, String(input.tool_use_id ?? id ?? ""), true);
    // Вызов изнутри субагента (agent_id): подсказка нужна основному разговору, субагент её не увидел бы там, где решается судьба хода
    if (input.hook_event_name !== "PostToolUse" || (input as { agent_id?: unknown }).agent_id) return {};
    this.noteEffort(input);
    // Консультация состоялась — засчитывается сейчас
    this.consultDone(String((input as { tool_use_id?: unknown }).tool_use_id ?? ""));
    const links = this.unlinked;
    this.unlinked = null;
    const text = [links, this.takeTurnHint()].filter(Boolean).join("\n\n");
    return text ? { hookSpecificOutput: { hookEventName: "PostToolUse" as const, additionalContext: text } } : {};
  };

  /** Конец хода: перехват только узнаёт уровень мышления, с которым ход шёл, и ничего не решает. */
  private stopHook: HookCallback = async (input) => {
    if (input.hook_event_name === "Stop") this.noteEffort(input);
    return {};
  };

  /**
   * Уровень мышления, на котором процесс работает на деле. Claude Code под Agent SDK не шлёт его в init (поле там есть
   * только у хостов Remote Control; замер 2026-12-08 по живому ядру: ни у одного запуска), а во вход перехватов кладёт
   * effort.level — уровень хода после настроек и понижения под модель. Вызов изнутри субагента не в счёт: у субагента свой уровень.
   */
  private noteEffort(input: unknown) {
    const i = input as { agent_id?: unknown; effort?: { level?: unknown } | null };
    if (i.agent_id) return;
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
    if (this.status === "idle" && !this.pending.size) this.sleep();
    else this.respawn = true;
  }

  async interrupt() {
    // Процесса между ходами нет или он молчит: прервать надо само ожидание, иначе ядро продолжит работу по таймеру
    if (this.retryTimer) {
      this.clearRetry();
      this.wrapping = null;
      this.turnCut = { kind: "other", why: "ход прерван" };
      this.note("Ход прерван: сам он не продолжится", "amber");
      return this.finishTurn();
    }
    if (this.bgHold) return this.releaseBg("owner");
    await this.q?.interrupt().catch(() => undefined);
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
   * Перегрузка сервера модели (529): ядро один раз повторяет ход само. Процесс снимается, как у любого оборванного хода,
   * а запуск на время паузы остаётся «работает»: отчёта от него до повтора нет, и как работающий он держит свою папку
   * от исполнителей других ведущих. Разрешения «до конца запуска» к этому моменту сняты:
   * повтор начинает с карточки. Сообщение запуску или остановка паузу отменяют.
   */
  private retryLater(why: string) {
    const ms = this.deps.retryPauseMs ?? (this.kind === "jarvis" ? 20e3 : 60e3);
    this.retire();
    this.note(`${why[0]!.toUpperCase()}${why.slice(1)}: ход не состоялся. Через ${Math.round(ms / 1000)} с ядро повторит его само, один раз.`, "amber");
    this.pauseThen("retry", ms, "пауза перед повтором: сервер модели перегружен", why, () => {
      this.meter.retry();
      this.sendSystem(RETRY_PROMPT);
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
      if (this.alive && this.status === "idle" && !this.pending.size) this.sleep();
    }, ms);
    this.idleTimer.unref();
  }

  /**
   * Закрыть простаивающий процесс. Непрочитанное программа взяла бы следующим ходом: раз хода нет, модель его видела.
   * Отчёты, о которых она так и не сказала, становятся спорными: этот процесс их уже не подтвердит.
   */
  private sleep() {
    this.unread = [];
    if (this.kind === "jarvis") this.deps.onDelivery?.(this, { type: "delivery", attempts: [], state: "uncertain" });
    this.retire();
  }

  /**
   * Фоновые команды, ради которых ход ждут: не служебные (ambient), не субагенты (у них свой путь — agentLeft) и не
   * запущенные изнутри субагента: уведомление о такой команде уходит субагенту, а не основному разговору.
   */
  private liveBg(): BgTask[] {
    return this.bgTasks.filter((t) => !t.ambient && !t.parent && t.type !== "local_agent");
  }

  private bgWhat(list: BgTask[]): string {
    const first = redact(list[0]?.description ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "без описания";
    return list.length > 1 ? `${first} и ещё ${list.length - 1}` : first;
  }

  /**
   * Ждать ли фоновую команду после итога хода. Только исполнитель Джарвиса с правками: ручную сессию владелец ведёт
   * сам («подними dev-сервер и покажи» — штатный конец хода). Ход дошёл до итога, ничего не ждёт клика и ответов на лист.
   */
  private shouldHoldBg(): boolean {
    return this.kind === "worker" && this.role === "work" && !!this.parentRunId && this.alive && !this.turnCut && !this.pending.size && !this.openSurvey() && (this.liveBg().length > 0 || this.bgNoticed.size > 0);
  }

  /** Уведомление о конце фоновой команды: между ходами Claude Code начнёт по нему свой ход — запоминаем до его итога. */
  private onBgNotice(m: Record<string, unknown>) {
    if (this.inTurn) return;
    const id = String(m.task_id ?? "");
    const t = this.liveBg().find((x) => x.id === id);
    if (t) this.bgNoticed.add(String(m.run_id ?? t.run));
  }

  /**
   * Ход кончился при живой фоновой команде: Claude Code сам начнёт ход по её уведомлению (проба 2026-11-26). До него
   * запуск работает — не засыпает (сон снял бы процесс вместе с командой), Джарвису отчёта нет; текст хода
   * уйдёт началом следующего отчёта.
   */
  private holdBg() {
    const live = this.liveBg();
    const what = live.length ? this.bgWhat(live) : this.bgWhatLast;
    const ms = this.deps.bgWaitMs ?? BG_WAIT_MS;
    this.holdReply();
    const limit = setTimeout(() => this.releaseBg("limit"), ms);
    limit.unref();
    this.bgHold = { what, limit, grace: null };
    if (live.length) {
      this.doing = `ждёт фоновую команду · ${what}`;
      this.note(`Ход кончился, а фоновая команда ещё идёт (${what}): запуск ждёт её конца и числится работающим. Отчёт уйдёт Джарвису после хода, который программа начнёт по её уведомлению, — не позже чем через ${mins(ms)} мин.`, "plain");
    } else {
      // Команд нет, но уведомление, по которому хода ещё не было, есть: ход придёт следом
      this.startGrace(this.bgHold);
      this.note("Ход кончился, а по уведомлению о ещё одной фоновой команде программа начнёт следующий ход: отчёт уйдёт Джарвису после него.", "plain");
    }
    this.deps.emit("runs", null);
  }

  /** Подпись последней ждавшей команды: нужна, когда в итоге хода живых команд уже нет, а уведомление ещё ждёт хода. */
  private bgWhatLast = "без описания";

  private startGrace(h: NonNullable<Run["bgHold"]>) {
    if (h.grace) return;
    h.grace = setTimeout(() => this.releaseBg("quiet"), this.deps.bgGraceMs ?? BG_GRACE_MS);
    h.grace.unref();
    this.doing = "фоновая команда закончилась · ждёт хода программы";
  }

  /** Набор живых фоновых задач (`background_tasks_changed`): заменяется целиком, пары начала и конца не сводятся. */
  private onBgTasks(list: unknown) {
    this.bgTasks = (Array.isArray(list) ? list : [])
      .filter((t): t is Record<string, unknown> => !!t && typeof t === "object")
      .map((t) => ({ id: String(t.task_id ?? ""), run: String(t.run_id ?? t.task_id ?? ""), type: String(t.task_type ?? ""), description: String(t.description ?? ""), ambient: t.ambient === true, parent: typeof t.parent_task_id === "string" && t.parent_task_id !== "" }));
    const live = this.liveBg();
    if (live.length) this.bgWhatLast = this.bgWhat(live);
    const h = this.bgHold;
    if (!h) return;
    if (live.length) {
      // Пока жива хоть одна команда, ждём до потолка
      if (h.grace) clearTimeout(h.grace);
      h.grace = null;
      h.what = this.bgWhat(live);
      this.doing = `ждёт фоновую команду · ${h.what}`;
    } else this.startGrace(h); // пустой набор приходит раньше реплики нового хода (на пробе — за 3 с): отпускать сразу значило бы два отчёта
    this.deps.emit("runs", null);
  }

  /** Ожидание кончилось без нового хода: потолок, команд не осталось, а Claude Code молчит, или ожидание прервал владелец. Отчёт — с пометкой. */
  private releaseBg(kind: "limit" | "quiet" | "owner") {
    const h = this.bgHold;
    if (!h) return;
    this.clearBgHold();
    // Хода по уведомлениям не будет: следующий итог не должен ждать их снова
    this.bgNoticed.clear();
    const min = mins(kind === "limit" ? (this.deps.bgWaitMs ?? BG_WAIT_MS) : (this.deps.bgGraceMs ?? BG_GRACE_MS));
    this.bgLeft = { kind, what: h.what, min };
    if (kind === "limit") this.note(`Фоновая команда (${h.what}) идёт дольше ${min} мин, а нового хода нет: ядро отдаёт отчёт как есть. Через 10 минут простоя процесс исполнителя закроется, и команда кончится вместе с ним.`, "amber");
    else if (kind === "owner") this.note(`Ожидание фоновой команды (${h.what}) прервано: ядро отдаёт отчёт как есть.`, "amber");
    else this.note(`Фоновая команда (${h.what}) закончилась, а программа нового хода по ней не начала: ядро отдаёт отчёт как есть.`, "plain");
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

  /** Конец хода для ядра: статус, сон по простою, отчёт. Ход, ждавший фоновую команду, доходит сюда позже итога. */
  private finishTurn() {
    // Оборванный ход остаётся оборванным, пока запуску не напишут: живой процесс продолжил бы работу сам по первому же
    // уведомлению о фоновой задаче, с новым счётчиком ходов (22.11 — через 86 секунд после отчёта «оборван»).
    if (this.turnCut || this.respawn) this.retire();
    // Ход, который процесс начал сам, мог идти у запуска, ждущего старта: его задача модели ещё не ушла, и он ждёт дальше.
    // Ждёт старта только исполнитель (pumpQueue): неушедшее сообщение ведущему уйдёт со следующей репликой
    this.setStatus(this.pending.size ? "waiting" : this.kind === "worker" && this.held !== null ? "queued" : "idle");
    if (this.alive && this.status === "idle") this.scheduleSleep();
    if (this.afterTurn) {
      const fn = this.afterTurn;
      this.afterTurn = null;
      fn();
    }
    this.deps.onTurnEnd?.(this);
  }

  /** Признаки хода кончаются вместе с ним — с итогом или, если итога не было, с подъёмом следующего процесса. */
  private resetTurn() {
    this.consultUnreserve();
    this.apiError = null;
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
    this.streamItem = null;
    this.streamed.clear();
    this.consumed.clear();
  }

  /** Отпустить команды, которые держит тормоз памяти: процесса, ради которого они ждали, больше нет. */
  private releaseBrakes() {
    for (const off of [...this.brakeStops]) off();
    this.brakeNoted = false;
  }

  /**
   * Мягкая пауза ядра по памяти (core/control.ts, softStop): команды, которые сейчас ждут памяти, получают отказ с текстом паузы, а
   * следующие тяжёлые — сразу. true — хоть одна команда ждала: текст паузы до исполнителя уже дошёл.
   */
  refuseBrakes(text: string): boolean {
    this.pauseWhy = text;
    const waiting = [...this.brakeStops];
    for (const off of waiting) off(text);
    return waiting.length > 0;
  }

  /**
   * Завершить процесс между ходами. Закрыть ему ввод мало: Claude Code сам начинает новый ход, когда кончается его
   * фоновая задача, и после конца ввода этот ход доигрывает. Поэтому процесс снимается (close: конец ввода, через
   * несколько секунд — принудительно), а его хвост от запуска отвязывается: состояние запуска он больше не трогает.
   * Фоновые задачи процесса кончаются вместе с ним. Следующее сообщение поднимет сессию через resume.
   */
  private retire() {
    this.releaseBrakes();
    this.clearIdle();
    this.clearBgHold();
    this.bgTasks = [];
    this.bgNoticed.clear();
    this.inTurn = false;
    const q = this.q;
    this.q = null;
    this.alive = false;
    this.wake = null;
    this.doing = null;
    this.expirePending("Процесс завершён");
    this.keepUnread();
    this.inbox.close();
    try {
      q?.close();
    } catch {
      // процесс уже завершился сам
    }
  }

  /**
   * Ход, который начало не ядро: после итога пришла реплика модели. Так Claude Code отвечает на уведомление о фоновой
   * задаче (dev-сервер остановлен по времени, сборка закончилась). Процесс занят — значит, запуск работает: он виден
   * в списке, сон по простою отменён, сообщение ему допишется к идущему ходу, а итог уйдёт обычным отчётом.
   */
  private selfTurn(why?: string) {
    this.clearIdle();
    this.suggestion = null;
    this.note(why ?? `Программа начала новый ход сама: ${this.wake ?? "без сообщения от ядра, обычно это уведомление о фоновой задаче"}`, "plain");
    this.wake = null;
    this.setStatus("working");
    this.deps.onSelfTurn?.(this);
  }

  stop() {
    if (this.kind === "jarvis") this.deps.onDelivery?.(this, { type: "delivery", attempts: [], state: "uncertain" });
    this.clearIdle();
    this.clearRetry();
    this.clearBgHold();
    this.heldReplies = [];
    this.bgNoticed.clear();
    this.stopping = true;
    this.releaseBrakes();
    this.dropGrants("сессия остановлена");
    this.expirePending("Сессия остановлена");
    this.keepUnread();
    this.inbox.close();
    const q = this.q;
    void q?.interrupt().catch(() => undefined);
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
    this.doing = null;
  }

  async setMode(mode: Mode) {
    this.mode = mode;
    if (this.alive) await this.q?.setPermissionMode(mode).catch(() => undefined);
    this.deps.emit("runs", null);
  }

  /** Смена модели на лету (SDK streaming input mode) или к следующему пробуждению через resume. */
  async setModel(model: Model) {
    if (model === this.model) return;
    const local = this.deps.localModel?.(this.model, model) ?? model;
    if (this.alive) {
      const session = this.q;
      if (!session?.setModel) throw fail("Программа не поддерживает смену модели в живом разговоре.", 409);
      await session.setModel(local === "default" ? undefined : local);
      if (this.q !== session || !this.alive) throw fail("Сессия завершилась во время смены модели.", 409);
    }
    this.model = model;
    this.window = null;
    this.deps.emit("runs", null);
  }

  /**
   * Смена уровня мышления на лету: живому процессу — как умеет его движок, спящему — к следующему пробуждению.
   * null возвращает уровень самой модели.
   */
  async setEffort(effort: Effort | null) {
    this.effort = effort;
    // Прежний применённый уровень больше не верен; новый придёт со следующим ходом (перехват) или init-сообщением движка
    this.appliedEffort = null;
    if (this.alive) await this.q?.setEffort?.(effort).catch(() => undefined);
    this.deps.emit("runs", null);
  }

  /** Разрешения «до конца запуска» кончаются вместе с ходом: дальше запуск продолжает уже новое сообщение, и оно начинает с карточки. */
  private dropGrants(why: string) {
    if (!this.grants.size) return;
    const what = [...this.grants.values()].map(grantText).join(", ");
    this.grants.clear();
    this.note(`Разрешение на ${what} снято: ${why}`, "plain");
  }

  /** Владелец отозвал разрешение на странице запуска: следующая такая команда снова придёт карточкой. */
  revokeGrant(tool: string) {
    const mine = [...this.grants.values()].filter((g) => g.tool === tool);
    if (!mine.length) throw fail("Этого разрешения уже нет", 400);
    for (const g of mine) this.grants.delete(grantKey(g));
    this.note(`Разрешение на ${mine.map(grantText).join(", ")} отозвано`, "amber");
    this.deps.emit("runs", null);
  }

  decide(itemId: string, d: Decision): void {
    const p = this.pending.get(itemId);
    if (!p) throw fail("Запрос уже закрыт", 400);
    if (this.planHeld?.itemId === itemId) throw fail("План уже утверждён и ждёт свободной папки проекта", 400);
    // Уточнения задачи переживают замену программы. Разрешения на инструменты сюда не входят.
    if (this.kind === "worker" && d.kind === "ask" && this.find(itemId, "ask"))
      this.deps.onRequirement?.(this, `Ответы владельца на вопросы исполнителя: ${JSON.stringify(d.answers)}`);
    if (this.kind === "worker" && d.kind === "plan" && this.find(itemId, "plan") && d.feedback?.trim())
      this.deps.onRequirement?.(this, `Уточнение плана владельцем: ${d.feedback}`);
    // Утверждение плана — вход в запись: папку держит исполнитель другого ведущего — план утверждён, но ждёт (core/claim.ts)
    if (d.kind === "plan" && d.approve) {
      const mode = d.mode ?? "acceptEdits";
      const busy = this.deps.claim?.(this, mode) ?? null;
      if (busy) {
        this.planHeld = { itemId, mode };
        const it = this.find(itemId, "plan");
        if (it) this.upsert({ ...it, state: "approved", feedback: d.feedback, held: true });
        this.note(`План утверждён, но правки не начинаются: ${busy}. Агент продолжит сам, когда тот закончит или остановится; «Запустить всё равно» — не дожидаясь.`, "amber");
        this.deps.emit("runs", null);
        return;
      }
    }
    // До закрытия запроса: отказ в «до конца запуска» оставляет карточку открытой. Право на такой клик ядро записало само,
    // когда клало карточку, — у карточек ключей, автономности, нового сайта, удаления и git push его нет.
    if (d.kind === "permission" && d.forRun && !(d.allow && p.grant?.length)) throw fail("Эту карточку нельзя разрешить до конца запуска — только один раз", 400);
    this.pending.delete(itemId);
    if (d.kind === "permission") {
      const it = this.find(itemId, "permission");
      if (it) this.upsert({ ...it, state: d.allow ? "allowed" : "denied", answeredAt: Date.now(), ...(d.forRun && p.grant ? { forRun: true } : {}) });
      if (d.forRun && p.grant) {
        for (const g of p.grant) this.grants.set(grantKey(g), g);
        const deploys = p.grant.filter((g) => g.rule === DEPLOY_RULE).map((g) => g.tool);
        const routine = p.grant.filter((g) => categoryOf(g.rule)).map(grantText);
        if (deploys.length) this.note(`Деплой через ${deploys.join(", ")} разрешён до конца этого запуска: такие команды пойдут без карточки, пока исполнитель не закончит ход. Отозвать можно на странице запуска.`, "amber");
        if (routine.length) this.note(`Разрешено до конца этого запуска: ${routine.join(", ")}. Такие действия пойдут без карточки, пока исполнитель не закончит ход; рядом с push, деплоем, удалением чужого или обращением к ядру карточка остаётся. Отозвать можно на странице запуска.`, "amber");
      }
      // «Разрешать правки до конца» переводит в acceptEdits; из auto не переводим — там это вернуло бы карточки на команды.
      // Из plan это ещё и вход в запись: папку держит исполнитель другого ведущего — режим не меняется (core/claim.ts)
      if (d.allow && d.always && this.kind === "worker" && this.mode !== "auto") {
        const busy = this.mode === "plan" ? (this.deps.claim?.(this, "acceptEdits") ?? null) : null;
        if (busy) this.note(`Правки до конца не включены: ${busy}. Режим плана остаётся.`, "amber");
        else void this.setMode("acceptEdits");
      }
      p.resolve(d.allow ? { behavior: "allow", updatedInput: p.input } : { behavior: "deny", message: "Владелец отклонил это действие. Не повторяй его без нового запроса." });
    } else if (d.kind === "ask") {
      const it = this.find(itemId, "ask");
      if (it) this.upsert({ ...it, state: "answered", answers: d.answers });
      p.resolve({ behavior: "allow", updatedInput: { ...p.input, answers: d.answers } });
    } else {
      const it = this.find(itemId, "plan");
      if (it) this.upsert({ ...it, state: d.approve ? "approved" : "revise", feedback: d.feedback });
      if (d.approve) {
        void this.setMode(d.mode ?? "acceptEdits");
        p.resolve({ behavior: "allow", updatedInput: p.input });
      } else p.resolve({ behavior: "deny", message: `Владелец просит доработать план: ${d.feedback ?? "без комментария"}` });
    }
    if (!this.pending.size && this.status === "waiting") this.setStatus("working");
    else this.deps.emit("runs", null);
  }

  /**
   * Папка освободилась или владелец нажал «Запустить всё равно»: утверждённый план, который ждал (planHeld), получает
   * свой режим, и агент начинает правки. false — ждущего плана нет.
   */
  releasePlan(): boolean {
    const h = this.planHeld;
    this.planHeld = null;
    const p = h ? this.pending.get(h.itemId) : undefined;
    if (!h || !p) return false;
    this.pending.delete(h.itemId);
    const it = this.find(h.itemId, "plan");
    if (it) {
      const { held: _was, ...rest } = it;
      this.upsert(rest);
    }
    void this.setMode(h.mode);
    p.resolve({ behavior: "allow", updatedInput: p.input });
    if (!this.pending.size && this.status === "waiting") this.setStatus("working");
    else this.deps.emit("runs", null);
    return true;
  }

  private expirePending(why: string) {
    this.planHeld = null;
    for (const [itemId, p] of this.pending) {
      const it = this.items.find((x) => x.id === itemId);
      if (it && (it.k === "permission" || it.k === "ask" || it.k === "plan")) this.upsert({ ...it, state: "expired" } as RunItem);
      p.resolve({ behavior: "deny", message: why });
    }
    this.pending.clear();
  }

  // ---------- разрешения ----------

  private waitFor(item: RunItem, input: Record<string, unknown>, signal: AbortSignal, grant?: Grant[], name?: string, unchecked?: true): Promise<PermissionResult> {
    return new Promise<PermissionResult>((resolve) => {
      // Запрос регистрируется до оповещения: onWaiting читает pendingSummary и должен увидеть эту карточку.
      this.pending.set(item.id, { itemId: item.id, input, resolve, ...(grant ? { grant } : {}), ...(name ? { name } : {}), ...(unchecked ? { unchecked } : {}) });
      signal.addEventListener("abort", () => {
        if (!this.pending.has(item.id)) return;
        this.pending.delete(item.id);
        if (this.planHeld?.itemId === item.id) this.planHeld = null;
        const it = this.items.find((x) => x.id === item.id);
        if (it) this.upsert({ ...it, state: "expired" } as RunItem);
        resolve({ behavior: "deny", message: "Запрос отменён" });
        if (!this.pending.size && this.status === "waiting") this.setStatus("working");
      });
      this.upsert(item);
      this.setStatus("waiting");
      this.deps.emit("runs", null);
      this.deps.onWaiting?.(this, item);
    });
  }

  private async decideTool(name: string, input: Record<string, unknown>, signal: AbortSignal, unchecked?: true): Promise<PermissionResult> {
    const t = Date.now();
    // Что делать с вызовом, решает политика (core/policy.ts); здесь вердикт исполняется: лента, карточка, ожидание клика.
    const v = decide({ name, input, ...(unchecked ? { unchecked } : {}) }, this.facts());
    if (v.do === "answer") {
      // Предохранитель ссылок — до строки в ленте: не снялись — удаление не идёт
      const fuse = v.result.behavior === "allow" ? this.unlink(name, input) : null;
      if (fuse) return fuse;
      if (v.line) this.autoLine(t, name, v.line);
      return v.result;
    }
    if (v.do === "ask") return this.waitFor({ k: "ask", id: randomUUID(), t, questions: v.questions as AskQuestion[], state: "open" }, input, signal);
    if (v.do === "plan") {
      if (!v.accepted) return this.waitFor({ k: "plan", id: randomUUID(), t, plan: v.plan, state: "open" }, input, signal);
      this.upsert({ k: "plan", id: randomUUID(), t, plan: v.plan, state: "approved" });
      return { behavior: "deny", message: PLAN_ACCEPTED };
    }
    // Что с карточки можно разрешить до конца запуска: программы деплоя или сайт загрузки (у загрузки правило названо отдельно).
    const rule = v.grant?.[0]?.rule;
    const item: RunItem = {
      k: "permission", id: randomUUID(), t, tool: name, title: v.title, detail: redact(v.detail), state: "open", rule: v.rule,
      ...(v.grant ? { runGrant: v.grant.map((g) => g.tool) } : {}),
      ...(rule && rule !== DEPLOY_RULE ? { runGrantRule: rule } : {}),
      ...(v.grantWhat ? { runGrantWhat: v.grantWhat } : {}),
      ...(v.hint ? { hint: v.hint } : {}),
    };
    const res = await this.waitFor(item, input, signal, v.grant, name, unchecked);
    if (res.behavior === "allow") {
      const fuse = this.unlink(name, input);
      if (fuse) return fuse;
      // Пропущено уровнем после переключения, а не кликом: сайт в список не пишется, ключ не выдаётся
      if (!this.byLevel.delete(item.id)) v.onAllow?.();
    }
    return res;
  }

  private autoLine(t: number, name: string, line: NonNullable<Extract<ReturnType<typeof decide>, { do: "answer" }>["line"]>) {
    this.upsert({
      k: "auto", id: randomUUID(), t, tool: name, command: redact(line.command).slice(0, 600), label: line.label,
      ...(line.grant !== undefined ? { grant: line.grant } : {}),
      ...(line.by ? { by: line.by } : {}),
      ...(line.rule ? { rule: line.rule } : {}),
    });
  }

  /**
   * Предохранитель ссылок (решение владельца 12.12, на любом уровне допуска): перед рекурсивным удалением и `git worktree
   * remove`, которые ядро пропускает, снимаются ссылки — сама цель, если она ссылка (junction на живой профиль Chrome),
   * и ссылки внутри неё (node_modules основной копии). Папки, на которые они указывали, остаются целы. null — удаление
   * может идти; иначе отказ со словами: ссылки снять не удалось или обход больше предела.
   */
  private unlink(name: string, input: Record<string, unknown>): PermissionResult | null {
    if (this.kind !== "worker") return null;
    // Тот же предохранитель, что в политике (обход папок — из её кэша): отказ со словами или цели со ссылками
    const fuse = deletionFuse({ name, input });
    if (!fuse) return null;
    if ("deny" in fuse) return { behavior: "deny", message: fuse.deny };
    const dropped: string[] = [];
    const failed: string[] = [];
    for (const t of fuse.targets) {
      const r = dropLinks(t);
      if (r.over) return { behavior: "deny", message: overDeny(t) };
      dropped.push(...r.dropped);
      failed.push(...r.failed);
    }
    if (dropped.length) {
      const words = dropped.slice(0, 8).join(", ") + (dropped.length > 8 ? ` и ещё ${dropped.length - 8}` : "");
      this.note(`Сняты ссылки перед удалением: ${words}. Папки, на которые они указывали, не тронуты.`, "amber");
      this.unlinked = `Ядро Jarvis сняло ссылки на папки перед удалением (${words}): удалились сами ссылки, а не папки, на которые они указывали.`;
    }
    if (failed.length) return { behavior: "deny", message: `Ядро Jarvis: не удалось снять ссылки ${failed.slice(0, 5).join(", ")} — удаление сквозь них стёрло бы живые папки, поэтому оно не выполнено. Сними их сами (cmd //c rmdir <ссылка>, без /s) и повтори.` };
    return null;
  }

  /**
   * Уровень допуска вкладки сменился (Control.accessChanged): открытые карточки разрешений проводятся через политику
   * заново, и те, на которые теперь готов ответ (на Турбо — почти все), закрываются без клика. Вопросы, листы и планы
   * не трогаются. Предохранитель ссылок срабатывает так же, как после клика (decideTool ждёт этот ответ).
   */
  recheck(): number {
    let done = 0;
    for (const [itemId, p] of [...this.pending]) {
      if (!p.name) continue;
      const it = this.find(itemId, "permission");
      if (!it || it.state !== "open") continue;
      const v = decide({ name: p.name, input: p.input, ...(p.unchecked ? { unchecked: p.unchecked } : {}) }, this.facts());
      if (v.do !== "answer") continue;
      this.pending.delete(itemId);
      this.byLevel.add(itemId);
      const ok = v.result.behavior === "allow";
      this.upsert({ ...it, state: ok ? "allowed" : "denied", answeredAt: Date.now(), ...(v.line?.by ? { by: v.line.by } : {}) });
      if (v.line) this.autoLine(Date.now(), p.name, v.line);
      p.resolve(v.result);
      done++;
    }
    if (done) {
      if (!this.pending.size && this.status === "waiting") this.setStatus("working");
      else this.deps.emit("runs", null);
    }
    return done;
  }

  // ---------- поток сообщений ----------

  private async consume(q: EngineSession) {
    // После «остановил и сразу написал» прежний процесс ещё доигрывает: его хвост не должен
    // трогать состояние запуска, которым уже владеет новый процесс (this.q).
    const stale = () => this.q !== q;
    try {
      for await (const m of q) if (!stale()) this.onMessage(m);
      if (!stale() && !this.stopping && this.isActive) throw new Error("Программа завершилась до итога хода");
      if (!stale() && this.status !== "stopped") this.setStatus(this.error ? "error" : "idle");
    } catch (e) {
      if (stale()) return;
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
        this.dropGrants("процесс исполнителя завершился");
        this.expirePending("Процесс завершился");
        this.keepUnread();
        this.doing = null;
        this.deps.emit("runs", null);
      }
    }
  }

  onMessage(m: EngineEvent) {
    if (m.type === "delivery") {
      if (!this.stopping && this.kind === "jarvis" && m.attempts.length) this.deps.onDelivery?.(this, m);
      return;
    }
    // У Claude SDK эхо UUID бывает на первом фрагменте ответа и на итоге. Потоки субагентов и
    // синтетические ошибки не подтверждают приём. Вход инструмента и подпись в ленте тоже не квитанции.
    if (this.kind === "jarvis" && !this.stopping && (m.type === "assistant" || m.type === "stream_event") &&
        !m.parent_tool_use_id && !("isApiErrorMessage" in m && m.isApiErrorMessage) && !("error" in m && m.error)) {
      const attempts = m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []);
      if (attempts.length) this.deps.onDelivery?.(this, { type: "delivery", state: "accepted", attempts });
    }
    switch (m.type) {
      case "system":
        if (m.subtype === "init") {
          this.sessionId = m.session_id;
          // Поле effort шлёт движок Antigravity и Claude Code у хостов Remote Control; нет поля — уровень придёт с перехватом хода,
          // а до него остаётся прежний (из журнала). null в поле — у модели уровня нет.
          if ("effort" in m) {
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
          // Сжатие выбрасывает изображения и документы из запроса: счётчик накопленного начинается заново.
          this.media = 0;
          this.note("Контекст сжат", "plain");
        } else if (m.subtype === "task_notification") {
          this.wake = redact(String(m.summary ?? "")).replace(/\s+/g, " ").trim().slice(0, 200) || null;
          this.onBgNotice(m as unknown as Record<string, unknown>);
        } else if ((m.subtype as string) === "background_tasks_changed") {
          this.onBgTasks((m as unknown as { tasks?: unknown }).tasks);
        }
        break;
      case "stream_event":
        // Поток субагента в ленту не идёт: его текст — не реплика исполнителя
        if (!(m as unknown as { parent_tool_use_id?: string | null }).parent_tool_use_id) this.onStream(m.event as unknown as Record<string, any>);
        break;
      case "assistant": {
        // Реплика субагента (parent_tool_use_id): в ленте остаются его шаги, текст и счётчики основного разговора она не трогает.
        // Claude Code запускает субагента в фоне (проба 2026-11-24, Agent SDK 0.3.327): он работает и после итога хода —
        // тогда запуск снова числится работающим и не засыпает, пока Claude Code не закончит ход по его ответу.
        if ((m as unknown as { parent_tool_use_id?: string | null }).parent_tool_use_id) {
          if (this.status === "idle" && this.alive && !this.stopping) this.selfTurn("Субагент ещё работает после итога хода: запуск снова числится работающим, итог придёт следующим ходом");
          this.onAssistant(m.message as unknown as Record<string, any>, true);
          break;
        }
        this.inTurn = true;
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
          break;
        }
        this.apiError = null;
        // Лимит ходов считает ответы основного разговора: реплики субагента сюда не доходят.
        const mid = (m.message as unknown as { id?: string }).id;
        if (mid && !this.turnMsgs.has(mid)) {
          this.turnMsgs.add(mid);
          this.unread = this.unread.filter((u) => !u.due);
        }
        this.trackActs(m.message as unknown as Record<string, any>);
        this.onAssistant(m.message as unknown as Record<string, any>);
        break;
      }
      case "user":
        // Дописанное к ходу Claude Code отдаёт модели вместе с ответом инструмента. Программы без классификатора — не
        // всегда: у них сообщение считается прочитанным только с концом хода
        if (!m.parent_tool_use_id && this.init.engine?.classifier !== false) for (const u of this.unread) u.due = true;
        this.onToolResults(m.message as unknown as Record<string, any>);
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
        // Вывод — из итога: у события с репликой счётчик ещё не окончательный, и приходит она несколькими событиями
        this.output += r.usage?.output_tokens ?? this.turnOut;
        this.upsert({ k: "result", id: randomUUID(), t: Date.now(), ms: r.duration_ms ?? 0, turns: r.num_turns ?? 0, ctx: this.ctx, output: this.output });
        // Реплики консультанта в поток не приходят (проба 2026-12-06): его расход виден только в modelUsage итога
        this.measureTop(r.modelUsage);
        const loop = loopSign(this.acts);
        const lastOk = loop ? this.items.findLast(i => i.k === "tool" && i.status === "ok")?.id : undefined;
        this.meter.result(this.sessionId ?? this.id, r.num_turns, r.modelUsage, loop, { wrap: this.wrapping !== null, lastOk });
        const why = turnTrouble(r.terminal_reason, this.kind);
        const unchecked = why ? null : uncheckedTrouble(r);
        // Сбой запроса к модели приходит итогом с пометкой «успех»: без этой проверки «API Error: 529» уходил Джарвису готовым отчётом.
        const api = why || unchecked ? null : apiTrouble(r, this.apiError);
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
        if (api && (quota !== null || auth !== null)) api.overloaded = false;
        const second = this.retried;
        // Перегрузка после передачи отчётов не доказывает, что ведущий не начал выполнять действия.
        const retry = !!api?.overloaded && !second && !this.stopping && !this.deps.hasInFlightReports?.(this);
        const cut = r.subtype && r.subtype !== "success" ? (r.subtype === "error_max_turns" ? "исчерпан лимит ходов" : r.subtype === "error_during_execution" ? "ход прерван" : `ход завершился с ошибкой: ${r.subtype}`) : null;
        // Ход-отчёт после остановки на пределе шагов: его итог уходит ведущему «оборван» с причиной остановки, что бы ни
        // ответила модель. Повтор после перегрузки сервера остаётся ходом-отчётом: инструменты в нём по-прежнему закрыты.
        const wrapped = this.wrapping;
        this.wrapping = retry ? wrapped : null;
        // Предел шагов: продолжить самому, попросить короткий отчёт или отдать отчёт сразу — решает ядро управления (cutPlan)
        const plan: CutPlan | null =
          r.subtype === "error_max_turns" && !why && !api && !this.stopping && wrapped === null ? (this.deps.cutPlan?.(this, loopSign(this.acts), this.resumes) ?? { act: "report", why: "" }) : null;
        const resume = plan?.act === "resume";
        const wrap = plan?.act === "wrap";
        this.turnCut = retry || resume || wrap
          ? null
          : why
            ? { kind: "input", why: "запрос не прошёл из-за вложений или размера" }
            : unchecked
              ? { kind: "unchecked", why: unchecked }
              : auth !== null
                ? { kind: "auth", why: auth }
                : quota !== null
                  ? { kind: "quota", why: `лимит подписки исчерпан${quota ? ` (${quota.slice(0, 160)})` : ""}` }
                  : api
                    ? { kind: "api", why: second ? `${api.why}, повтор тоже не прошёл` : api.why }
                    : wrapped !== null
                      ? { kind: "turns", why: `исчерпан лимит ходов; ${wrapped}`, wrapped: true }
                      : cut
                        ? { kind: r.subtype === "error_max_turns" ? "turns" : "other", why: r.subtype === "error_max_turns" && plan?.why ? `${cut}; ${plan.why}` : cut }
                        : null;
        if (why && !this.stopping) this.note(why, "coral");
        else if (unchecked) this.note(`Ход оборван: ${unchecked}. Это не сбой модели и не отказ: действия некому было проверить. Продолжить можно новым сообщением, а если повторится — в другом режиме запуска.`, "coral");
        else if (auth !== null && !this.stopping)
          this.note(`${auth}. Программа не вошла в подписку, поэтому ход не состоялся; после входа ${this.kind === "jarvis" ? "напиши ещё раз" : "продолжи новым сообщением"}.${api!.detail && !api!.detail.startsWith(auth) ? ` Её слова: ${api!.detail}` : ""}`, "coral");
        else if (quota !== null && !this.stopping)
          this.note(`Ход оборван: ${this.turnCut!.why}. Дело не в задаче: ${this.kind === "jarvis" ? "напиши после сброса лимита или смени программу вкладки" : "продолжить можно новым сообщением после сброса лимита"}.`, "coral");
        else if (api && !retry && !this.stopping)
          this.note(`Ход оборван: ${this.turnCut!.why}.${api.detail ? ` Ответ ${this.deps.program?.(this.model) ?? "программы"}: ${api.detail}` : ""} Дело не в задаче: ${this.kind === "jarvis" ? "напиши ещё раз немного позже" : "продолжить можно новым сообщением"}.`, "coral");
        else if (wrapped !== null && !this.stopping) this.note("Ход-отчёт после остановки на пределе шагов закончен; отчёт уходит ведущему со статусом «оборван»", "amber");
        else if (cut && !resume && !wrap && !this.stopping)
          this.note(r.subtype === "error_max_turns" ? `Остановлено: исчерпан лимит ходов${plan?.why ? ` — ${plan.why}` : ""}` : cut[0]!.toUpperCase() + cut.slice(1), "amber");
        // Ход дошёл до итога: счёт продолжений подряд начинается заново
        if (!cut && !why && !api && wrapped === null) this.resumes = 0;
        this.resetTurn();
        // Не прочитанное в этом ходе начинает следующий. Программа без классификатора дописывает сообщение прямо в ход и
        // не говорит, увидела ли его модель: дошедший до итога ход считается прочитавшим
        if (this.init.engine?.classifier === false && !this.turnCut && !retry && !resume && !wrap) this.unread = [];
        for (const u of this.unread) u.due = true;
        // Ход по уведомлению о фоновой команде: run_id этой команды Claude Code ставит в origin итога (проба 2026-11-26)
        const origin = r.origin as { kind?: unknown; runId?: unknown } | undefined;
        if (origin?.kind === "task-notification" && typeof origin.runId === "string") this.bgNoticed.delete(origin.runId);
        const hold = !retry && !resume && !wrap && !this.stopping && this.shouldHoldBg();
        // Ход, который ждёт фоновую команду, отчёта не даёт: признак фонового субагента переходит к ходу, который даст
        if (!hold) {
          this.agentLeft = this.bgAgent;
          this.bgAgent = false;
        }
        // Ход кончился — кончилось и разрешение «до конца запуска»: продолжение (в том числе от Джарвиса) начнёт с карточки.
        this.dropGrants("ход завершён");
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
          this.retryLater(api!.why);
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
        break;
      case "window":
        this.window = m.window;
        this.deps.emit("runs", null);
        break;
      default:
        break;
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
    }
  }

  private scheduleFlush(id: string) {
    if (this.flushTimers.has(id)) return;
    this.flushTimers.set(id, setTimeout(() => this.flushNow(id), STREAM_FLUSH_MS));
  }

  private flushNow(id: string) {
    clearTimeout(this.flushTimers.get(id));
    this.flushTimers.delete(id);
    const it = this.items.find((x) => x.id === id);
    if (it) this.emitItem(it);
  }

  /** sub — реплика субагента: контекст основного разговора она не меняет, её текст в ленту и в отчёт не идёт, шаги помечены. */
  private onAssistant(msg: Record<string, any>, sub = false) {
    const msgId: string = msg.id ?? randomUUID();
    if (sub) this.meter.subagent(msgId);
    if (msg.usage) {
      const c = contextOf(msg.usage);
      if (c > 0 && !sub) this.ctx = c;
      this.turnOut += msg.usage.output_tokens ?? 0;
    }
    for (const c of msg.content ?? []) {
      if (sub && c.type === "text") continue;
      if (c.type === "text" && c.text?.trim()) {
        const n = this.consumed.get(msgId) ?? 0;
        this.consumed.set(msgId, n + 1);
        const sid = this.streamed.get(msgId)?.[n];
        const prev = sid ? this.find(sid, "text") : undefined;
        if (prev) this.upsert({ ...prev, text: c.text, streaming: false });
        else this.upsert({ k: "text", id: randomUUID(), t: Date.now(), text: c.text, streaming: false });
        this.doing = null;
      } else if (c.type === "tool_use") {
        const name = String(c.name ?? "?");
        // Вопросы и план показываются карточками, отдельная строка инструмента для них не нужна.
        if (name === "AskUserQuestion" || name === "ExitPlanMode") continue;
        const target = (sub ? "субагент · " : "") + redact(isBrowserTool(name) ? browserLine(name, c.input, this.pages) : toolTarget(c.input));
        this.doing = `${isBrowserTool(name) ? "браузер" : shortTool(name)}${target ? ` · ${target.slice(0, 60)}` : ""}`;
        const id: string = c.id ?? randomUUID();
        if (!sub) this.review.start(this, id, name, c.input);
        this.upsert({ k: "tool", id, t: Date.now(), name, target, status: "run" });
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

  private onToolResults(msg: Record<string, any>) {
    if (!Array.isArray(msg.content)) return;
    for (const c of msg.content) {
      if (c?.type !== "tool_result") continue;
      // ответ инструмента — в действие для признака зацикливания: тот же ответ на тот же вызов без правок между ними — топтание
      this.deps.writeGuard?.finished(this, c.tool_use_id, !c.is_error);
      this.review.finish(c.tool_use_id, c.is_error, c.exitCode);
      const act = this.actAt.get(c.tool_use_id);
      if (act) {
        act.ok = !c.is_error;
        act.out = resultPreview(c.content).slice(0, 600);
      }
      const it = this.find(c.tool_use_id, "tool");
      // Вкладки — до картинок: адрес страницы скриншота берётся из этого же ответа сервера, если он прислал список.
      if (it && isBrowserTool(it.name)) this.trackPages(c.content);
      // Так Claude Code отвечает на запуск субагента в фоне: ход может кончиться раньше, чем субагент
      if (it && (it.name === "Agent" || it.name === "Task") && /^Async agent launched/.test(resultPreview(c.content))) this.bgAgent = true;
      if (it) this.upsert({ ...it, status: c.is_error ? "err" : "ok", preview: redact(resultPreview(c.content)), ...this.keepImages(it, c.content) });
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
      view: this.view(), items: this.items.filter((x) => !(x.k === "text" && x.streaming)), ...this.journalRest(),
      ...(this.kind === "worker" ? { meter: this.meter.snapshot() } : {}),
    };
  }

  /** Журнал без вида, ленты и счётчиков: небольшие поля, которые можно сравнить при каждой попытке записи. */
  private journalRest() {
    return {
      init: { ...this.init, options: undefined, maxTurns: this.maxTurns },
      carry: this.carry, held: this.held, heldFiles: this.heldFiles, media: this.media,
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
  revive(s: { items: RunItem[]; carry: string[]; held: string | null; heldFiles: string[]; media: number; status: RunStatus; createdAt: number; updatedAt: number; ctx: number; output: number; turnCut: TurnCut | null; window?: number | null; consults?: unknown; appliedEffort?: unknown; restartCut?: "run" | "wait" | null; softStop?: unknown }) {
    const { consults, appliedEffort, softStop, ...rest } = s;
    Object.assign(this, rest);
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
      this.saveError = null;
    } catch (e) {
      // Ядро не падает: правда о ходе — в транскрипте программы, а журнал запишется следующей попыткой (отметка не сдвинута).
      // Но молча не теряется: строка в консоли ядра на каждый новый вид сбоя, а не на каждую попытку
      const why = (e as NodeJS.ErrnoException).code ?? (e as Error).name;
      if (why !== this.saveError) console.error(`[run] журнал запуска ${this.id} не записан (${file}): ${why}`);
      this.saveError = why;
      if (required) throw fail("Не удалось сохранить журнал запуска. Освободи место или проверь права на папку журналов.", 500);
    }
  }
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
 * «API Error: …» на месте ответа. heard — тот же текст, если Claude Code прислал его репликой. overloaded — перегрузка
 * сервера (529): такой ход ядро один раз повторяет само. null — запрос прошёл.
 */
export function apiTrouble(r: Record<string, unknown>, heard: string | null = null): { why: string; detail: string; overloaded: boolean } | null {
  if (heard === null && !(r.is_error === true && (!r.subtype || r.subtype === "success"))) return null;
  const said = (heard ?? (typeof r.result === "string" ? r.result : "")).replace(/\s+/g, " ").trim();
  const status = typeof r.api_error_status === "number" ? r.api_error_status : Number(/\bAPI Error:? (\d{3})\b/.exec(said)?.[1] ?? 0) || null;
  const overloaded = status === 529 || /overloaded/i.test(said);
  const code = status ? ` (${status})` : "";
  return { why: overloaded ? `сервер модели перегружен${code}` : `запрос к серверу модели не прошёл${code}`, detail: redact(said).slice(0, 300), overloaded };
}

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

