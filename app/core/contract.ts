// Договор ядра управления: что Control берёт снаружи, что отдаёт панели и что принимает от неё. Только типы — их берут
// и сам Control, и модули, которым класс не нужен.
import type { Access } from "./access.ts";
import type { Attachments } from "./attachments.ts";
import type { Changes } from "./changes.ts";
import type { Consultants } from "./consult.ts";
import type { Drafts } from "./drafts.ts";
import type { ClaudeDeps } from "./engines/claude.ts";
import type { Tier } from "./engines/tiers.ts";
import type { Engine, EngineLimit } from "./engines/types.ts";
import type { EngineLimitsView, Limits, Measured } from "./limits.ts";
import type { FoldersPatch } from "./folders.ts";
import type { SessionRecord } from "./history.ts";
import type { Machine } from "./machine.ts";
import type { McpConfig } from "./mcp.ts";
import type { ModeView } from "./mode-rights.ts";
import type { Project } from "./projects.ts";
import type { Resources } from "./resources.ts";
import type { Verdict } from "./review.ts";
import type { Mode, RunItem, WorkerRole } from "./run-types.ts";
import type { RoleId, RolePick } from "./roles.ts";
import type { ArsenalPrefs, AutonomyMode, ProjectStatus, Settings } from "./schedule.ts";
import type { Thumbs } from "./thumbs.ts";
import type { Vault } from "./vault.ts";
import type { Viewer } from "./viewer.ts";

/** Ответ ядра на разбор «От тебя»: отправку (sent, to) или сохранение (saved — сколько ждёт следующего сообщения, по ведущим). */
export interface ReviewOutcome {
  id: string | null;
  closed: { title: string; verdict: Verdict }[];
  sent: number;
  kept: number;
  missing: string[];
  to?: { id: string; name: string; count: number }[];
  saved?: { id: string; name: string; count: number }[];
}

export interface ControlNotice {
  tone: "lime" | "amber" | "coral" | "plain";
  title: string;
  detail?: string;
  href?: string;
  /** drawer — открыть ленту Джарвиса; pause-heavy — кнопка владельца «Приостановить самых тяжёлых» (тревога памяти). */
  action?: "drawer" | "pause-heavy";
}

/** Папки памяти и проектов (FoldersPatch) — только из панели владельца: в self_config этих полей нет. */
export interface SettingsPatch extends FoldersPatch {
  morning?: Partial<Settings["morning"]>;
  /** Основная подписка: id включённой программы, пусто — первая включённая. Только из панели владельца: в self_config этого поля нет. */
  mainEngine?: string;
  /**
   * Роли (core/roles.ts): названные поля меняются, остальные остаются. Пустая модель и пустое мышление — «авто». self_config
   * меняет отсюда только модель и мышление (selfRoles в core/role-desk.ts), резервы — только панель владельца.
   */
  roles?: Partial<Record<RoleId, Partial<RolePick>>>;
  /** Все роли разом: auto — всё на «авто», split — разделить обязанности между подписками. Только из панели владельца. */
  rolesPreset?: "auto" | "split";
  /** Первый запуск пройден. Только из панели владельца. */
  setupDone?: boolean;
  autonomy?: AutonomyMode;
  limitGuardPct?: number;
  /** Порог своего лимита старшей модели; null — как общий. Только из панели владельца: в self_config этого поля нет. */
  topGuardPct?: number | null;
  /** Консультаций старшей модели на запуск исполнителя, 0 — выключено. Только из панели владельца: в self_config этого поля нет. */
  consultCap?: number;
  /** Порог защиты лимита подписки движков, которые отдают его сами (Google у Antigravity). Только из панели владельца: в self_config этого поля нет. */
  engineGuardPct?: number;
  /** Уровень допуска вкладки Джарвиса (core/access.ts). Только из панели владельца — через setAccess: в self_config этого поля нет. */
  jarvisAccess?: Access;
  autoChainLimit?: number;
  /** Полный список разрешённых сайтов. Только из панели владельца: в self_config этого поля нет. */
  webDomains?: string[];
  /**
   * Настройки консультантов: id → включить или выключить, уровень мышления, потолок вызовов в день (null — снять).
   * Только из панели владельца: в self_config этого поля нет.
   */
  consultants?: Record<string, { on?: boolean; effort?: string; dailyCap?: number | null; drafts?: boolean }>;
  /** Браузер агентов: выключатель. Только из панели владельца: в self_config этого поля нет. */
  browser?: { on?: boolean };
  /** Движки исполнителя: id → включить или выключить. Только из панели владельца: в self_config этого поля нет. */
  engines?: Record<string, { on?: boolean }>;
  engineMinEffort?: Record<string, string>;
  /** Назначение уровней моделей движка: id → уровень → семья или null; null вместо объекта — вернуть умолчание реестра. Только из панели владельца: в self_config этого поля нет. */
  engineTiers?: Record<string, Partial<Record<Tier, string | null>> | null>;
  /** Свой порог лимита движка: id → порог или null (вернуть порог реестра). Только из панели владельца: в self_config этого поля нет. */
  engineGuards?: Record<string, number | null>;
  /** Автопересменка ведущих: выключатель, порог контекста и порог чипа тяжёлого разговора (core/handoff.ts). Только из панели владельца: в self_config этого поля нет. */
  autoHandoff?: { enabled?: boolean; minCtx?: number; heavyCtx?: number };
  /** Пачка отчётов: минут ожидания остальных исполнителей, 0 — выключено. Только из панели владельца: в self_config этого поля нет. */
  reportWaitMin?: number;
  /** Предел шагов на ход у исполнителя с правками. Только из панели владельца: в self_config этого поля нет. */
  workerTurns?: number;
  /** Окно автосжатия исполнителя в тысячах токенов, 0 — не передавать. Только из панели владельца: в self_config этого поля нет. */
  workerCompactK?: number;
  /** Подсказка следующей реплики у ведущих. Только из панели владельца: в self_config этого поля нет. */
  leadSuggestions?: boolean;
  /** Запуск ждёт, пока свободной памяти меньше стольких ГБ; 0 — не ждёт. Только из панели владельца: в self_config этого поля нет. */
  memFloorGb?: number;
  /** Выключенные скиллы и серверы MCP, серверы для каждого исполнителя. Только из панели владельца: в self_config этого поля нет. */
  arsenal?: Partial<ArsenalPrefs>;
  /** Проверка версий программ раз в сутки. Только из панели владельца: в self_config этого поля нет. */
  updateCheck?: boolean;
  autoCleanup?: boolean;
}

/**
 * Модель в списке панели и уровни мышления, которые у неё есть (пусто — модель уровней не поддерживает). Что модель
 * умеет как исполнитель, панель берёт отсюда, а не из имени: group — программа, которая её ведёт; jarvis — годится
 * Джарвису и утреннему обходу; plan — есть режим плана и разведка; browser — можно дать браузер владельца.
 * tier — уровень модели по реестру движка (null — не объявлен, нет поля — у движка уровней нет); ref — строка-ссылка
 * на уровень («tier:mid»): её значение разбирает ядро, label называет модель уровня сейчас. ownLimit — свой недельный
 * лимит модели («Fable»): по нему панель ставит значок, а не по имени.
 */
export interface ModelOption {
  value: string;
  label: string;
  hint: string;
  /** Уровни мышления, которые на модели можно включить хоть где-то. Все режимы с ценой и причинами — modes. */
  efforts: string[];
  minEffort?: string;
  modes: ModeView[];
  group: string;
  /** Почему модель не годится ведущему и модели разведки (leadProblem); нет поля — годится. Считает ядро, панель только показывает. */
  leadWhy?: string;
  /** У программы свой второй слой одобрения в режиме auto (traits.classifier); нет — всё решает ядро. */
  classifier: boolean;
  /** Какой лимит тратит модель, словами для подписи: «свой лимит Fable», «лимит Google», «общий недельный лимит». */
  spend: string;
  plan: boolean;
  browser: boolean;
  tier?: Tier | null;
  ref?: boolean;
  ownLimit?: string;
  /** Не входит в тариф подписки: расход списывает отдельные деньги (Engine.paid). Почему — в hint. */
  paid?: true;
}

/** Движок исполнителя в настройках панели: по этому списку рисуются выключатели. */
export interface EngineInfo {
  id: string;
  /** Подписка, как её зовёт человек (Engines.subscriptionName): панель называет ею и выключенную программу. */
  name: string;
  title: string;
  about: string;
  on: boolean;
  /** Программа ведёт разговор ведущего (traits.lead): выключатель называет программу, а не «исполнителей на ней». */
  lead: boolean;
  /** Программа отдаёт лимит своей подписки (Engine.limits): к ней относится общий порог engineGuardPct. */
  limited: boolean;
  /** У программы есть карточка подписки (вход, тариф, лимиты): панель рисует её под выключателем. */
  card: boolean;
  /** Свой порог лимита подписки (%), у движка со своим порогом в реестре; нет — действует общий engineGuardPct. */
  guardPct?: number;
  minEffort?: string;
  /** Назначение уровней, которое владелец меняет в настройках: семья на каждом уровне (null — без уровня) и семьи на выбор. */
  tiers?: { picks: Record<Tier, string | null>; families: string[] };
}

/**
 * Маршрут для панели (routeWords): фактическая модель и её подпись (null — отказ), почему не выбор (пусто — идёт выбор),
 * until — когда откроется выбор, закрытый квотой; waiting — подходящего резерва нет, ход или запуск ждёт сброса выбора.
 */
export interface RouteView {
  modelVersion?: string;
  model: string | null;
  label?: string;
  why: string;
  until?: number;
  waiting?: true;
}

/**
 * Ведущий в снимке панели (договор шага 1 плана помощников). state — по старшинству: error → waiting → working → idle.
 * «Закончил» и «непрочитано» считает панель по turnEndedAt.
 */
export interface LeadView {
  id: string;
  name: string;
  senior: boolean;
  model: string;
  effort: string;
  /** Резервы владельца по порядку (core/route.ts): пусто — резерва нет. */
  fallbacks: string[];
  /** Маршрут следующего хода (routeWords): фактическая модель, почему не выбор и когда выбор откроется. */
  route: RouteView;
  /** Проекты помощника в порядке выбора; пусто — свободный. Исчезнувший из списка проектов id здесь остаётся, панель его пропускает. */
  projectIds: string[];
  about: string;
  /** Уровень допуска вкладки (core/access.ts): с ним идут разговор ведущего и его исполнители. */
  access: Access;
  createdAt: number;
  runId: string | null;
  state: "error" | "waiting" | "working" | "idle";
  waitingFor: string | null;
  workers: { working: number; queued: number; waiting: number };
  turnEndedAt: number | null;
  /** Письма от других ведущих, которых модель этого ведущего ещё не видела (шаг 3). Просмотр вкладки владельцем их не гасит. */
  unread: number;
  /**
   * Автопересменка (core/handoff.ts): с этого времени сообщение владельца начнёт новый разговор; null — не начнёт
   * (выключена, контекст ниже порога, занят, лист, «Остаться в старом»). ctx — контекст текущего разговора.
   */
  handoffAt: number | null;
  ctx: number;
  /** Чип «разговор тяжёлый — пересменка сейчас дешёвая» стоит до этого времени (кэш тёплый); null — не стоит (heavyUntil в core/handoff.ts). */
  heavyUntil: number | null;
}

export interface ControlDeps {
  emit: (type: "runs" | "run-item" | "navigate" | "tasks" | "leads" | "alarms" | "roles" | "models", payload: unknown, transient?: boolean) => void;
  projects: () => Project[];
  liveState: () => unknown;
  searchSessions: (q: string, limit: number) => string;
  /** Запись сессии из индекса истории: из неё продолжают разговор (core/resume.ts). Нет — продолжать нечего. */
  sessionRecord?: (id: string) => SessionRecord | undefined;
  buildPages: () => Promise<string>;
  /** Показания из события лимита запуска: общее недельное окно и окна отдельных моделей (Fable). */
  onRateLimit: (m: Measured) => void;
  settings?: () => Settings;
  applySettings?: (patch: SettingsPatch) => Promise<Settings>;
  applyProjectStatuses?: (updates: { id: string; status: ProjectStatus }[]) => Promise<void>;
  /** Запомнить сайт, который владелец разрешил кликом по карточке. */
  allowDomain?: (host: string) => void;
  weeklyLimitPct?: () => number | null;
  onNotice?: (n: ControlNotice) => void;
  /** Список проблем ядра управления (Control.problems) изменился: журнал не читается или не пишется. */
  onProblems?: () => void;
  /**
   * Память машины (core/machine.ts): без неё запуск по памяти не ждёт и тревоги нет — так в проверках, которые не про
   * память, настоящая память машины их не трогает.
   */
  machine?: Machine;
  /**
   * Ресурсы запусков (core/resources.ts): деревья процессов, брони, тормоз, снятие дерева. Нет, а machine есть — модуль
   * строится в памяти без файла учёта и без снятия процессов (проверки про память).
   */
  resources?: Resources;
  /**
   * Файл настроек Claude Code владельца (~/.claude.json), откуда ядро берёт MCP-серверы для набора исполнителя
   * (core/mcp.ts). Нет — набор не выбирается и исполнитель получает серверы как раньше (проверки не про MCP).
   */
  mcpConfig?: string;
  /** Серверы MCP только для Jarvis (~/.jarvis/mcp.json); при совпадении имён сильнее mcpConfig. Нет — второго источника нет. */
  mcpOwn?: string;
  /** Обёртка браузера агентов из этого репозитория: предлагается, когда своего chrome-devtools у владельца нет. */
  builtinBrowser?: McpConfig;
  /** Домашняя папка, где лежат скиллы (core/skills.ts). Нет — скиллы запускам не раздаются (проверки не про них). */
  skillsHome?: string;
  /** Хранилище ключей владельца: Джарвис видит имена и выдачи, значения — никогда. */
  vault?: Vault;
  /** Вложения владельца: модели получают их блоками в сообщении, инструментом attachment или копией в папке проекта. */
  attachments?: Attachments;
  /** Файлы с диска для карточек в разговоре (show_files) и их миниатюры. Без них инструмент отвечает отказом. */
  viewer?: Pick<Viewer, "toShow">;
  thumbs?: Pick<Thumbs, "get">;
  /** Внешние модели-консультанты. Без них инструмент consult отвечает отказом, остальное работает как обычно. */
  consultants?: Consultants;
  /** Черновики правок от консультантов. Без хранилища инструмент draft отвечает отказом. */
  drafts?: Drafts;
  /** Журнал правок исполнителей (core/changes.ts): без него разбор изменений показывает дифф без возврата. */
  changes?: Changes;
  /** Подмена Agent SDK у движка Claude Code в проверках. */
  query?: ClaudeDeps["query"];
  /** Готовый список движков вместо штатного. Подмена в проверках: чужая программа из них не запускается. */
  engines?: Engine[];
  /**
   * Нынешний процент своего недельного лимита модели по его имени из реестра движка («Fable») или null: не измерен
   * либо замер старше окна.
   */
  modelLimitPct?: (name: string) => number | null;
  /** Последние строки лимита включённых движков, которые отдают его сами (core/limits.ts): по ним работает их порог. */
  engineLimits?: () => readonly EngineLimitsView[];
  /** Последние замеры программы по умолчанию (Claude Code): общая неделя, «5 часов» со сроком, свои лимиты моделей — окна будильников. */
  claudeLimits?: () => Pick<Limits, "weekly" | "fiveHour" | "resetsAt" | "models"> | null;
  /** Ход исполнителя движка, который отдаёт лимит, кончился: ядро может уточнить его лимит (не чаще своего промежутка). */
  onEngineTurn?: (engineId: string) => void;
  /** Включённый движок отдал лимит по чужому запросу: записать как его замер. */
  onEngineLimits?: (engineId: string, list: EngineLimit[]) => void;
  /** Пауза перед повтором хода после перегрузки сервера модели. Подмена в проверках. */
  retryPauseMs?: number;
  /** Пауза перед автопродолжением исполнителя после лимита ходов. Подмена в проверках. */
  resumePauseMs?: number;
  /** Потолок ожидания фоновой команды исполнителя и запас до нового хода после неё. Подмена в проверках. */
  bgWaitMs?: number;
  bgGraceMs?: number;
  /** Ход по Workflow, закончившемуся посреди реплики, и подтверждение его остановки (FLOW_GRACE_MS, FLOW_STOP_MS в core/runner.ts). Подмена в проверках. */
  flowGraceMs?: number;
  flowStopMs?: number;
  /** Пауза перед повтором запроса списка субагентов у программы. Подмена в проверках. */
  agentsRetryMs?: number;
  /** Окно склейки отчётов исполнителей, мс. Подмена в проверках: ноль — отчёт уходит сразу. */
  reportGapMs?: number;
  /** Хранить запуски в %LOCALAPPDATA%\Jarvis\runs. Проверки выключают: иначе их запуски попадают в панель. */
  persist?: boolean;
  /** Папка памяти Джарвиса (agent/): при пересменке ядро убирает в ней старые закрытые задачи и называет Джарвису разросшиеся заметки. Не задана — уборки нет. */
  agentDir?: string;
  /** Файл профилей помощников (leads.json). Не задан — помощники живут только в памяти, после перезапуска есть один Джарвис. */
  leadsFile?: string;
  /** Ящик отчётов (core/outbox.ts): отчёты, которые ведущий ещё не получил. Не задан — ящик только в памяти, перезапуск его не переживает. */
  outboxFile?: string;
  /** Будильники ведущих (core/alarms.ts). Не задан — будильники только в памяти, перезапуск их не переживает. */
  alarmsFile?: string;
  /** Файл, где список моделей Gemini переживает перезапуск ядра; нет — список живёт в памяти. */
  geminiModelsFile?: string;
  /** Будильнику нужен замер лимита программы (служебный вызов, не модель): не чаще minGapMs. Нет — замеры идут как раньше. */
  measureLimits?: (engineId: string, minGapMs: number) => void;
}

export type ProposalItem = Extract<RunItem, { k: "proposal" }>;

/** Вход делегирования ведущего (dispatch_worker). */
export type DispatchArgs = { project: string; writeFiles?: string[]; role: WorkerRole; task: string; title?: string; model?: string; effort?: string; speed?: "fast"; modes?: string[]; mode?: Mode; why?: string; attachments?: string[]; files?: string[]; browser?: boolean; spec?: string; mcp?: string[]; continueOf?: string };
