// Типы запуска: лента, вид для панели, решения владельца, настройки подъёма. Только типы — их берут и сам запуск
// (core/runner.ts), и модули, которым класс Run не нужен.
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { Access, NormalBase } from "./access.ts";
import type { FileRef } from "./attachments.ts";
import type { DraftFileView } from "./drafts.ts";
import type { Effort } from "./effort.ts";
import type { LiveMethod } from "./engines/types.ts";
import type { Delivery } from "./lead.ts";
import type { McpConfig } from "./mcp.ts";
import type { PolicyFacts, PolicyResult } from "./policy.ts";
import type { RunSkills } from "./skills.ts";
import type { StepDiff } from "./step-diff.ts";
import type { StepTask } from "./step-task.ts";
import type { TodoLine } from "./todos.ts";
import type { SpecDraft, SurveyAnswer, SurveyQuestion } from "./survey.ts";
import type { Continuation } from "./task-state.ts";
import type { DiskFile } from "./view-rules.ts";
import type { WorkResult, WorkStats } from "./work-types.ts";

/** Мини-ТЗ: что собрала модель после проверки, к какой задаче опроса оно относится и ответы владельца дословно (кодом). */
export type SpecData = SpecDraft & { chain: string; sheets: { id: string; title: string; answered: number; count: number }[]; answers: string };

/** Мини-ТЗ с id исходного элемента в ленте Джарвиса: так его носят карточка предложения и запуск. */
export type SpecRef = SpecData & { id: string };

/**
 * Из какой сессии истории продолжен запуск (core/resume.ts): Claude Code поднимает её копию, сама она не меняется. at —
 * uuid реплики агента, от которой идёт ветка; t — время последнего, что вошло в копию.
 */
export interface RunOrigin {
  sessionId: string;
  title: string;
  t: number;
  at?: string;
}

export type RunKind = "jarvis" | "worker";

export type WorkerRole = "inspect" | "plan" | "work" | "review";

/**
 * queued — запуск ждёт старта: задача лежит в held, процесса ещё нет. Ждут только сброса исчерпанного лимита подписки,
 * исполнителя другого ведущего в той же папке и свободной памяти машины (waitWords в core/control.ts); потолка числа
 * одновременных нет.
 */
export type RunStatus = "queued" | "working" | "waiting" | "idle" | "error" | "stopped";

export type Mode = "plan" | "default" | "acceptEdits" | "auto";

/** Значение модели, как его понимает движок запуска (core/engines): у Claude Code — полный id или псевдоним (opus, default…). */
export type Model = string;

export interface AskQuestion {
  question: string;
  header: string;
  /** preview — образец варианта (код, макет), как его прислал агент. */
  options: { label: string; description: string; preview?: string }[];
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

/** Что владелец отметил у поля на один ход: «Подумать глубже», «Быстро»; plain — снял Ultra Code, который включило бы слово. */
export interface TurnPicked {
  deep?: true;
  fast?: true;
  plain?: true;
}

/** Файл, приложенный к ответу (show_files): настоящий путь, размер и время на момент показа. Копии ядро не держит. */
export interface ShownFile extends Omit<DiskFile, "line"> {
  /** Подпись агента. */
  caption?: string;
  /** Размер картинки в точках: место под неё в ленте стоит сразу. */
  width?: number;
  height?: number;
}

export type RunItem =
  // files — ссылки на вложения реплики: байты лежат в папке вложений, в ленте и журнале их нет
  // full — что ушло модели, когда в ленте короткая строка (ответы на опрос, разбор «От тебя»): для пакета пересменки,
  // панель его не показывает; до USER_FULL_MAX знаков, значения хранилища закрыты
  // miss — дошла ли реплика до модели: wait — дописана к идущему ходу, модель её ещё не видела; lost — процесс или ядро
  // кончились раньше, чем это стало известно: текст уйдёт со следующим сообщением; returned — программа отказалась начать ход,
  // текст вернулся владельцу в поле ввода. Нет поля — дошла.
  // uuid (и у ответа агента) — номер реплики в сессии программы: по нему отзыв, откат файлов и ветка. Нет поля — номера у ядра нет.
  | { k: "user"; id: string; t: number; text: string; longService?: "continue" | "notice"; files?: FileRef[]; full?: string; miss?: "wait" | "lost" | "returned"; uuid?: string; /** Слово ultracode в реплике владельца: Ultra Code на этот ход. */ ultra?: true; /** У возвращённой реплики: что владелец выбрал на этот ход. */ pick?: TurnPicked }
  // inserted — текст положило ядро (резюме пересменки, сводка обхода), модель в этом разговоре его не говорила
  | { k: "text"; id: string; t: number; text: string; streaming: boolean; inserted?: boolean; uuid?: string }
  // images — картинки из ответа инструмента (что увидел агент): ссылки на сохранённые ядром копии, байтов в ленте и журнале нет.
  // origin — откуда они; imagesLost — почему часть не сохранена.
  // diff — правка файла «было — стало»; task — субагент или фоновая команда, которую запустил шаг; parent — шаг сделан внутри
  // субагента, которого запустил вызов с этим id (в старых журналах поля нет, есть только приставка «субагент · » в target).
  // file и line — файл шага целиком и строка чтения (stepFile в core/step-diff.ts): по ним панель открывает просмотр.
  // status cut — шаг оборвался вместе с процессом: ответа инструмента не было.
  | { k: "tool"; id: string; t: number; name: string; target: string; file?: string; line?: number; status: "run" | "ok" | "err" | "cut"; preview?: string; images?: FileRef[]; origin?: SeenOrigin; imagesLost?: string; diff?: StepDiff; task?: StepTask; parent?: string }
  // Файлы, которые агент приложил к ответу: элемент даёт право открыть ровно эти пути (core/file-rights.ts) и уходит вместе с
  // журналом запуска. Панель, которая вида не знает, его пропускает.
  | { k: "files"; id: string; t: number; files: ShownFile[] }
  // Мысли модели — сводка, которую отдаёт программа. ms — сколько модель думала; нет — программа времени не назвала.
  // Отдельный вид, а не text: отчёт ведущему, пакет пересменки и сводки берут реплики по k, мысли в них не попадают.
  | { k: "think"; id: string; t: number; text: string; streaming: boolean; ms?: number }
  // План агента с отметками: в ленте один такой элемент (id «todos»), он обновляется на месте.
  | { k: "todos"; id: "todos"; t: number; items: TodoLine[] }
  | { k: "ask"; id: string; t: number; questions: AskQuestion[]; answers?: Record<string, string>; state: "open" | "answered" | "expired" }
  // runGrant — что с этой карточки можно разрешить до конца запуска: программы деплоя или сайт для загрузки файлов (кнопка в панели;
  // право проверяет ядро по своей записи об открытом запросе, а не по этому полю). runGrantRule — правило, когда это не деплой;
  // runGrantWhat — у категории рутины (CATEGORIES в core/policy.ts) что разрешается, словами: по нему панель подписывает кнопку.
  // hint — почему действующее разрешение эту команду не покрыло.
  // Факты для подсчёта карточек (core/cardstats.ts), на поведение не влияют: rule — правило, по которому политика положила
  // карточку (CARD_RULE или причины жёсткого списка); answeredAt — время клика владельца; forRun — клик «до конца запуска».
  // В старых записях этих полей нет.
  // reason — почему программа спрашивает, её словами; noQuick — разрешать одной клавишей нельзя (жёсткий список, defaultToNo)
  | { k: "permission"; id: string; t: number; tool: string; title: string; detail: string; state: "open" | "allowed" | "denied" | "expired"; runGrant?: string[]; runGrantRule?: string; runGrantWhat?: string; hint?: string; reason?: string; noQuick?: true; rule?: string; /** Разрешить издалека: home — нельзя, proof — с отпечатком. */ away?: "home" | "proof"; answeredAt?: number; forRun?: boolean; by?: Access; diff?: StepDiff }
  // held — план утверждён, но правки ждут свободной папки проекта (planHeld в core/run-cards.ts)
  | { k: "plan"; id: string; t: number; plan: string; state: "open" | "approved" | "revise" | "expired"; feedback?: string; held?: true }
  // spec — копия мини-ТЗ, с которым пойдёт запуск: карточка показывает его текст, клик передаёт исполнителю.
  // expired — карточка истекла: помощник, чья она, закрыт
  // role — роль, которую просил ведущий; в карточках без поля её называет режим (plan — план, иначе работа)
  | { k: "proposal"; role?: WorkerRole; /** Скорость первого хода. */ speed?: "fast"; writeFiles?: string[]; continuation?: Continuation; id: string; t: number; projectId: string; project: string; task: string; title: string; model: Model; requested?: string; selected?: string; offer?: { guard: string | null; access: Access }; mode: Mode; effort?: Effort; /** Переключатели запуска (id режимов). */ modes?: string[]; why: string; state: "open" | "started" | "declined" | "expired"; runId?: string; attachments?: string[]; files?: string[]; browser?: boolean; spec?: SpecRef; mcp?: string[]; own?: true }
  // Черновик правок от консультанта (core/drafts.ts); id — идентификатор черновика. Здесь сводка для карточки: тексты файлов и дифф
  // лежат в хранилище черновиков. error — почему черновик не собран; problem — почему последний клик владельца не лёг на проект.
  | { k: "draft"; id: string; t: number; consultant: string; title: string; projectId: string; project: string; task: string; state: "running" | "ready" | "failed" | "applied" | "reverted" | "declined"; effort?: string; summary?: string; files?: DraftFileView[]; patch?: FileRef; error?: string; problem?: string }
  | { k: "delegation"; outcome?: WorkResult; id: string; t: number; runId: string; projectId: string; project: string; title: string; role: WorkerRole; model: Model; requested?: string; effort?: Effort; /** Переключатели запуска (id режимов). */ on?: string[]; state: "queued" | "running" | "waiting" | "done" | "error" | "stopped"; summary?: string }
  | { k: "actions"; id: string; t: number; title?: string; items: SuggestedAction[]; picked?: number }
  // Лист опроса (core/survey.ts): ход не держит, ответ владельца уходит спросившему обычным сообщением. answers, extra
  // и finish — ответ владельца; closedWhy — почему лист закрыт без ответа.
  // wave — номер листа по задаче (1 или 2), chain — id первого листа задачи; ownerSpoke — после ответа на этот лист владелец
  // написал обычную реплику: следующий лист — новая задача. В старых листах этих полей нет: лист первый.
  // carried — копия, перенесённая пересменкой из прошлого разговора ведущего (core/handoff.ts): панель её не рисует отдельно.
  | { k: "survey"; id: string; t: number; title: string; intro?: string; project?: string; questions: SurveyQuestion[]; state: "open" | "answered" | "closed"; answers?: SurveyAnswer[]; extra?: string; finish?: boolean; closedWhy?: string; wave?: number; chain?: string; ownerSpoke?: boolean; carried?: boolean }
  // Мини-ТЗ после опроса (core/survey.ts). В ленте Джарвиса — с runs (кого запустили по нему), копия — первым элементом
  // ленты исполнителя: что ему поставили перед задачей. carried — как у листа.
  | ({ k: "spec"; id: string; t: number; runs?: string[]; carried?: boolean } & SpecData)
  // Пересменка ведущего (core/handoff.ts): в новом разговоре — что и почему перенесено. from — прошлый разговор, pack — текст,
  // который ушёл модели (после maskVault), said — реплики владельца из пакета целиком (по ним makeSpec сверяет цитаты),
  // restored — разговор, в который владелец вернул прошлую сессию кнопкой «Вернуть прошлый разговор»; points — «где мы
  // остановились» для владельца, факты ядра короткими строками; program — перенос из-за смены программы у вкладки
  // («Claude Code → Antigravity CLI», Lead.programMoved): прошлый разговор этой моделью не вернуть.
  | { k: "handoff"; id: string; t: number; lead: string; from: string; why: "auto" | "manual"; ctx: number; pauseMin: number | null; summary: string; pack: string; said?: string[]; restored?: string; points?: string[]; program?: string }
  // Начат новый разговор (Lead.startOver): прошлый (from) сохранён, title — чем его назвать; restored — его уже вернули
  | { k: "past"; id: string; t: number; lead: string; from: string; title: string; ctx: number; restored?: string }
  // Отчёт исполнителя или черновика в ленте ведущего (Lead.flush, toOwner, shutdown в core/lead.ts): text — тот же текст,
  // что ушёл модели (шапка ядра и рамка); from — запуск или черновик. Модели элемент не показывается, он — для владельца.
  // wait — отчёт ещё не у модели: ждёт остальных исполнителей ведущего до срока until (пачка отчётов, Lead.holdUntil);
  // by — кто его разберёт, словами для владельца. Доставка пометку снимает. files — что исполнитель приложил за этот ход.
  | { k: "report"; id: string; t: number; from: string; title: string; text: string; reportId?: string; attempt?: string; delivery?: Delivery; wait?: { until: number; by: string; why?: string }; files?: ShownFile[] }
  // Письмо между ведущими (tell, core/leads.ts): копия у отправителя (out) и у получателя (in). from и to — id ведущих.
  // state — только у входящего: unread — модель получателя его ещё не видела, read — ушло ей с ходом, moved — уехало
  // непрочитанным в новый разговор получателя (пересменка, новый разговор).
  | { k: "letter"; id: string; t: number; from: string; fromName: string; to: string; toName: string; text: string; dir: "in" | "out"; state?: "unread" | "read" | "moved" }
  // grant — команда из жёсткого списка прошла по разрешению владельца «до конца запуска», а не по белому списку безопасных
  // by и rule — вызов пропустил уровень допуска (Авто, Турбо) без вопроса, а на Обычном была бы карточка по rule: строка видна в ленте
  // step — id шага этого вызова: лента пишет «без вопроса» под ним (в старых журналах поля нет)
  | { k: "auto"; id: string; t: number; tool: string; command: string; label: string; step?: string; grant?: string; by?: Access; rule?: string }
  // cut — строка «старые шаги не показаны»: сколько их ушло из журнала
  | { k: "note"; id: string; t: number; tone: "plain" | "lime" | "amber" | "coral"; text: string; cut?: number }
  // Исполнители, которых перезапуск ядра оборвал посреди хода (wait — ждавшие старта): одна карточка в разговоре Джарвиса
  // после restore (offerResume в Control). Клик «Продолжить» — каждому записка «начни с git status», старт волнами по брони памяти.
  | { k: "resume"; id: string; t: number; runs: { id: string; title: string; lead: string; wait?: boolean }[]; state: "open" | "done" | "expired"; started?: number }
  | { k: "result"; id: string; t: number; ms: number; turns: number; ctx: number; output: number };

/**
 * Мягкая остановка исполнителя (softStop в core/control.ts): kind — память машины, лимит (будильник ведущего) или
 * просьба ведущего; why — словами; alarm — id будильника, который её поставил; at — когда.
 */
export interface SoftStop {
  kind: "memory" | "limit" | "lead";
  why: string;
  alarm?: string;
  at: number;
}

/** Откуда картинка, которую увидел агент: файл с диска, страница в браузере, вложение владельца или ответ инструмента. */
export interface SeenOrigin {
  kind: "file" | "browser" | "attachment" | "tool";
  /** Путь файла, адрес страницы, имя вложения или название инструмента. */
  text: string;
}

export interface RunView {
  /**
   * Только в журнале: true — закончен, "cut" — остановлен или оборван и ничего не ждёт. Старый журнал без отметки не
   * разрешает уборку Temp.
   */
  cleanupReady?: boolean | "cut";
  modelVersion?: string;
  checksResult?: { runId: string; resultId: string };
  long?: import("./long.ts").LongState;
  id: string;
  taskId?: string;
  requirementVersion?: number;
  outcome?: WorkResult;
  workStats?: WorkStats;
  taskStats?: WorkStats;
  kind: RunKind;
  title: string;
  cwd: string;
  projectId: string | null;
  parentRunId: string | null;
  /** Ведущий, которому принадлежит запуск (core/lead.ts): "jarvis" у Джарвиса и в журналах без этого поля, id у помощника. */
  lead: string;
  /** Запуск ждёт старта из-за исполнителя другого ведущего в той же папке проекта (holderOf в core/control.ts). Только в снимке, не в журнале. */
  blockedBy?: { runId: string; text: string };
  /** Почему запуск ждёт старта — словами ядра (waitWords в core/control.ts): лимит, чужой исполнитель или память. Только в снимке, не в журнале. */
  queuedWhy?: string;
  /** Ждёт старта только из-за ресурса машины — памяти или долгой загрузки процессора (memShort, cpuShort в core/control.ts). Только в снимке, не в журнале. */
  memWait?: true;
  guardWait?: string;
  /**
   * Дерево процессов запуска по последнему снимку (core/resources.ts): память в МБ, процессов, процессор в % машины
   * (null — снимок пока один), самая тяжёлая программа и держит ли его тормоз памяти. Только в снимке, не в журнале.
   */
  res?: { mb: number; procs: number; cpu: number | null; top: string; braked: boolean };
  /** MCP-серверы владельца, выбранные ядром этому исполнителю (core/mcp.ts), и подошедшие, но не данные — «имя (не дан: причина)»; нет поля — набор не выбирался (ручная сессия). */
  mcp?: string[];
  /** Уровень допуска, с которым запуск идёт сейчас (core/access.ts). В журнале — признак для панели, а не источник: уровень берётся у вкладки. */
  access: Access;
  /** Уровень запуска всегда Обычный, не по вкладке: утренний обход и его исполнители, запуск с карточки предложения. */
  own?: true;
  role: WorkerRole | null;
  writeFiles?: string[];
  model: string;
  /** Уровень мышления, с которым идёт запуск; null — по умолчанию, SDK уровень не передаётся. */
  effort: Effort | null;
  /**
   * Уровень, на котором процесс на деле работает (после настроек Claude Code и понижений под модель): из входа перехватов
   * Claude Code (поле effort.level) или из init-сообщения движка. Нет до первого хода и у модели без уровней; панель
   * показывает его рядом с «по умолчанию». Хранится в журнале: законченный запуск помнит свой последний уровень.
   */
  appliedEffort?: Effort;
  /** Уровень идущего хода, поднятый только на него («Подумать глубже»); с концом хода поля нет. */
  turnEffort?: Effort;
  /** Включённые переключатели запуска (id режимов); нет поля — ни одного. */
  on?: string[];
  /** Место Workflow, одно на весь Jarvis, сейчас у этого запуска. */
  flow?: true;
  /** Модель, которая на деле ведёт этот ход вместо model: своя отказалась отвечать (model_refusal_fallback). Со следующего хода — снова model. */
  standIn?: string;
  mode: Mode;
  status: RunStatus;
  createdAt: number;
  /** Когда владелец вернул этот разговор ведущего: после перезапуска ядра текущим станет он, а не созданный позже него. */
  returnedAt?: number;
  updatedAt: number;
  sessionId: string | null;
  /** Запуск продолжает сессию из истории; нет поля — начат с нуля. */
  origin?: RunOrigin;
  ctx: number;
  /** Окно контекста модели разговора, токенов. Нет поля — программа его ещё не назвала. */
  ctxWindow?: number;
  output: number;
  pending: number;
  /** Открытая карточка в нескольких словах, без текста команды, вопроса и плана: для уведомления вне вкладки панели. */
  waitingFor: string | null;
  suggestion: string | null;
  doing: string | null;
  /** Когда начался идущий ход. Секунды считает панель. Нет поля — ход не идёт или начало неизвестно. */
  turnAt?: number;
  /** Незаконченный шаг основного разговора, который идёт сейчас: id вызова, подпись и начало. */
  step?: { id: string; text: string; t: number };
  /** О чём можно просить программу этого запуска (EngineLive): по нему панель показывает кнопки. Нет поля — ни о чём. */
  can?: LiveMethod[];
  asleep?: true;
  error: string | null;
  /** Действующие разрешения владельца «до конца запуска»: правило жёсткого списка и программа. */
  grants: { rule: string; tool: string }[];
  /** Запуску дан браузер агентов (core/browser.ts). Работает он, пока включён выключатель в настройках. */
  browser: boolean;
  /**
   * Открытый лист опроса: ждёт ответов владельца, но ход не держит и в pending не входит — от pending зависят доставка
   * отчётов и пересменка. null — открытого листа нет.
   */
  survey: { id: string; title: string; count: number } | null;
  /**
   * Консультации старшей модели в этом запуске: сколько было и последние итоги расхода моделей выше рабочего уровня из
   * modelUsage (он накопительный за процесс и продолжается с итогов транскрипта при resume). Нет поля — не было.
   */
  consults?: { used: number; seen: Record<string, UsageTotals> };
  /** Ядро попросило исполнителя мягко остановиться, и нового сообщения после этого не было (Run.softStop). */
  softStop?: SoftStop;
  /** Последний ход оборвался, не дойдя до итога (Run.turnCut). */
  cut?: true;
  /** Ход прервали или запуск остановили по чьей-то воле: это не поломка (Run.byHand). */
  byHand?: true;
}

/** Итоги расхода одной модели из modelUsage: вход (с записью в кэш), чтение из кэша, выход. */
export interface UsageTotals {
  input: number;
  cached: number;
  output: number;
}

export type Decision =
  // forRun — «Разрешить до конца этого запуска»: только на карточке команды деплоя, у которой ядро записало такое право
  // words — слова владельца агенту вместе с отказом
  | { kind: "permission"; allow: boolean; always?: boolean; forRun?: boolean; words?: string }
  | { kind: "ask"; answers: Record<string, string> }
  | { kind: "plan"; approve: boolean; mode?: Mode; feedback?: string };

/** Решение на обрыве по пределу шагов (cutPlan в RunDeps); why — причина словами для ленты и отчёта ведущему. */
export interface CutPlan {
  act: "resume" | "wrap" | "report";
  why: string;
}

/**
 * Почему ход оборвался, не дойдя до итога. kind: turns — лимит ходов, задачу можно продолжать; api — доказанный сбой
 * сервера модели или связи с ним, дело не в задаче; quota — программа отказала по лимиту подписки модели (failure quota
 * или сигнал квоты, закрывший модель): продолжать после сброса или на другой программе; auth — программа не вошла в
 * подписку, why — её же просьба войти: повтор не поможет, поможет вход; input — вложения или размер запроса; refusal —
 * модель отказалась отвечать и замены ей не нашлось, либо поставщик отклонил задание по своим правилам: повтор не поможет;
 * unchecked — Claude Code не смог проверить действия режима auto и не выполнил их: дело не в задаче и не в модели; other —
 * ход прервали; unknown — программа вернула ошибку, которую ядро не распознало: виноватого оно не называет.
 */
export interface TurnCut {
  /** Остановка на пороге, до исчерпания подписки. */
  threshold?: true;
  kind: "turns" | "api" | "quota" | "auth" | "input" | "refusal" | "unchecked" | "other" | "unknown";
  why: string;
  /** Что ответила программа вместо итога, без ключей (programWords в core/runner.ts). Нет поля — причину она не назвала. */
  said?: string;
  /** Обрыв по пределу шагов, после которого исполнитель коротко отчитался по просьбе ядра (wrapPrompt): его текст — отчёт, а не промежуточная реплика. */
  wrapped?: true;
}

/**
 * Чьи слова в сообщении запуску. Метку человека (origin human) получает только owner — текст, который владелец набрал
 * сам: режим auto читает её как его согласие на действие. composed — владелец ответил, а текст собрало ядро или модель:
 * ответы на лист, разбор «От тебя», кнопка, правленая карточка запуска.
 */
export type Author = "owner" | "composed" | "lead" | "system";

/** Браузер агентов у запуска (core/browser.ts). Нет поля — браузера у запуска нет. */
export interface RunBrowser {
  /** Включён ли браузер сейчас: читается на каждый вызов, выключатель владельца действует сразу. */
  on: () => boolean;
  /** Конфигурация сервера chrome-devtools из MCP владельца, читается при подъёме процесса; null — сервера у владельца нет. */
  server: () => McpConfig | null;
  /** Что дописать к общим правилам браузера в системном промпте именно этого вида запуска. */
  note?: string;
}

/**
 * Консультант старшей модели у исполнителя с правками: субагент, которого объявляет ядро.
 * Счёт консультаций и замер расхода ведёт Run; когда старшая модель недоступна, решает ядро управления.
 */
export interface RunConsult {
  /** Имя субагента-консультанта в options.agents. */
  agent: string;
  /** Потолок консультаций на запуск — настройка владельца, читается на каждый вызов; 0 — консультант выключен. */
  cap: () => number;
  /** Почему старшая модель сейчас недоступна (свой лимит исчерпан или не ниже порога); null — доступна. */
  problem: () => string | null;
  /** Модель выше рабочего уровня: старшая или без объявленного уровня. По ней узнаётся вызов старшей модели и её строки в замере. */
  above: (model: string) => boolean;
  /** Модель словами для ленты. */
  label: (model: string) => string;
}

export interface RunInit {
  modelVersion?: string;
  checksResult?: RunView["checksResult"];
  kind: RunKind;
  title: string;
  cwd: string;
  projectId: string | null;
  parentRunId?: string | null;
  /** Ведущий запуска; нет — Джарвис. Отчёт исполнителя идёт по нему, а не по parentRunId: после пересменки тот указывает на прошлый разговор. */
  lead?: string;
  role?: WorkerRole | null;
  writeFiles?: string[];
  model: Model;
  /** Уровень мышления (Options.effort в SDK). Нет или null — не передаётся: действует уровень самой модели и настроек Claude Code. */
  effort?: Effort | null;
  /** Включённые переключатели запуска (id режимов). */
  on?: readonly string[];
  mode: Mode;
  /** Предел шагов на ход. Функция читается при каждом подъёме процесса: так действует настройка владельца (workerTurns). */
  maxTurns: number | (() => number);
  /**
   * Окно автосжатия контекста в токенах (CLAUDE_CODE_AUTO_COMPACT_WINDOW) — настройка владельца workerCompactK у
   * исполнителей. Читается при каждом подъёме процесса; null или нет поля — переменная не передаётся.
   */
  compactWindow?: () => number | null;
  /** Подсказка следующей реплики (promptSuggestions) — настройка владельца leadSuggestions у ведущих. Читается при подъёме процесса; нет поля — выключена. */
  suggest?: () => boolean;
  options: Partial<Options>; // инструменты, MCP-серверы, настройки для вида запуска
  toolPolicy?: (name: string, input: Record<string, unknown>) => PolicyResult;
  /**
   * Уровень допуска (core/access.ts): уровень вкладки ведущего, чей запуск, или всегда Обычный (утренний обход, запуск
   * с карточки предложения). Читается на каждый вызов: переключение во вкладке действует сразу. Нет поля — Обычный.
   */
  access?: () => Access;
  /** Что Обычный пропускает сам — прежние настройки владельца (NormalBase): читается на каждый вызов. */
  normal?: () => NormalBase;
  /** План этого запуска принимается без клика, запуск остаётся в режиме plan. Только для планировщика от dispatch_worker. */
  planAuto?: boolean;
  /**
   * На карточке команды деплоя и категории рутины (CATEGORIES в core/policy.ts) есть «Разрешить до конца этого запуска».
   * Только исполнитель с правками вне проекта Jarvis.
   */
  runGrants?: boolean;
  /** Браузер владельца: Джарвис в панели и исполнитель, которому его назвали при запуске. Утренний обход — без него. */
  browser?: RunBrowser;
  /** Что политике инструментов нужно знать о программе запуска (core/engines). Нет поля — программа со своим слоем одобрения. */
  engine?: PolicyFacts["engine"];
  /** Консультант старшей модели, которого ядро объявило исполнителю (options.agents). Нет поля — консультанта нет. */
  consult?: RunConsult;
  /** MCP-серверы владельца, выбранные ядром (core/mcp.ts), с причиной: «bencho (правила проекта)». Нет поля — не выбирались. */
  mcp?: string[];
  /**
   * Скиллы запуска (core/skills.ts): список в приписку, выключенные владельцем и папки для чтения без карточки. Читается при
   * каждом подъёме процесса: выключатель «Арсенала» действует со следующего. Нет поля — ведущий, разведка и обход.
   */
  skills?: () => RunSkills;
  resume?: string;
  /** Первый процесс поднимает копию этой сессии (forkSession); дальше запуск живёт на своей (sessionId). */
  origin?: RunOrigin;
  /** Уровень запуска всегда Обычный (утренний обход и его исполнители, запуск с карточки предложения): признак пишется в журнал. */
  own?: boolean;
}
