// Движок исполнителя — программа, которая ведёт разговор с моделью и вызывает инструменты: Claude Code через
// Agent SDK, Antigravity CLI. Здесь контракт движка и реестр. Сами движки лежат рядом, список — в index.ts.
// Run и Control про конкретный движок не знают: модель запуска называет движок, остальное они берут из контракта
// и из того, что движок сам о себе сообщает (модели, уровни мышления, способности, лимиты).
//
// Язык шва — сообщения Agent SDK (system/init, stream_event, assistant, user, result): ими говорит Run. Движок
// не-Claude переводит свой протокол в это подмножество, а на запрос разрешения зовёт options.canUseTool — тот же
// decideTool, что у Claude. Поэтому карточки, жёсткий список и правила ядра у всех движков одни.
import { isDeepStrictEqual } from "node:util";
import type { Capture } from "../capabilities.ts";
import type { McpServerStatus, Options, PermissionMode, RewindFilesResult, SDKControlGetContextUsageResponse, SDKMessage, SDKUserMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import type { Effort } from "../effort.ts";
import type { QuotaSignal } from "../quota.ts";
import { NO_ENGINE, type RoleId } from "../roles.ts";
import { levelModes, type EngineMode, type RunModes } from "./modes.ts";
import { parseTier, type Tier } from "./tiers.ts";

/**
 * Событие потока движка для Run: подмножество сообщений Agent SDK и сигнал квоты, который адаптер собирает из
 * протокола своей программы (у Claude Code — из rate_limit_event). Сырое событие лимита программы в Run не идёт.
 */
export type EngineEvent = SDKMessage | { type: "quota"; signal: QuotaSignal } | EngineFailure | DeliveryEvent | WindowEvent
  | { type: "context"; used: number } | { type: "commands" };

/** Окно контекста модели разговора, токенов: программа назвала его в расходе хода. Приходит при первом ходе и при смене. */
export interface WindowEvent {
  type: "window";
  window: number;
}

/** Уведомление о конкретных сообщениях входа. Отказ допустим только до отправки или при явном отказе протокола. */
export interface DeliveryEvent {
  type: "delivery";
  attempts: string[];
  state: "accepted" | "rejected" | "uncertain" | "reviewed" | "interrupted";
  /** Явный отказ до начала хода. Слова владельца возвращаются в поле, повторно не отправляются. */
  declined?: { reason: string };
  /** Уровень мышления, который программа приняла или отклонила вместе с ходом. По нему Run решает, вернуть ли прежний. */
  effort?: string | null;
}

/**
 * Причина сбоя хода словами программы, разобранная адаптером (у Codex — TurnError.codexErrorInfo): по ней выбирается
 * маршрут. Run читает из него квоту и вход: сбой хода после failure quota — обрыв вида quota, после auth — вида auth
 * (TurnCut в core/run-types.ts); сам сбой он видит прежней формой — репликой с isApiErrorMessage и итогом.
 * auth — программа не вошла в подписку: слова одни у всех программ (signInText в core/engines/signin.ts), повтор не поможет.
 * policy — поставщик модели отклонил запрос по своим правилам: обрыв вида refusal, повтор не поможет. network — сбой
 * сервера модели или связи с ним. Чего адаптер не узнал, то other: виноватого за него никто не назначает.
 */
export interface EngineFailure {
  type: "failure";
  kind: "auth" | "quota" | "policy" | "model" | "network" | "cancelled" | "other";
  text: string;
  /** Тема правил, по которым отказано (policy), если программа её назвала: cyber, bio. */
  category?: string;
}

/**
 * Просьбы к живому процессу, которые умеет не каждая программа. Что умеет эта, говорят EngineTraits.live и RunView.can; зовёт
 * их Run.live — со сроком ответа и словами вместо ошибки.
 */
export interface EngineLive {
  /** Увести в фон команду или субагента, которых запустил этот вызов. false — такой идущей задачи нет; фон выключен — исключение. */
  backgroundTasks(toolUseId: string): Promise<boolean>;
  /** Вернуть файлы к реплике владельца (uuid); dryRun — только назвать, что изменится. Нужен Options.enableFileCheckpointing. */
  rewindFiles(uuid: string, opts?: { dryRun?: boolean }): Promise<RewindFilesResult>;
  /** Отозвать сообщение из очереди программы. false — она его уже взяла. */
  cancelMessage(uuid: string): Promise<boolean>;
  /** Команды и скиллы, которые программа принимает через «/». */
  supportedCommands(): Promise<SlashCommand[]>;
  mcpServerStatus(): Promise<(McpServerStatus | { name: string; status: "unknown" })[]>;
  /** Не поднялся — исключение. */
  reconnectMcpServer(name: string): Promise<void>;
  /** Контекст по частям. summary — по последнему ответу модели, без запросов на подсчёт токенов. */
  getContextUsage(opts?: { detail?: "summary" | "full" }): Promise<SDKControlGetContextUsageResponse>;
}
/** Сжатие идёт отдельным ходом через вход движка. Ветка — через историю. */
export type LiveMethod = keyof EngineLive | "compact" | "compactHint" | "branch";

/** Живой процесс движка: поток сообщений для Run и то немногое, чем Run им управляет. */
export interface EngineSession extends AsyncIterable<EngineEvent>, Partial<EngineLive> {
  /** Для программ, объявляющих команды динамически. */
  canCompact?(): boolean;
  // Отказ программы на просьбу (прервать, сменить режим, модель, уровень) — исключением: Run называет его владельцу
  /** Прервать идущий ход. Процесс остаётся жив. */
  interrupt(): Promise<void>;
  /** Снять процесс: конец ввода, затем принудительно. */
  close(): void;
  /** Сменить режим; ответ — режим, который теперь действует, когда программа его назвала. */
  setPermissionMode(mode: PermissionMode): Promise<PermissionMode | undefined>;
  /** Сменить модель на лету; undefined — модель программы по умолчанию. Нет метода — смена действует со следующего процесса. */
  setModel?(model: string | undefined): Promise<void>;
  /** Сменить уровень мышления на лету; null — уровень самой модели. */
  setEffort?(effort: string | null): Promise<void>;
  /**
   * Сменить уровень, скорость и переключатели одним вызовом: по отдельности одно сбросило бы другое. Есть этот метод — ядро
   * зовёт только его, setEffort программе не нужен; нет — ни переключателей, ни скоростей у программы нет.
   */
  setModes?(modes: RunModes): Promise<void>;
  /**
   * На чём программа пойдёт дальше: после своих настроек и понижения под модель. why — почему просимого переключателя среди
   * включённых нет. Нет метода — действующим считается то, что просили.
   */
  modesNow?(): Promise<{ effort: string | null; on: readonly string[]; why?: string }>;
  /** Субагенты, которых видит программа, и их модели (псевдоним, полный id, inherit или нет поля). Нет метода — субагентов нет. */
  agents?(): Promise<{ name: string; model?: string }[]>;
  /** Остановить одного субагента или фоновую команду, не прерывая ход: конец придёт событием task_notification. Нет метода — программа не умеет. */
  stopTask?(taskId: string): Promise<void>;
  /**
   * Забрать подсказки ядра (ответы перехвата PostToolUse), которых модель до конца хода не увидела; сама сессия их больше
   * не отправит. Нет метода — подсказки у программы не застревают: идут с ответом инструмента или следующим ходом.
   */
  unheard?(): string[];
}

/**
 * Процесс программы для учёта ресурсов (core/resources.ts): движок говорит, когда поднял корень дерева процессов
 * запуска и когда тот вышел. Движок без своего порождения процесса молчит — тогда дерево запуска не считается.
 */
export interface EngineProcHooks {
  spawned(pid: number): void;
  exited(pid: number): void;
}

/**
 * Что за запуск ведёт сессия: ведущий (jarvis) или исполнитель и его роль (null — ручная сессия владельца). Движок со своей
 * песочницей выбирает по ней её режим (у Codex — только чтение для разведки и плана); остальные движки поле не читают.
 */
export interface EngineRunInfo {
  job?: Pick<import("../long.ts").LongJob, "admit" | "sleep" | "sample">;
  guardPct?: () => number;
  note?: (text: string) => void;
  /** Общий для сменяющих друг друга процессов запуска. Строка — остановку подтвердить не удалось. */
  shutdown?: { pending?: Promise<string | null>; recheck?: () => Promise<string | null>; holding?: boolean };
  /** Процессы, которые команды запуска отпустили работать отдельно и которые переживут его остановку, — именами (Resources.loose). */
  loose?: () => Promise<string[]>;
  kind: "jarvis" | "worker";
  role: "inspect" | "plan" | "work" | null;
  /** Переключатели запуска, включённые к подъёму процесса (id режимов); уровень едет в options.effort. */
  modes?: readonly string[];
  usage?: (session: string, total: Record<string, unknown> | null) => void;
}

/** prompt — очередь сообщений запуску: итератор держит процесс между ходами, его конец — конец работы процесса. */
export type EngineQuery = (p: { prompt: AsyncIterable<SDKUserMessage>; options: Options; proc?: EngineProcHooks; run?: EngineRunInfo }) => EngineSession;

/**
 * Модель, как её видят панель и Джарвис. efforts пуст — уровней мышления у модели нет. tier — уровень по реестру движка
 * (core/engines/tiers.ts), null — семья не объявлена, нет поля — у движка уровней нет. ownLimit — имя своего недельного
 * лимита модели, как его называют замеры подписки; нет поля — модель тратит общий лимит. window — окно контекста,
 * токенов: в списках моделей его не называет ни одна программа, поэтому оно известно после первого хода на этой модели
 * (WindowEvent); null — ходов ещё не было.
 */
export interface EngineModel {
  resolved?: string;
  id: string;
  title: string;
  hint: string;
  efforts: string[];
  tier?: Tier | null;
  ownLimit?: string;
  window?: number | null;
}

/** Окно лимита подписки, как его отдаёт сама программа. Лимит общий на группу моделей. */
export interface EngineLimit {
  /** Название группы у программы. */
  group: string;
  /** Модели этого движка (id из models()), которые расходуют этот лимит. */
  models: string[];
  /** Окно, как его называет программа: «5h», «weekly». */
  window: string;
  remainingPct: number;
  resetsAt: number | null;
}

/** Способности программы: общая часть смотрит на них, а не на id движка. */
export interface EngineTraits {
  /** В режиме auto у программы есть свой второй слой одобрения (классификатор Claude Code). Нет — всё решает ядро. */
  classifier: boolean;
  /** Умеет браузер агентов (сервер chrome-devtools в наборе MCP запуска). */
  browser: boolean;
  /** Умеет субагентов, которых ядро видит и держит перехватом. */
  subagents: boolean;
  /** Пишет транскрипт, из которого ядро читает полный шаг (core/transcript.ts). */
  transcript: boolean;
  /**
   * Свой режим плана с утверждением: в режиме plan программа сама держит правки, план приходит на клик владельца
   * (ExitPlanMode), и после него правки идут в той же сессии. Нужен ручной сессии в режиме plan и режиму plan у работы.
   */
  plan: boolean;
  /**
   * Роли только на чтение — разведка, приёмка и план, который отдаётся итоговым текстом хода. У программы без классификатора
   * «только чтение» держит ядро (политика ролей в core/policy.ts), а не обещание программы.
   */
  readOnly: boolean;
  /**
   * Может вести разговор ведущего (Джарвис, помощник, утренний обход): инструменты Jarvis приходят в программу, а правила
   * ведущего — из agent/CLAUDE.md. Модель программы без этого — только исполнитель.
   */
  lead: boolean;
  /**
   * Может работать исполнителем (ручная сессия и роли work, inspect, plan, review). Нет — модель программы только ведёт разговор
   * ведущего (launchProblem в core/control.ts).
   */
  worker: boolean;
  /** Принимает MCP-серверы владельца в набор запуска (параметр mcp у dispatch_worker). Нет — явная просьба о сервере даёт отказ до старта. */
  ownerMcp: boolean;
  /** О чём можно просить живую программу (EngineLive). Нет поля — ни о чём из этого. */
  live?: readonly LiveMethod[];
  /** Принимает PDF вложением как есть. Нет поля — нет: ядро отдаёт такой программе путь к файлу или его текст. */
  nativePdf?: boolean;
  /**
   * Откуда исполнитель узнаёт о скиллах (core/skills.ts). native — программа читает папки Claude Code сама, ядро только
   * называет ей выключенные владельцем. index — ядро кладёт список в системную приписку, а свой список программы
   * выключен: он не знал бы про скиллы Claude Code и выключатели. Нет поля — как native.
   */
  skills?: "native" | "index";
  /**
   * Сама читает правила проекта (agent/CLAUDE.md с @-вставками — settingSources Claude Code) и правит файл только после
   * его чтения, со сверкой свежести. Нет — правила ведущего ядро кладёт в системную приписку, а память ведущий меняет
   * только инструментом ядра memory: прямая запись в agent/ — отказ (memoryWrite в core/policy.ts).
   */
  projectRules: boolean;
}

/** Рамка исполнителя — текст в системный промпт. Каждая часть читается в каждом запуске. */
export interface EngineFrame {
  /** Кто ты и какой отчёт дать: каждому делегированному исполнителю. */
  delegation: string;
  /** Как вести работу с правками. */
  rules: string;
  /** Когда открывать лист вопросов владельцу. */
  survey: string;
  /** Что можно в ролях без правок (разведка, план, приёмка), если у программы нет своих инструментов только для чтения. */
  readOnly?: string;
}

/** Что у исполнителя этого движка всегда идёт на карточку владельцу: настройки самой программы. */
export interface EngineGuard {
  /**
   * Имена, одно упоминание которых в команде или пути — карточка (папка настроек программы в проекте и в профиле).
   * Строка ищется с любым началом; имя, похожее на обычное слово кода, задаётся выражением со своими границами.
   */
  words: (string | RegExp)[];
  /** Папки, запись в которых — карточка, а чтение — отказ без карточки (кроме readable). */
  dirs: string[];
  /** Папки внутри dirs с рабочими файлами самой программы (вывод её шагов): их чтение идёт без карточки. */
  readable?: string[];
}

/**
 * Один служебный вызов модели: вопрос — разобранный JSON-объект. schema — схема ответа: где программа умеет, её держит
 * сама программа (Codex требует строгую: все поля в required, additionalProperties false), у остальных она уходит просьбой в
 * тексте. Поля ответа сверяет вызывающий. effort пуст — уровень модели по умолчанию. Срок ставит вызывающий через signal.
 */
export interface EngineAsk {
  system: string;
  prompt: string;
  schema: object;
  /** Модель этого движка: имя без префикса, не ссылка на уровень. */
  model: string;
  effort: Effort | "";
  signal: AbortSignal;
  /** Рабочая папка процесса: пустая служебная, а не проект. */
  cwd: string;
}

export interface Engine {
  /** Ключ настроек и префикс моделей: модель движка записывается «<id>/<модель>», у Claude Code — и без префикса (BARE_ENGINE). */
  id: string;
  /** Название программы для владельца. */
  title: string;
  /** Одна-две фразы для подписи выключателя: что это за программа, кто на ней работает и что уходит наружу. */
  about?: string;
  /** Включён, пока владелец не выключил его сам (у Claude Code). Нет поля — выключен, пока владелец не включил. */
  defaultOn?: boolean;
  traits: EngineTraits;
  /** Своя рамка исполнителя: у программы другие инструменты. Нет поля — общая рамка ядра. */
  frame?: EngineFrame;
  /** Настройки программы, которые её исполнитель не трогает без клика владельца. */
  guard?(): EngineGuard;
  /**
   * Служебный вызов программы, который ничего не меняет и не читает за пределами самой программы (шаги плана, список
   * своих фоновых команд): политика пропускает его без карточки на любом уровне. Нет поля — таких вызовов нет.
   */
  quiet?(name: string, input: Record<string, unknown>): boolean;
  /**
   * Модель по имени, как его написали владелец или Джарвис: значение, с которым движок запустится (псевдоним приводится
   * к своей записи), или null — такой модели у движка нет. Своя модель — та, которую resolve возвращает как есть.
   */
  resolve(name: string): string | null;
  /** Семья модели («opus» у «claude-opus-5-5» и «opus[1m]»): по ней ищется строка списка для ссылки на уровень. Нет метода — семья равна имени. */
  family?(model: string): string | null;
  /** Название модели, когда её строки нет в списке программы (псевдоним семьи, полный id); null — движок не знает. Нет метода — подпись по имени. */
  modelTitle?(model: string): string | null;
  /** Уровень модели по реестру движка; null — её семья не объявлена. Нет метода — у движка уровней нет. */
  tierOf?(model: string): Tier | null;
  /** Модель, которой движок ведёт уровень (у Claude Code — псевдоним семьи); null — такого уровня у движка нет. */
  tierModel?(tier: Tier): string | null;
  /** Имя своего недельного лимита модели («Fable»), как его называют замеры подписки; null — модель тратит общий лимит. */
  ownLimit?(model: string): string | null;
  /**
   * Модель не входит в тариф подписки, и её расход списывает отдельные деньги: причина словами («Fable не входит в тариф
   * Claude Pro…»). null — входит или тариф ещё не известен. Нет метода — у программы таких моделей нет.
   */
  paid?(model: string): string | null;
  /**
   * Модели и их уровни мышления — у самой программы, а не из кода ядра. force — не из кэша и без паузы после неудачи.
   * Одновременные вопросы делят один запрос к программе: на этом стоит Engines.warm.
   */
  models(force?: boolean): Promise<EngineModel[]>;
  /** Уровни мышления модели по последнему списку программы. */
  efforts(model: string): readonly string[];
  /** Нижняя граница обычного мышления программы с учётом выбора владельца. */
  readonly minEffort?: string;
  /**
   * Режимы модели — уровни, скорости, переключатели — с расходом и причиной, почему режим сейчас недоступен. null — программа
   * список ещё не отдала. Кому режим можно, движок не решает (core/mode-rights.ts). Нет метода — только уровни из efforts.
   */
  modes?(model: string): EngineMode[] | null;
  /** Какой уровень мышления брать роли, пока владелец не выбрал свой, и почему. Нет роли — уровень самой модели. */
  advice?: Partial<Record<RoleId, { effort: Effort; why: string }>>;
  /**
   * Готова ли программа к запуску: проверяется перед запуском, а не при старте ядра. auth — программа на месте, но в
   * последний раз сказала, что не вошла в подписку (карточка, ход, лимит): это не ok: false, иначе не вошедшую программу
   * нельзя было бы включить: вход и включение друг друга не ждут. Сама проверка процессов не поднимает.
   */
  available(): Promise<{ ok: true; auth?: string } | { ok: false; error: string }>;
  /** Остаток лимита подписки; null — программа его сейчас не отдала. Нет метода — движок лимит не показывает. */
  limits?(): Promise<EngineLimit[] | null>;
  long?: import("../long-types.ts").LongEngine;
  jobReading?(): import("../long-types.ts").Reading | null;
  /**
   * Недельный лимит подписки ведёт само ядро (core/limits.ts): замер статусной строки, событий хода и служебного процесса;
   * порог у неё общий (Settings.limitGuardPct), limits у неё нет. Нет поля — лимит отдаёт программа, порог у неё свой.
   */
  metered?: true;
  /** Лимит, который программа отдала по чужому запросу (консультант той же подписки): ядро записывает его как замер. */
  watchLimits?(fn: (list: EngineLimit[]) => void): void;
  /** Слушать новый список моделей или новые слова о режимах, пришедшие в фоне: models() и modes() к этому времени уже ответили прежним. */
  watchModels?(fn: () => void): void;
  /** Полный ответ вошедшей программы для сравнения версий. Не поднимает сессию. */
  watchCapabilities?(fn: Capture): void;
  /** Имена запросов, которые ядро использует. Исчезновение любого из них требует проверки совместимости. */
  usedMethods?: readonly string[];
  /** Чья подписка у этого лимита, словами для карточки порога: «Google». Нет поля — название программы. */
  account?: string;
  /** Виды серверов MCP владельца, которые программа принимает (transport в core/mcp.ts). Нет поля — все. */
  mcpKinds?: readonly string[];
  /** Подписка, как её зовёт человек, для «Топлива»: «Gemini». Нет поля — account, а нет и его — название программы. */
  subscription?: string;
  /** Свой порог лимита подписки по умолчанию (%); владелец меняет его в настройках (engineGuards). Нет поля — общий engineGuardPct. */
  guardPct?: number;
  /**
   * Назначение уровней, которое владелец может поменять в настройках (engineTiers): семьи на выбор и назначение
   * по умолчанию из реестра движка. Нет поля — уровни движка заданы только кодом.
   */
  tierChoice?: { families(): string[]; defaults: Record<Tier, string | null> };
  /**
   * Карточка подписки в настройках: стоит ли программа, вход, тариф, окна лимита. Служебные вызовы программы: модель не
   * вызывается, вход не начинается, поэтому спрашивать можно и у выключенной (мастер первого запуска). Нет метода — карточки нет.
   */
  status?(): Promise<EngineStatus>;
  /**
   * Служебный вызов модели (сводки): без инструментов, MCP и скиллов. Попытка вызвать инструмент — отказ всего вызова, а не
   * одного действия. Процесс снимается при любом исходе; отмена — через signal. Не вошла в подписку — SignInError.
   */
  ask?(o: EngineAsk): Promise<unknown>;
  /** Начать вход в подписку: ссылка, которую владелец откроет в браузере; конец входа покажет status. */
  login?(): Promise<{ url: string }>;
  cancelLogin?(): Promise<void>;
  query: EngineQuery;
}

/** Состояние подписки программы для карточки в настройках. */
export interface EngineStatus {
  /** Программа явно закрыла основной лимит подписки. */
  exhausted?: string;
  /** Программа есть на компьютере. У Claude — команда claude в терминале, которой входят; вход уже есть — она не нужна. */
  installed: boolean;
  /** Чем поставить и чем войти, словами: команда или ссылка. login null — вход есть в самой карточке (Engine.login). */
  setup: { install: string; login: string | null };
  /** Версия программы; null — программа не ответила. */
  version: string | null;
  /** Аккаунт; null — не вошёл. kind — способ входа словами программы («chatgpt»). */
  account: { kind: string; email: string | null; plan: string | null } | null;
  /** Почему с этой подпиской работать нельзя (вход ключом API, программа не ответила); null — можно или нужен только вход. */
  problem: string | null;
  /**
   * Программа ответила, что подписки у неё нет: не вошла или вошла не тем (тогда причина — в problem). Что сделать владельцу.
   * null — вошла или спросить не вышло (problem). Чужой вход Codex виден по account: аккаунт у него есть.
   */
  auth: string | null;
  login: { pending: boolean; error: string | null };
  /** Окна лимита: процент расхода и сброс (мс). */
  windows: { group: string; window: string; usedPct: number; resetsAt: number | null }[];
  /** Предупреждение о расходе сверх плана (купленные кредиты, лимит достигнут); null — нет. */
  warning: string | null;
  /** Готовность песочницы программы; null — программа не сказала. */
  sandbox: { ready: boolean; text: string } | null;
  /** Модели в каталоге программы (названия). */
  models: string[];
  /** Назначение уровней у движка с tierChoice: семья уровня и модель, которая его сейчас ведёт (null — каталога нет или семьи в нём нет). */
  tiers?: { tier: Tier; family: string | null; model: string | null }[];
  at: number;
}

/**
 * Чья модель записана без префикса. Настройки, профили помощников и журналы до движков знают модели Claude Code только
 * голым именем («opus», «claude-opus-5-5», «tier:mid»), поэтому имя без префикса навсегда означает Claude Code — по id
 * движка, а не по месту в списке. «claude/opus» — его явная запись, реестр приводит её к голой: сохранённые значения
 * не меняются.
 */
export const BARE_ENGINE = "claude";

/**
 * Реестр движков. Движки равны: порядок списка ничего не значит, у каждого выключатель владельца, роли смотрятся по
 * traits. Модель движка — «<id движка>/<модель>»: у программ бывают одноимённые модели (Antigravity тоже отдаёт
 * claude-opus-5-5), и голое имя не говорило бы, кто его ведёт. Исключение одно — голое имя Claude Code (BARE_ENGINE).
 */
export class Engines {
  private readonly all: readonly Engine[];
  private readonly pref: (id: string) => boolean | undefined;
  /** Последний удачный список моделей каждого движка: им отвечаем, пока программа молчит. */
  private lastModels = new Map<string, EngineModel[]>();
  /** Кому сказать, что список моделей сменился уже после ответа models(). */
  private readonly modelWatchers: (() => void)[] = [];
  private readonly modelsWaitMs: number;
  private readonly limitsWaitMs: number;

  /**
   * pref — выключатель владельца: включён ли движок сейчас; undefined — владелец его не трогал, тогда решает
   * Engine.defaultOn. Выключенного для реестра нет: его моделей никто не знает, его программа не вызывается — ни для
   * запуска, ни для списка моделей, ни для лимита. modelsWaitMs — сколько ждать список моделей программы, прежде чем
   * ответить прежним; limitsWaitMs — сколько ждать её лимит.
   */
  constructor(list: readonly Engine[], pref: (id: string) => boolean | undefined = () => undefined, modelsWaitMs = 8000, limitsWaitMs = 60e3) {
    if (!list.length) throw new Error("Список движков пуст");
    if (new Set(list.map((e) => e.id)).size !== list.length) throw new Error("В списке движков повторяется id");
    this.all = list;
    this.pref = pref;
    this.modelsWaitMs = modelsWaitMs;
    this.limitsWaitMs = limitsWaitMs;
  }

  private isOn(e: Engine): boolean {
    return this.pref(e.id) ?? e.defaultOn === true;
  }

  /** Движки, включённые сейчас. */
  private get live(): Engine[] {
    return this.all.filter((e) => this.isOn(e));
  }

  /** Все движки с отметкой, включён ли: для выключателей в настройках. */
  list(): { engine: Engine; on: boolean }[] {
    return this.all.map((engine) => ({ engine, on: this.isOn(engine) }));
  }

  /** Движок по id, независимо от выключателя. */
  get(id: string): Engine | undefined {
    return this.all.find((x) => x.id === id);
  }

  /** Включён ли движок; неизвестный — нет. */
  on(id: string): boolean {
    const e = this.get(id);
    return !!e && this.isOn(e);
  }

  /** Префикс полного имени модели движка: у Claude Code пусто (BARE_ENGINE). */
  private prefixOf(id: string): string {
    return id === BARE_ENGINE ? "" : `${id}/`;
  }

  /** Полное имя модели движка: «antigravity/gemini-4-neon», у Claude Code — как есть. */
  fullName(engineId: string, model: string): string {
    return this.prefixOf(engineId) + model;
  }

  /**
   * Имя модели: чьё оно. «<слово>/<остаток>» — модель движка с этим id; имя без префикса — модель Claude Code
   * (BARE_ENGINE). Такого движка нет или он выключен — engine: null. prefix — каким префиксом пишется полное имя.
   */
  private split(name: string): { engine: Engine | null; rest: string; prefix: string } {
    const m = /^([a-z][a-z0-9-]{0,30})\/(.*)$/s.exec(name);
    const id = m ? m[1]! : BARE_ENGINE;
    return { engine: this.live.find((e) => e.id === id) ?? null, rest: m ? m[2]! : name, prefix: this.prefixOf(id) };
  }

  /**
   * Модель по имени от владельца или Джарвиса: полное значение для запуска или null — такой модели нет. Ссылка на
   * уровень («tier:mid», у другого движка «<id>/tier:mid») становится моделью, которой движок ведёт этот уровень.
   */
  resolve(name: string): string | null {
    const { engine, rest, prefix } = this.split(name);
    const tier = parseTier(rest);
    const model = tier ? (engine?.tierModel?.(tier) ?? null) : (engine?.resolve(rest) ?? null);
    return model === null ? null : prefix + model;
  }

  /** Только для явного выбора. Журналы, полные имена и ссылки на уровень сохраняют прежнюю семантику. */
  choices(name: string): string[] {
    const raw = name.trim();
    const exact = this.resolve(raw);
    if (!raw || raw.includes("/") || parseTier(raw)) return exact ? [exact] : [];
    const choices = exact ? [exact] : [];
    for (const e of this.live) {
      if (e.id === BARE_ENGINE) continue;
      const local = e.resolve(raw);
      if (local) choices.push(this.fullName(e.id, local));
    }
    return choices;
  }

  /** Модель по имени как её знает движок: имя сначала приводится (регистр, псевдоним), потом ищется движок. */
  private hit(model: string): { engine: Engine; model: string } | null {
    const r = this.resolve(model.trim());
    return r ? this.of(r) : null;
  }

  /** Уровень модели по реестру её движка; null — модель не знает никто или её семья не объявлена. «Sonnet» — как «sonnet». */
  tierOf(model: string): Tier | null {
    const hit = this.hit(model);
    return hit?.engine.tierOf?.(hit.model) ?? null;
  }

  /** Семья модели у её движка (полным именем, с префиксом движка) или null — модель не знает никто. */
  family(model: string): string | null {
    const hit = this.hit(model);
    if (!hit) return null;
    const fam = hit.engine.family ? hit.engine.family(hit.model) : hit.model;
    return fam === null ? null : this.fullName(hit.engine.id, fam);
  }

  /**
   * Название модели у её движка, когда строки в списке нет; null — движок названия не знает или модель не знает никто.
   * Выключенная программа здесь тоже отвечает: её моделями подписаны старые запуски, а процесса вопрос не поднимает.
   */
  modelTitle(model: string): string | null {
    const hit = this.hit(model);
    if (hit) return hit.engine.modelTitle?.(hit.model) ?? null;
    const id = this.idOf(model);
    return this.get(id)?.modelTitle?.(model.startsWith(`${id}/`) ? model.slice(id.length + 1) : model) ?? null;
  }

  /**
   * Модель старшая для правил расхода (счётчик консультаций, порог, утренний обход): объявленный верхний уровень или
   * свой недельный лимит. Семья без объявления и «default» до списка программы старшими не считаются (приёмка 06.12);
   * строже с ними только подъём модели роли через self_config (tierRaise в core/engines/tiers.ts).
   */
  isTop(model: string): boolean {
    return this.tierOf(model) === "top" || this.ownLimit(model) !== null;
  }

  /** Модель уровня у движка (полное значение для запуска). null — уровня у него нет или он выключен. */
  pick(tier: Tier, engineId: string): string | null {
    const model = this.live.find((x) => x.id === engineId)?.tierModel?.(tier) ?? null;
    return model === null ? null : this.fullName(engineId, model);
  }

  /** Имя своего недельного лимита модели («Fable»); null — модель тратит общий лимит своей подписки или её не знает никто. */
  ownLimit(model: string): string | null {
    const hit = this.hit(model);
    return hit?.engine.ownLimit?.(hit.model) ?? null;
  }

  /** Почему модель списала бы отдельные деньги, а не подписку (Engine.paid); null — входит в тариф или её не знает никто. */
  paid(model: string): string | null {
    const hit = this.hit(model);
    return hit?.engine.paid?.(hit.model) ?? null;
  }

  /** Движок, который ведёт модель, и её имя у этого движка. null — модель не знает никто. */
  of(model: string): { engine: Engine; model: string } | null {
    const { engine, rest } = this.split(model);
    return engine && engine.resolve(rest) === rest ? { engine, model: rest } : null;
  }

  knows(model: string): boolean {
    return this.of(model) !== null;
  }

  /**
   * Чья подписка у модели: id движка по префиксу имени, независимо от выключателя; имя без префикса — Claude Code
   * (BARE_ENGINE). Лимит, исчерпанный у программы, держится за ней и тогда, когда владелец её выключил и включил снова.
   */
  idOf(model: string): string {
    return /^([a-z][a-z0-9-]{0,30})\//.exec(model)?.[1] ?? BARE_ENGINE;
  }

  /** Программа модели по префиксу, независимо от выключателя; null — такой программы ядро не знает. */
  program(model: string): Engine | null {
    return this.get(this.idOf(model)) ?? null;
  }

  /** Уровни мышления модели; у голого имени, которого не знает никто, — как скажет Claude Code, если он включён. */
  efforts(model: string): readonly string[] {
    const hit = this.of(model);
    if (hit) return hit.engine.efforts(hit.model);
    const { engine, rest } = this.split(model);
    return engine?.id === BARE_ENGINE ? engine.efforts(rest) : [];
  }

  /**
   * Режимы модели или ссылки на уровень: ссылка сначала становится моделью. null — программа списка ещё не отдала, и что
   * умеет модель, ядро не знает; модели, которой не знает никто, — пусто (голое имя — как у efforts).
   */
  modes(ref: string): EngineMode[] | null {
    const model = this.resolve(ref);
    if (model === null && this.cold(this.idOf(ref))) return null;
    const { engine, rest } = this.split(model ?? ref);
    if (!engine || (model === null && engine.id !== BARE_ENGINE)) return [];
    return engine.modes ? engine.modes(rest) : levelModes(engine.efforts(rest));
  }

  /**
   * Модели включённых движков одним списком, id — полные. Программа не задерживает и не ломает список: её сбой —
   * пустой список, а молчание дольше срока — прежний список (о новом, пришедшем позже, скажет watchModels). Выключенную
   * не спрашивает.
   */
  async models(force = false, only?: ReadonlySet<string>): Promise<(EngineModel & { engine: Engine })[]> {
    const lists = await Promise.all(
      this.live.filter(e => !only || only.has(e.id)).map(async (e) => {
        /** Ответ программы уже не ждут: показан прежний список. */
        let gone = false;
        const asked = e.models(force).then(
          (list) => {
            const was = this.lastModels.get(e.id) ?? [];
            this.lastModels.set(e.id, list);
            // Молчит она и на следующий вопрос, а отвечает тем же — говорить не о чем, иначе круг «спросить — опоздать» не кончится
            if (gone && !isDeepStrictEqual(was, list)) this.modelsMoved(e);
            return list;
          },
          () => this.lastModels.get(e.id) ?? [],
        );
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<EngineModel[]>((r) => (timer = setTimeout(() => r(this.lastModels.get(e.id) ?? []), this.modelsWaitMs)));
        const list = await Promise.race([asked, late]);
        gone = true;
        clearTimeout(timer);
        return list.map((m) => ({ ...m, id: this.fullName(e.id, m.id), engine: e }));
      }),
    );
    return lists.flat();
  }

  /**
   * Дождаться списка моделей одной программы: владелец только что включил её. Срок ожидания — у того, кто зовёт
   * (warmEngine в core/models.ts): вопрос программе идёт до своего конца, даже когда его уже не ждут.
   * Дальше общий список отдаёт этот, пока программа не ответит свежим.
   */
  async warm(id: string): Promise<void> {
    const e = this.live.find((x) => x.id === id);
    if (!e) return;
    // Вопрос программе один: прежний список (с диска) показывается сразу, а без него ждут этот же ответ. Спросить сначала
    // models(), а потом models(true) нельзя: молчащую программу владелец ждал бы два срока подряд
    const fresh = e.models(true).catch(() => null);
    const have = await e.models().catch(() => null);
    const list = have?.length ? have : await fresh;
    if (list?.length) this.lastModels.set(id, list);
  }

  /**
   * Слушать смену списка моделей после ответа models(): программа ответила позже срока или обновила список в фоне.
   * Выключенная молчит.
   */
  watchModels(fn: () => void): void {
    this.modelWatchers.push(fn);
    if (this.modelWatchers.length === 1) for (const e of this.all) e.watchModels?.(() => this.modelsMoved(e));
  }

  private modelsMoved(e: Engine): void {
    if (this.isOn(e)) for (const fn of this.modelWatchers) fn();
  }

  /** Окно контекста модели, токенов, — как его назвала программа в списке моделей; null — ещё не называла. */
  windowOf(model: string): number | null {
    const hit = this.of(model);
    return (hit && this.lastModels.get(hit.engine.id)?.find((m) => m.id === hit.model)?.window) ?? null;
  }

  /** Включённая программа ещё не отдала ни одного списка моделей: её ссылки на уровни и названия пока неизвестны. */
  cold(id: string): boolean {
    return this.on(id) && !this.lastModels.get(id)?.length;
  }

  /** Программа молчит, а без её списка про эту ссылку не ответить: ни какая это модель, ни какое у неё мышление. */
  blind(ref: string): boolean {
    if (!this.cold(this.idOf(ref))) return false;
    const model = this.resolve(ref);
    return model === null || !this.efforts(model).length;
  }

  /** Недельный лимит подписки этой программы ведёт само ядро, а не она (Engine.metered). */
  metered(id: string): boolean {
    return this.get(id)?.metered === true;
  }

  /** Программа, чей лимит ведёт ядро; null — такой в реестре нет. Выключатель не важен. */
  meteredId(): string | null {
    return this.all.find((e) => e.metered)?.id ?? null;
  }

  /** Подписка программы, как её зовёт человек: «Gemini» у Antigravity CLI. */
  subscriptionName(e: Engine): string {
    return e.subscription ?? e.account ?? e.title;
  }

  /** Включённые движки, которые отдают лимит подписки своей программы: их строки показывает панель. */
  limited(): { id: string; title: string; account: string; name: string }[] {
    return this.live.filter((e) => e.limits).map((e) => ({ id: e.id, title: e.title, account: e.account ?? e.title, name: this.subscriptionName(e) }));
  }

  /** Слушать лимит, который движок отдал по чужому запросу; выключенный движок молчит. Модели — полными id. */
  watch(fn: (id: string, list: EngineLimit[]) => void): void {
    for (const e of this.all)
      e.watchLimits?.((list) => {
        if (this.isOn(e)) fn(e.id, list.map((l) => ({ ...l, models: l.models.map((m) => this.fullName(e.id, m)) })));
      });
  }

  /**
   * Лимит подписки включённого движка, модели — полными id. Программа не готова — отказ её словами; не ответила
   * за срок или ответ незнаком — null: прежние числа новым временем замера не подменяются.
   */
  async limits(id: string): Promise<EngineLimit[] | null> {
    const e = this.live.find((x) => x.id === id && x.limits);
    if (!e) throw new Error(`Движок ${id.slice(0, 40)} выключен или лимит не отдаёт`);
    const ready = await e.available();
    if (!ready.ok) throw new Error(ready.error);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), this.limitsWaitMs)));
    try {
      const list = await Promise.race([e.limits!(), late]);
      return list?.map((l) => ({ ...l, models: l.models.map((m) => this.fullName(e.id, m)) })) ?? null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Запуск процесса: движок выбирается по модели из options и получает её имя без своего префикса. Модель выключенного
   * или неизвестного движка не запускается вовсе: её сессия в другой программе не продолжается. Модель не названа или
   * голое имя, которого не знает никто (запись из старого журнала), — Claude Code (BARE_ENGINE) с запросом как есть.
   */
  query: EngineQuery = (p) => {
    const model = p.options.model ?? "";
    if (!this.live.length) return refused(NO_ENGINE);
    const { engine, rest } = this.split(model);
    if (!engine) return refused(`Модель ${model || "по умолчанию"} ведёт программа, которая выключена в настройках панели или этому ядру неизвестна: запуск не начат. Включить её может только владелец.`);
    return rest === model ? engine.query(p) : engine.query({ ...p, options: { ...p.options, model: rest } });
  };
}

/** Сессия, которая не началась: поток сразу кончается ошибкой, Run показывает её как причину. */
export function refused(message: string): EngineSession {
  return {
    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error(message)) }),
    interrupt: async () => undefined,
    close: () => undefined,
    setPermissionMode: async () => undefined,
  };
}
