// Формы ответов ядра (core/main.ts). Ядро — источник правды, здесь только описание.
import type { Access } from "../../../core/access.ts";
import type { deliveryLabels, WorkResult, WorkStats } from "../../../core/work-types.ts";

export interface SessionSummary {
  id: string;
  project: string;
  title: string;
  titleSource: "custom" | "agent" | "ai" | "summary" | "prompt" | "none";
  firstPrompt: string | null;
  lastPrompt: string | null;
  startedAt: number | null;
  lastAt: number | null;
  prompts: number;
  replies: number;
  model: string | null;
  context: number;
  contextPeak: number;
  outputTokens: number;
  compactions: number;
  subagents: number;
  entrypoint: string | null;
  sizeMB: number;
}

export interface SessionDetail extends SessionSummary {
  cwd: string | null;
  gitBranch: string | null;
  version: string | null;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  models: Record<string, number>;
  tools: Record<string, number>;
  curve: [number, number][];
  days: Record<string, number>;
  costUSD: number | null;
  lastReply: string | null;
}

export interface Pulse {
  t: number;
  k: "tool" | "reply" | "prompt";
  label: string;
}

export interface Live {
  pid: number;
  sessionId: string;
  name: string | null;
  cwd: string;
  state: "working" | "turn";
  since: number;
  entrypoint: string | null;
  version: string | null;
  startedAt: number | null;
  doing: string | null;
  lastReply: string | null;
  lastAt: number | null;
  pulses: Pulse[];
  project: string;
  context: number | null;
  model: string | null;
  title: string | null;
  hostSessionId: string | null;
  runId: string | null;
}

export type Mode = "plan" | "default" | "acceptEdits" | "auto";
export type WorkerRole = "inspect" | "plan" | "work" | "review";
export type AutonomyMode = "delegate" | "inspect" | "propose";
export type ProjectStatus = "active" | "pinned" | "paused" | "archived";
/**
 * queued — запуск ждёт старта: исчерпан лимит его подписки или в той же папке правит исполнитель другого ведущего
 * (причина — queuedWhy). Потолка одновременных запусков нет.
 */
export type RunStatus = "queued" | "working" | "waiting" | "idle" | "error" | "stopped";

export interface RunView {
  id: string;
  taskId?: string;
  requirementVersion?: number;
  outcome?: WorkResult;
  workStats?: WorkStats;
  taskStats?: WorkStats;
  kind: "jarvis" | "worker";
  title: string;
  cwd: string;
  projectId: string | null;
  parentRunId: string | null;
  role: WorkerRole | null;
  model: string;
  /** Уровень мышления запуска; null — по умолчанию. Ядро, запущенное до этой сборки, поля не присылает. */
  effort?: string | null;
  /** Уровень, который Claude Code назвал применённым при старте процесса; есть, только если процесс его прислал. */
  appliedEffort?: string;
  mode: Mode;
  status: RunStatus;
  createdAt: number;
  updatedAt: number;
  sessionId: string | null;
  ctx: number;
  /** Окно контекста модели этого запуска в токенах; null или нет поля — Snapshot.contextWindow. */
  ctxWindow?: number | null;
  output: number;
  pending: number;
  /** Открытая карточка в нескольких словах, без текста команды. Ядро, запущенное до этой сборки, поля не присылает. */
  waitingFor?: string | null;
  suggestion: string | null;
  doing: string | null;
  error: string | null;
  /** Действующие разрешения владельца «до конца запуска». Ядро, запущенное до этой сборки, поля не присылает. */
  grants?: { rule: string; tool: string }[];
  /** Запуску дан браузер владельца. Ядро, запущенное до этой сборки, поля не присылает. */
  browser?: boolean;
  /** Открытый лист опроса: ждёт ответов владельца, ход не держит. Ядро, запущенное до этой сборки, поля не присылает. */
  survey?: { id: string; title: string; count: number } | null;
  /** Id ведущего, чей это запуск: "jarvis" — Джарвис (и у старых журналов), иначе помощник. */
  lead: string;
  /** Уровень допуска, с которым запуск идёт сейчас (core/access.ts). Ядро до этой сборки поля не присылает. */
  access?: Access;
  /** Свой запуск ядра (утренний обход, принятое предложение): всегда Обычный, уровень вкладки его не трогает. */
  own?: true;
  /** Ждёт исполнителя другого ведущего в той же папке проекта: причина словами и тот запуск. */
  blockedBy?: { runId: string; text: string };
  /** Почему запуск ждёт старта — словами ядра (лимит, чужой исполнитель или память). Ядро, запущенное до этой сборки, поля не присылает. */
  queuedWhy?: string;
  /** Ждёт старта только из-за ресурса машины (память или долгая загрузка процессора): панель даёт «Запустить всё равно». */
  memWait?: true;
  guardWait?: string;
  /** Дерево процессов запуска: память, число процессов, процессор (% машины), самая тяжёлая программа, держит ли тормоз. */
  res?: { mb: number; procs: number; cpu: number | null; top: string; braked: boolean };
  /** MCP-серверы, которые ядро дало исполнителю, и подошедшие, но не данные — «имя (не дан: причина)»; нет поля — набор не выбирался (ручная сессия, старое ядро). */
  mcp?: string[];
  /** Ядро попросило исполнителя мягко остановиться (память, будильник ведущего по лимиту, просьба ведущего); снимается новым сообщением. */
  softStop?: { kind: "memory" | "limit" | "lead"; why: string; alarm?: string; at: number };
}

/** Будильник ведущего (AlarmView в core/alarms.ts): запись, условие и фаза словами ядра, нынешний замер окна. */
export interface AlarmView {
  id: string;
  lead: string;
  note: string;
  createdAt: number;
  expiresAt: number;
  cycles: number;
  when: { kind: "time"; atMs: number } | { kind: "window"; model: string; window: string; pct: number } | { kind: "reset"; model: string; window: string };
  engine: string | null;
  do: "wake" | "pause";
  onReset: boolean;
  phase: "armed" | "latched" | "done" | "expired" | "cancelled";
  hit?: { at: number; pct: number | null; resetsAt: number | null; runs: { id: string; title: string }[] };
  fired: number;
  endedAt?: number;
  why?: string;
  words: string;
  state: string;
  reading: { pct: number; at: number; resetsAt: number | null; fresh: boolean; group: string } | null;
}

/** Машина владельца для монитора: снимок и событие machine после каждого тика ядра. */
export interface MachineView {
  /** null — замер памяти не удался (данных нет) */
  freeGb: number | null;
  totalGb: number | null;
  floorGb?: number;
  cpuPct: number | null;
  alarm: boolean;
  reservedGb: number;
  runs: { runId: string; lead: string; title: string; gb: number; procs: number; cpu: number | null; top: string; braked: boolean }[];
}

/**
 * Ведущий — разговор уровня Джарвиса со своими исполнителями (договор шага 1 плана помощников).
 * Первым в снимке идёт Джарвис (id "jarvis", senior), дальше помощники по времени создания; закрытых в списке нет.
 */
export interface LeadView {
  id: string;
  name: string;
  senior: boolean;
  model: string;
  /** Пусто — «по умолчанию». */
  effort: string;
  /** Резервы владельца по порядку (core/route.ts). Ядро до Ф9 поля не присылает — резерва нет. */
  fallbacks?: string[];
  /** Маршрут следующего хода. Ядро до Ф9 поля не присылает — строки маршрута нет. */
  route?: RouteView;
  /** Уровень допуска вкладки (core/access.ts). Ядро до этой сборки поля не присылает — тогда Обычный. */
  access?: Access;
  /**
   * Проекты помощника в порядке выбора; пусто — свободный. Id, которого уже нет в списке проектов, панель пропускает.
   * Ядро до этой сборки поля не присылает (у него было projectId).
   */
  projectIds?: string[];
  about: string;
  createdAt: number;
  /** Текущий разговор; null только у Джарвиса до первой реплики. */
  runId: string | null;
  /** По старшинству: ошибка → ждёт владельца → работает (ход или исполнители) → тихо. */
  state: "error" | "waiting" | "working" | "idle";
  /** Чего ждёт, в нескольких словах, без текста команды. */
  waitingFor: string | null;
  workers: { working: number; queued: number; waiting: number };
  turnEndedAt: number | null;
  /** Письма от других ведущих, которых модель ещё не видела. Просмотр вкладки их не гасит: гасит ход ведущего. */
  unread: number;
  /** С этого времени сообщение начнёт новый разговор (автопересменка); null — не начнёт. Ядро до этой сборки поля не присылает. */
  handoffAt?: number | null;
  /** Контекст текущего разговора, токенов. */
  ctx?: number;
  /** До этого времени у поля ввода чип «разговор тяжёлый — пересменка сейчас дешёвая» (кэш тёплый); null — не нужен. */
  heavyUntil?: number | null;
}

/** Вопрос листа опроса (core/survey.ts). У открытого вопроса (text) вариантов нет; recommended — id варианта. */
export interface SurveyQuestion {
  id: string;
  text: string;
  why?: string;
  kind: "single" | "multi" | "text";
  options: { id: string; label: string; detail?: string }[];
  recommended?: string;
  recommendedWhy?: string;
}

/** Ответ на вопрос листа: отмеченные варианты, свой текст или «Реши сам». */
export interface SurveyAnswer {
  q: string;
  picked: string[];
  own?: string;
  delegated?: boolean;
}

/** Мини-ТЗ (core/survey.ts): решения с происхождением, ответы владельца дословно — текстом, который собрал код. */
export interface SpecData {
  title: string;
  project?: string;
  goal: string;
  decisions: { text: string; source: "said" | "chose" | "assumed"; quote?: string }[];
  out?: string[];
  done: string[];
  open?: string[];
  sheets: { id: string; title: string; answered: number; count: number }[];
  answers: string;
}

export interface AskQuestion {
  question: string;
  header: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
}

export interface SuggestedAction {
  label: string;
  hint?: string;
  reply?: string;
  href?: string;
  action?: "focus_picker" | "new_session" | "handoff";
  primary?: boolean;
}

export type RunItem =
  | { k: "user"; id: string; t: number; text: string; files?: FileRef[] }
  | { k: "text"; id: string; t: number; text: string; streaming: boolean }
  // images — картинки из ответа инструмента (что увидел агент): ссылки на копии, которые сохранило ядро; origin — откуда они;
  // imagesLost — почему часть не сохранена
  | { k: "tool"; id: string; t: number; name: string; target: string; status: "run" | "ok" | "err"; preview?: string; images?: FileRef[]; origin?: SeenOrigin; imagesLost?: string }
  | { k: "ask"; id: string; t: number; questions: AskQuestion[]; answers?: Record<string, string>; state: "open" | "answered" | "expired" }
  // runGrant — что с этой карточки можно разрешить до конца запуска: программы деплоя или сайт для загрузки файлов
  // (runGrantRule есть только у загрузки); hint — почему разрешение не подошло
  // runGrantWhat — у категории рутины (серверы, чтение вне проекта) что разрешается, словами: кнопка подписывается им
  | { k: "permission"; id: string; t: number; tool: string; title: string; detail: string; state: "open" | "allowed" | "denied" | "expired"; by?: Access; runGrant?: string[]; runGrantRule?: string; runGrantWhat?: string; hint?: string }
  // held — план утверждён, но правки ждут, пока в папке проекта закончит исполнитель другого ведущего (blockedBy в снимке)
  | { k: "plan"; id: string; t: number; plan: string; state: "open" | "approved" | "revise" | "expired"; feedback?: string; held?: true }
  // spec — мини-ТЗ, с которым пойдёт запуск: карточка показывает его текст. expired — помощник, чья карточка, закрыт
  | { k: "proposal"; role?: WorkerRole; id: string; t: number; projectId: string; project: string; task: string; title: string; model: string; requested?: string; selected?: string; offer?: { guard: string | null; access: Access }; effort?: string; mode: Mode; why: string; state: "open" | "started" | "declined" | "expired"; runId?: string; browser?: boolean; spec?: SpecData & { id: string } }
  // Черновик правок от консультанта; id — идентификатор черновика, по нему панель читает дифф. error — почему не собран, problem — почему клик не лёг на проект
  | { k: "draft"; id: string; t: number; consultant: string; title: string; projectId: string; project: string; task: string; state: "running" | "ready" | "failed" | "applied" | "reverted" | "declined"; effort?: string; summary?: string; files?: DraftFileView[]; patch?: FileRef; error?: string; problem?: string }
  | { k: "delegation"; outcome?: WorkResult; id: string; t: number; runId: string; projectId: string; project: string; title: string; role: WorkerRole; model: string; requested?: string; effort?: string; state: "queued" | "running" | "waiting" | "done" | "error" | "stopped"; summary?: string }
  | { k: "actions"; id: string; t: number; title?: string; items: SuggestedAction[]; picked?: number }
  // Лист опроса Джарвиса; closedWhy — почему закрыт без ответа (владелец, новый разговор)
  // wave — номер листа по задаче (второй — уточнение); у листов до 2026-11-25 его нет
  // carried — копия, перенесённая пересменкой из прошлого разговора: отдельно не рисуется, её называет карточка пересменки
  | { k: "survey"; id: string; t: number; title: string; intro?: string; project?: string; questions: SurveyQuestion[]; state: "open" | "answered" | "closed"; answers?: SurveyAnswer[]; extra?: string; finish?: boolean; closedWhy?: string; wave?: number; carried?: boolean }
  // Мини-ТЗ после опроса: в ленте Джарвиса с runs (кого запустили), копия — в ленте исполнителя; carried — как у листа
  | ({ k: "spec"; id: string; t: number; runs?: string[]; carried?: boolean } & SpecData)
  // Пересменка ведущего: что перенесено из прошлого разговора from и почему (why), pack — текст, который ушёл модели;
  // restored — разговор, в который владелец вернул прошлую сессию
  | { k: "handoff"; id: string; t: number; lead: string; from: string; why: "auto" | "manual"; ctx: number; pauseMin: number | null; summary: string; pack: string; said?: string[]; restored?: string; points?: string[]; program?: string }
  // Отчёт исполнителя или черновика в ленте ведущего: тот же текст, что ушёл модели; from — запуск или черновик.
  // wait — отчёт ещё ждёт остальных исполнителей (пачка отчётов): срок и кто его разберёт
  | { k: "report"; reportId?: string; attempt?: string; delivery?: keyof typeof deliveryLabels; id: string; t: number; from: string; title: string; text: string; wait?: { until: number; by: string; why?: string } }
  // Письмо между ведущими: копия у отправителя (out) и у получателя (in). state — только у входящего: unread — модель
  // получателя его не видела, read — ушло ей с ходом, moved — уехало в новый разговор получателя
  | { k: "letter"; id: string; t: number; from: string; fromName: string; to: string; toName: string; text: string; dir: "in" | "out"; state?: "unread" | "read" | "moved" }
  // grant — команда прошла по разрешению владельца «до конца запуска», а не по белому списку безопасных
  // by и rule — вызов пропустил уровень допуска вкладки (Авто или Турбо), а не белый список: какой уровень и по какому правилу
  | { k: "auto"; id: string; t: number; tool: string; command: string; label: string; grant?: string; by?: Access; rule?: string }
  | { k: "note"; id: string; t: number; tone: "plain" | "lime" | "amber" | "coral"; text: string }
  // Исполнители, оборванные перезапуском ядра: «Продолжить оборванные (N)» (core/runner.ts)
  | { k: "resume"; id: string; t: number; runs: { id: string; title: string; lead: string; wait?: boolean }[]; state: "open" | "done" | "expired"; started?: number }
  | { k: "result"; id: string; t: number; ms: number; turns: number; ctx: number; output: number };

/** Файл черновика правок в карточке: что с ним станет и сколько строк меняется. flag — файл что-то запускает или управляет агентами. */
export interface DraftFileView {
  path: string;
  kind: "create" | "modify" | "delete";
  added: number;
  removed: number;
  flag?: string;
}

/** Черновик правок целиком, как его отдаёт ядро по id: то же плюс дифф каждого файла. */
export interface DraftView {
  id: string;
  title: string;
  project: string;
  /** Папка проекта, куда ляжет черновик. */
  dir: string;
  task: string;
  summary: string;
  state: string;
  files: (DraftFileView & { diff: string })[];
}

// ---------- Вложения (байты и пути в панель не приходят: только ссылки) ----------

export type AttachmentKind = "image" | "pdf" | "text" | "file";
/** Ссылка на вложение в реплике владельца. */
export interface FileRef { id: string; name: string; kind: AttachmentKind; mime: string; size: number; width?: number; height?: number; pages?: number }
/** Откуда картинка, которую увидел агент: путь файла, адрес страницы в браузере, имя вложения владельца или инструмент. */
export interface SeenOrigin { kind: "file" | "browser" | "attachment" | "tool"; text: string }

/**
 * Полный шаг запуска по запросу (GET /api/runs/:id/steps/:toolId, core/transcript.ts StepView): вход и вывод целиком,
 * как их видел агент. ok — найден; running — ответа ещё нет; gone — данных нет, why — почему. Длинный вывод — начало
 * (output) и конец (outputTail), total — знаков всего (-1 — больше 16 МБ, не считали), source saved — Claude Code
 * сохранил вывод файлом, агент видел превью.
 */
export interface StepDetail {
  state: "ok" | "running" | "gone";
  why?: string;
  name?: string;
  command?: string;
  path?: string;
  url?: string;
  output?: string;
  outputTail?: string;
  total?: number;
  bytes?: number;
  err?: boolean;
  images?: number;
  source?: "transcript" | "saved";
  sub?: boolean;
}
/** Описание вложения из ядра. encoding — кодировка исходного текста; masked — сколько ключей хранилища заменено. */
export interface AttachmentMeta extends FileRef { encoding?: string; masked?: number; createdAt: number; sentAt?: number; gone?: number; preview?: string | null }

export interface TaskLine {
  id?: string;
  ref?: string;
  section: string;
  text: string;
  title: string;
  project: string | null;
  since: string | null;
  due: string | null;
  done: boolean;
  /** Снята как неактуальная («не актуально» перед датой закрытия). */
  dropped?: boolean;
  /** Варианты ответа пункта «Жду» — вопросы в формате листа опроса; пишет их Джарвис. */
  ask?: SurveyQuestion[];
  /** Имя помощника, который добавил пункт. Нет — пункт Джарвиса или владельца. */
  author?: string;
  /** Сохранённые отметки разбора: уйдут с моим следующим сообщением ведущему lead (id). */
  saved?: { lead: string; verdict?: "done" | "todo" | "drop"; note?: string; answers?: SurveyAnswer[] };
  /** Пункт ушёл ведущему lead разбором в at и ждёт его хода; cut — ход оборвался, пункт не разобран. */
  sent?: { lead: string; at: number; cut?: true };
}

export interface Reading {
  pct: number;
  at: number;
  /** usage — ответ Claude Code на запрос использования (без вызова модели). */
  source: "desktop" | "statusline" | "probe" | "run" | "usage";
}

/** Недельный лимит отдельной модели (свой у старшей модели). */
export interface ModelLimit extends Reading {
  name: string;
  resetsAt: number | null;
}

/** Лимит подписки одной программы-исполнителя по группам моделей. groups пуст — ещё не измерен. */
export interface EngineLimits {
  engine: string;
  /** Название программы. */
  title: string;
  /** Чья подписка: «Google». */
  account: string;
  /** Подписка словами человека: «Gemini», «ChatGPT». Нет поля — ядро старше панели. */
  name?: string;
  /** Порог лимита программы (%); null или нет поля — ядро его не передало. */
  guardPct?: number | null;
  groups: {
    group: string;
    models: string[];
    /**
     * pct — израсходовано; ms — длина окна, если ядро её знает; fresh — замер из нынешнего окна на момент ответа ядра;
     * history — процент во времени за три недели (нет поля — ядро старше панели).
     */
    windows: { window: string; label: string; ms: number | null; pct: number; at: number; resetsAt: number | null; fresh: boolean; history?: { t: number; pct: number }[] }[];
  }[];
  probe: { running: boolean; lastError: string | null; lastAt: number | null };
}

export interface Limits {
  weekly: Reading | null;
  fiveHour: Reading | null;
  resetsAt: number | null;
  /** Нет поля — ядро старше панели и лимиты моделей ещё не отдаёт. */
  models?: ModelLimit[];
  /** Лимиты включённых программ-исполнителей не Claude. Нет поля — ядро старше панели; выключенной программы здесь нет. */
  engines?: EngineLimits[];
  /** Пороги Claude (%): общий недельный и своего лимита старшей модели. Нет поля или null — ядро их не передало. */
  guards?: { weekly: number; model: number } | null;
  history: { t: number; pct: number }[];
  probe: { running: boolean; lastError: string | null; lastAt: number | null };
}

export interface ProjectSummary {
  id: string;
  name: string;
  /** Имя страницы Джарвиса и проекта в TASKS.md; ядро до этой сборки поля не присылает. */
  slug?: string | null;
  path: string | null;
  kind: "documents" | "external" | "group";
  group: string | null;
  status: ProjectStatus;
  hasProjectMd: boolean;
  hasClaudeMd: boolean;
  hasMemory: boolean;
  about: string | null;
  where: string | null;
  stage: [number, number] | null;
  git: { branch: string | null; changedAt: number | null } | null;
  lastAt: number | null;
  replies: number;
  outputTokens: number;
  weeks: number[];
  sessions: number;
  brief: { now: string | null; next: string | null; you: string | null; source: "project" | "jarvis"; at: number | null } | null;
  stages: string[];
  mdChangedAt: number | null;
  stale: { sessions: number; commits: number } | null;
}

export interface TimelineEvent {
  t: number;
  kind: "session" | "commit";
  title: string;
  detail: string | null;
  href: string | null;
}

/**
 * Маршрут (core/route.ts) словами ядра: модель, на которой пойдёт ход или запуск, и её подпись (null — отказ), почему не
 * выбор (пусто — идёт выбор), until — когда откроется выбор, закрытый квотой; waiting — резерва нет, ждёт сброса выбора.
 */
export interface RouteView {
  model: string | null;
  label?: string;
  why: string;
  until?: number;
  waiting?: true;
}

export interface Settings {
  morning: { enabled: boolean; time: string };
  lastMorning: string | null;
  jarvisModel: string;
  /** Резервы Джарвиса по порядку (core/route.ts). Ядро до Ф9 поля не присылает — резерва нет. */
  jarvisFallbacks?: string[];
  inspectModel: string;
  /** Уровни мышления: Джарвиса, исполнителей и разведки. Пустая строка — по умолчанию. Ядро до этой сборки полей не присылает. */
  jarvisEffort?: string;
  workerEffort?: string;
  inspectEffort?: string;
  autonomy: AutonomyMode;
  limitGuardPct: number;
  /** Порог своего лимита старшей модели; null или нет поля — как общий порог. */
  topGuardPct?: number | null;
  /** Консультаций старшей модели на задачу исполнителя, 0 — выключено. Ядро до этой сборки поля не присылает. */
  consultCap?: number;
  /** Порог лимита подписки программ-исполнителей не Claude. Ядро до этой сборки поля не присылает. */
  engineGuardPct?: number;
  autoChainLimit: number;
  /** Выключатели «Арсенала». Ядро до этой сборки поля не присылает — тогда выключателей на странице нет. */
  arsenal?: ArsenalPrefs;
  /** Автопересменка ведущих: выключатель, порог контекста и порог чипа тяжёлого разговора (0 — выключен), в токенах. Ядро до этой сборки поля не присылает. */
  autoHandoff?: { enabled: boolean; minCtx: number; heavyCtx?: number };
  /** Пачка отчётов: сколько минут готовый отчёт ждёт остальных исполнителей ведущего; 0 — выключено. Ядро до этой сборки поля не присылает. */
  reportWaitMin?: number;
  /** Предел шагов на ход у исполнителя с правками; разведке и плану — их доля (1/6 и 7/30). Ядро до этой сборки поля не присылает. */
  workerTurns?: number;
  /** Сжимать контекст исполнителя после стольких тысяч токенов; 0 — окно выбирает Claude Code. Ядро до этой сборки поля не присылает. */
  workerCompactK?: number;
  /** Подсказка следующей реплики под лентой Джарвиса и помощников. Ядро до этой сборки поля не присылает. */
  leadSuggestions?: boolean;
  /** Исполнитель ждёт старта, пока свободной памяти меньше стольких ГБ; 0 — не ждёт. Ядро до этой сборки поля не присылает. */
  memFloorGb?: number;
  /** Папка памяти, выбранная владельцем; нет — обычное место. Работает после перезапуска ядра, до него отличается от FoldersView.memory. */
  memoryDir?: string;
  projectStatus: Record<string, Exclude<ProjectStatus, "active">>;
  /** Сайты, страницы которых Джарвис открывает без вопроса. */
  webDomains?: string[];
  /** Браузер агентов (профиль Chrome «Агенты Jarvis»): выключатель. Ядро до этой сборки поля не присылает. */
  browser?: { on: boolean };
  /** Консультанты из реестра ядра: по этому списку рисуются выключатели «Второе мнение». */
  consultantList?: ConsultantInfo[];
  /** Программы из реестра ядра, с Claude Code: по этому списку рисуются выключатели. Ядро до этой сборки поля не присылает. */
  engineList?: EngineInfo[];
  /** «Коротко» по проектам: очередь, последняя ошибка и почему ждут (выключен Claude Code); waiting считает ядро. */
  briefs?: { pending: number; lastError: string | null; waiting?: string | null };
  /** Почему утренний обход ждёт (программа его модели выключена); null — не ждёт. Ядро до этой сборки поля не присылает. */
  morningWait?: string | null;
  /** Основная подписка: id программы; пусто — первая включённая. На ней всё, что стоит на «авто». */
  mainEngine?: string;
  /** Выбор владельца по ролям; что из него вышло, говорит Snapshot.roles. */
  roles?: Record<RoleId, RolePick>;
  /** Первый запуск пройден. false — панель показывает мастер. */
  setupDone?: boolean;
  /** Раз в день сверять версии программ. */
  updateCheck?: boolean;
}

/** Уровень модели — core/engines/tiers.ts: старшая, рабочая, лёгкая. */
export type ModelTier = "top" | "mid" | "low";

/** Роли — core/roles.ts: кто на чём работает. */
export type RoleId = "lead" | "helper" | "work" | "plan" | "inspect" | "review" | "consult" | "service" | "morning";
export interface RolePick {
  /** Пусто — авто; иначе «codex/tier:mid», «tier:mid» или имя модели. */
  model: string;
  /** Пусто — авто: совет программы для этой роли, а нет совета — уровень самой модели. */
  effort: string;
  /** Резервы по порядку: на них роль переходит, когда кончился лимит. Пусто — ждать сброса. */
  fallbacks: string[];
}
export interface RoleView {
  id: RoleId;
  title: string;
  about: string;
  /** Уровень, который даёт «авто». */
  tier: ModelTier;
  pick: RolePick;
  /** На чём роль работает прямо сейчас; null — работать не на чем. */
  now: { engine: string; engineTitle: string; model: string; modelLabel: string; tier: ModelTier | null; effort: string; effortFrom: "owner" | "advice" | "model"; why?: string } | null;
  /** Почему роль сейчас не сможет работать, словами владельцу. */
  problem: string | null;
  /** Совет по уровню мышления: «medium — …». */
  advice: string | null;
}

/** Папки — core/paths.ts. */
export interface FolderState {
  path: string;
  ok: boolean;
  /** Почему папка недоступна или сколько в ней проектов. */
  note: string | null;
}
export interface FoldersView {
  code: string;
  memory: string;
  /** Откуда взят путь памяти: переменная окружения, настройка, папка кода, умолчание. */
  memoryFrom: "env" | "settings" | "repo" | "default";
  /** Что не так с папкой памяти, словами ядра: пропала, не годится, не заведена. Ядро до этой сборки поля не присылает. */
  memoryProblem?: string | null;
  roots: FolderState[];
  dirs: FolderState[];
}

/** Обновления программ — core/updates.ts. */
export type UpdateId = "sdk" | "claude" | "codex" | "agy" | "jarvis";
export interface UpdateItem {
  id: UpdateId;
  title: string;
  installed: string | null;
  latest: string | null;
  /** Версия, с которой проверен этот Jarvis. */
  tested: string | null;
  behind: boolean;
  /** Сменилась первая цифра: читать список изменений перед обновлением. */
  major: boolean;
  command: string;
  notesUrl: string;
  note: string | null;
}
export interface UpdatesView {
  on: boolean;
  items: UpdateItem[];
  checkedAt: number | null;
  error: string | null;
  /** О чём ещё не говорили владельцу: у этих строк показать уведомление. */
  fresh: UpdateId[];
}

/** Внешняя модель, которую Джарвис может спросить. Включает её только владелец. */
export interface ConsultantInfo {
  id: string;
  title: string;
  /** Кому уходят вопрос и контекст. */
  sendsTo: string;
  enabled: boolean;
  usedToday: number;
  /** Потолок вызовов в день, который поставил владелец; null — потолка нет. */
  dailyCap: number | null;
  /** Уровни мышления консультанта и тот, с которым уйдёт вопрос без параметра. Пусто — уровней нет. */
  efforts: { id: string; title: string }[];
  effort: string;
  continues: boolean;
  readsProject: boolean;
  /** Умеет ли консультант готовить черновики правок и включил ли это владелец. Ядро до этой сборки полей не присылает. */
  drafts?: boolean;
  draftsOn?: boolean;
  /** Сколько разговоров с консультантом ядро сейчас хранит. */
  conversations: number;
  /** Остаток лимита подписки, как его отдал сам сервис; null — ещё не читали или сервис не отдал. */
  seesLimits: boolean;
  limits: ConsultantLimit[] | null;
  limitsAt: number | null;
}

export interface ConsultantLimit {
  /** Окно лимита словами: «5 часов», «неделя». */
  window: string;
  remainingPct: number;
  resetsAt: number | null;
}

/**
 * Модель из списка ядра и уровни мышления, которые у неё есть. Что модель умеет, считает ядро, панель только показывает:
 * group — программа, которая её ведёт; leadWhy — почему модель не годится ведущему и разведке (нет поля — годится);
 * classifier: false — своего второго слоя одобрения у программы нет; spend — какой лимит тратит; plan: false — нет
 * режима «Сначала план»; browser: false — браузер владельца не даётся. Ядро до этой сборки этих полей не присылает.
 */
export interface ModelOption {
  value: string;
  label: string;
  hint: string;
  efforts?: readonly string[];
  group?: string;
  leadWhy?: string;
  classifier?: boolean;
  spend?: string;
  plan?: boolean;
  browser?: boolean;
  /** Уровень модели по реестру ядра: старшая, рабочая, лёгкая; null — не объявлен. */
  tier?: ModelTier | null;
  /** Строка — ссылка на уровень («tier:mid»): ядро разбирает её в модель уровня сейчас, подпись называет её. */
  ref?: boolean;
  /** Свой недельный лимит модели (у старшей), как его называет ядро: по нему значок «свой лимит», а не по имени. */
  ownLimit?: string;
  /** Не входит в тариф подписки: расход списывает отдельные деньги. Почему — в hint. */
  paid?: true;
}

/** Программа из реестра ядра (Claude Code тоже): по этому списку рисуются выключатели. */
export interface EngineInfo {
  id: string;
  title: string;
  /** Подписка, как её зовёт человек: «Gemini» у Antigravity CLI. Известно и у выключенной. Ядро до этой сборки поля не присылает. */
  name?: string;
  about: string;
  on: boolean;
  /** Программа ведёт разговор ведущего: выключатель называет её саму, а не «исполнителей на ней». */
  lead?: boolean;
  /** Программа отдаёт лимит своей подписки: к ней относится общий порог «Лимит программ». Ядро старше этой сборки поля не присылает. */
  limited?: boolean;
  /** Есть карточка подписки (вход, тариф, лимиты). Ядро старше этой сборки поля не присылает. */
  card?: boolean;
  /** Свой порог лимита подписки (%); нет — действует общий «Лимит программ». */
  guardPct?: number;
  /** Назначение уровней моделей, которое владелец меняет здесь: семья на уровне (null — без уровня) и семьи на выбор. */
  tiers?: { picks: Record<ModelTier, string | null>; families: string[] };
}

/** Карточка подписки программы — EngineStatus в core/engines/types.ts. */
export interface EngineStatus {
  /** Программа есть на компьютере. */
  installed?: boolean;
  /** Чем поставить и чем войти, словами: команда или ссылка. login null — вход есть в самой карточке. */
  setup?: { install: string; login: string | null };
  version: string | null;
  account: { kind: string; email: string | null; plan: string | null } | null;
  /** Почему с подпиской работать нельзя, словами ядра: вошли не так или программа не ответила. */
  problem: string | null;
  /** Программа ответила, что не вошла или вошла не подпиской (причина — в problem); null — вошла или спросить не вышло. Ядро до этой сборки поля не присылает. */
  auth?: string | null;
  login: { pending: boolean; error: string | null };
  windows: { group: string; window: string; usedPct: number; resetsAt: number | null }[];
  warning: string | null;
  sandbox: { ready: boolean; text: string } | null;
  models: string[];
  /** Какая модель сейчас ведёт каждый уровень (null — каталога нет или семьи в нём нет). */
  tiers?: { tier: ModelTier; family: string | null; model: string | null }[];
  at: number;
}

export interface Indexing {
  running: boolean;
  done: number;
  total: number;
  lastScanMs: number;
  firstRun: boolean;
}

export interface SystemInfo {
  pid: number;
  startedAt: number;
  managed: boolean;
  coreOutdated: boolean;
  /** Что владельцу нужно знать о самом ядре, готовыми словами. Ядро до этой сборки поля не присылает. */
  problems?: string[];
}

export interface Snapshot {
  generatedAt: number;
  contextWindow: number;
  limits: Limits | null;
  live: Live[];
  projects: ProjectSummary[];
  sessions: SessionSummary[];
  activity: Record<string, { replies: number; sessions: number }>;
  rhythm: { today: number[]; yesterday: number[] };
  totals: { sessions: number; replies: number; outputTokens: number; projects: number; withMap: number };
  arsenal: { skills: number; agents: number; mcp: number; plugins: number } | null;
  indexing: Indexing;
  runs: RunView[];
  /** Машина владельца. Ядро, запущенное до этой сборки, поля не присылает. */
  machine?: MachineView;
  /** Ведущие: Джарвис первым, дальше помощники. */
  leads: LeadView[];
  /** Будильники ведущих, свежие сверху; законченные держатся сутки. Ядро до будильников поля не присылает. */
  alarms?: AlarmView[];
  tasks: TaskLine[];
  settings?: Settings;
  system?: SystemInfo;
  roles?: RoleView[];
  folders?: FoldersView;
  updates?: UpdatesView;
}

export type Item =
  | { k: "prompt"; i: number; t: number; text: string }
  | { k: "text"; i: number; t: number; text: string; model?: string; ctx?: number }
  | { k: "thinking"; i: number; t: number; chars: number }
  | { k: "tool"; i: number; t: number; id: string; name: string; target: string }
  | { k: "result"; i: number; id: string; err: boolean; preview: string; bytes: number }
  | { k: "compact"; i: number; t: number; pre: number | null };

export interface Page {
  total: number;
  from: number;
  to: number;
  items: Item[];
}

/** Карточка скилла — SkillCard в core/arsenal.ts: одно имя, сколько бы копий ни лежало на диске. */
export interface SkillCard {
  name: string;
  description: string;
  scope: "project" | "user" | "agents" | "plugin" | "account";
  owner: string | null;
  place: string;
  also: string[];
  state: "on" | "off" | "conflict";
  differs: boolean;
  offBy?: "jarvis" | "claude";
  auto: boolean;
  programs: string[];
  keptIn: string[];
  uses: number;
  lastUsedAt: number | null;
}

/** Карточка MCP-сервера — McpCard в core/arsenal.ts. */
export interface McpCard {
  name: string;
  transport: string;
  scope: "jarvis" | "user" | "local" | "project" | "desktop" | "builtin";
  owner: string | null;
  also: string[];
  state: "on" | "off" | "dead";
  always: boolean | null;
  programs: string[];
}

/** Выключатели «Арсенала» — ArsenalPrefs в core/schedule.ts. */
export interface ArsenalPrefs {
  skillsOff: string[];
  mcpOff: string[];
  mcpAlways: string[];
}

export interface Arsenal {
  skills: SkillCard[];
  agents: { name: string; description: string; model: string | null }[];
  mcp: McpCard[];
  plugins: { id: string; name: string; marketplace: string; version: string | null; enabled: boolean; project: string | null; uses: number; lastUsedAt: number | null }[];
  /** Длина списка личных скиллов у программ и её потолок, знаков; cut — сколько скиллов не вошло. */
  listing: { title: string; chars: number; cap: number; cut: number }[];
  /** Что почистить руками — словами ядра. */
  advice: string[];
}

// ---------- Хранилище ключей (значения в панель не приходят никогда) ----------

export type GrantStatus = "ok" | "old" | "changed" | "missing" | "no-file" | "exposed" | "unreadable" | "unknown";
export interface KeyGrant { projectId: string; project: string; file: string; varName: string; at: number; status: GrantStatus; problem?: string }
export interface KeyView { id: string; name: string; service: string; label: string; createdAt: number; updatedAt: number; expiresAt: string | null; daysLeft: number | null; tail?: string; grants: KeyGrant[] }
export interface KeysPayload { state: "empty" | "loading" | "ready" | "locked"; lockReason: string | null; keys: KeyView[] }
export interface GrantPlan { keyId: string; keyName: string; projectId: string; project: string; dir: string; file: string; varName: string; existing: "none" | "same" | "old" | "jarvis" | "foreign"; replacesKey?: string; problem: string | null }
export interface LineResult { project: string; file: string; result: string }
