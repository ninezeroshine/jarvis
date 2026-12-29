// Управление из панели: главный мозг Джарвиса, автономное делегирование воркерам с возвратом
// короткого отчёта обратно в Джарвиса, динамическая смена модели, пересменка контекста и задачи.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { WorkerDecision, WorkerRequest } from "./admission.ts";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import {
  MODES,
  RESUME_MAX,
  Run,
  canEdit,
  elapsedText,
  roleLabel,
  specCopy,
  squeeze,
  tokens as countTokens,
  type RunDeps,
} from "./runner.ts";
import type { Author, CutPlan, Decision, Mode, Model, RunBrowser, RunConsult, RunInit, RunItem, RunView, SpecRef, SuggestedAction, TurnCut, WorkerRole } from "./run-types.ts";
import type { ControlDeps, DispatchArgs, LeadView, ProposalItem, RouteView } from "./contract.ts";
import { readDigests, readJournal, whole, type Digest, type SavedRun } from "./journals.ts";
import { insideDir, journalDir, journalDirs, paths, placeKey, refuseLost } from "./paths.ts";
import { CARD_RULE, inspectPolicyWith, jarvisPolicy, type PolicyResult } from "./policy.ts";
import { engineList } from "./engines/index.ts";
import { claudeTierRef } from "./engines/claude.ts";
import { Engines, type Engine, type EngineFrame } from "./engines/types.ts";
import { TIER_WORDS } from "./engines/tiers.ts";
import { groupPct, limitWindows, quotaReadings, type LimitEngine, type WholeLimits } from "./limits.ts";
import { quietly } from "./background.ts";
import { Alarms, clock as dayClock, type AlarmHost } from "./alarms.ts";
import { Quota, type QuotaSignal } from "./quota.ts";
import { Claims, WriteGuard, sharedFiles, writes } from "./claim.ts";
import { labels } from "./work-types.ts";
import { groupWork, TaskMeter, type HistoryStat } from "./task-usage.ts";
import { Outbox } from "./outbox.ts";
import { route, type Decision as RouteDecision, type RouteFacts } from "./route.ts";
import { sdkServer } from "./tools/sdk.ts";
import { SENIOR_ONLY, type LeadCtx, type ToolCtx } from "./tools/types.ts";
import { SENIOR_TOOLS, SURVEY_WAIT, leadTools } from "./tools/lead.ts";
import { leadRulesNote } from "./tools/memory.ts";
import { PROBLEMS_MAX, workerTools } from "./tools/worker.ts";
// Прежние места экспорта: их берут main.ts, правка настроек и проверки
export type * from "./contract.ts";
import type { DraftAction } from "./drafts.ts";
import { maskVault, redact } from "./redact.ts";
import { SURVEY_WAVES, checkReply, normalizeSpec, normalizeSurvey, specAnswers, specText, surveyAnswerText, surveyShown } from "./survey.ts";
import * as tasks from "./tasks.ts";
import { amendTask, CONFLICT_NOTE, MISSING_NOTE, restoreTaskState, requirementsText, startTask, taskOf, type Continuation, type TaskState } from "./task-state.ts";
import { threadPath } from "./memory.ts";
import { ModelCatalog } from "./models.ts";
import { RoleDesk, jobOf, type LaunchRole } from "./role-desk.ts";
import { NO_ENGINE, rightsOf, type RoleId } from "./roles.ts";
import { CONSULT_AGENT, CONSULT_PROMPT, NO_ADVISOR_RULE, SELF_UPGRADE_PROTOCOL, WORKER_DELEGATION_NOTE, WORKER_REVIEW, WORKER_RULES, WORKER_SURVEY_NOTE, consultRule, leadWords } from "./worker-frame.ts";
import { ReviewDesk } from "./review-desk.ts";
import { KeysDesk, grantDetail } from "./keys-desk.ts";
import { TidyDesk } from "./tidy.ts";
import { DraftDesk } from "./draft-desk.ts";
import { Lead, REPORT_GAP, SENIOR, reportFrame, type LeadHost } from "./lead.ts";
import { fullText } from "./worker-context.ts";
import { ALARM_GB, GB, MEM_FLOOR_DEFAULT, gb, topLines, type Mem } from "./machine.ts";
import { isBrowserMcp, mcpAskProblem, mcpRefusal, missingLauncher, ownerMcp, pickMcp, projectDocs as mcpDocs, projectMcp, type McpConfig, type McpPick } from "./mcp.ts";
import { AGENT_BROWSER } from "./browser.ts";
import { catalog, runSkills, skillUsage, type RunSkills } from "./skills.ts";
import { cleanEnv } from "./env.ts";
import { FlowGate } from "./flow-gate.ts";
import { CPU_BUSY_PCT, Resources, brakeSet, type RunUsage, type StartInfo } from "./resources.ts";

import { ABOUT_MAX, Leads, projectList } from "./leads.ts";
import { inJarvisRepo, isTracked, projectIdFor, type Project } from "./projects.ts";
import { grantTicket } from "./vault.ts";
import { validEffort, type Effort } from "./effort.ts";
import { RUN_SWITCHES, cleanSwitches, dialOf, saysUltracode, switchTitle, type TurnSettings } from "./engines/modes.ts";
import { placeOf, placeOfRun, type ModePlace } from "./mode-rights.ts";
import { fail, failCode } from "./errors.ts";
import type { From } from "./http.ts";
import { checkSlash } from "./session-tools.ts";
import { bindLong, initial, LONG_CARD, type LongState } from "./long.ts";
import { HISTORY_ENGINE, resumeSource, resumeTitle, validOrigin, type ResumeSource, type ResumeView } from "./resume.ts";
import { ARSENAL_DEFAULT, AUTONOMY_MODES, DEFAULT_SETTINGS, hostOf, localDate, roleTurns, validAutonomy, type ArsenalPrefs, type AutonomyMode, type Settings } from "./schedule.ts";
import { ACCESS, ACCESS_KEYS, cleanAccess, isAccess, type Access } from "./access.ts";

/**
 * Столько знаков отчёта исполнителя Джарвис получает целиком; предел считается на каждый отчёт, а не на пачку: короткие
 * отчёты не раздувают контекст Джарвиса, а отчёт приёмки с замечаниями не теряет середину. Отчёт длиннее предела
 * приходит началом и концом, а полный текст лежит вложением: Джарвис дочитывает его инструментом attachment.
 */
const REPORT_MAX = 6000;

/**
 * Файлы инструкций, которые Claude Code не подгружает ведущему в панели и утреннему обходу: настройка claudeMdExcludes
 * в слое настроек запуска (Options.settings). Перехват InstructionsLoaded показывает: ведущему в agent/
 * грузятся CLAUDE.md всех родительских папок, а с этой настройкой названные файлы не грузятся. Правила разработки ядра
 * (Jarvis/CLAUDE.md) ведущему не нужны — код он не правит. Правила только для десктоп-сессии лежат в
 * agent/.claude/rules/desktop.md: десктоп подгружает их сам. Пути абсолютные, с прямой косой чертой: Claude Code сверяет
 * их с путём файла шаблоном. Репозиторий и память лежат независимо, поэтому каждый путь — от своей папки.
 */
export const LEAD_MD_EXCLUDES = [path.join(paths.code, "CLAUDE.md"), path.join(paths.memory, ".claude", "rules", "desktop.md")].map((p) => path.resolve(p).replace(/\\/g, "/"));

/** Ход ведущего в панели и утренний обход — пределы шагов; оба названы в заметке ведущего с первого хода (jarvisSystemNote). */
export const LEAD_TURNS = 40;
export const MORNING_TURNS = 25;

/** Длины текста сообщения о проблеме: что случилось, что пробовал и сколько из «что случилось» идёт в строку «Жду». */
const PROBLEM = { what: 600, tried: 400, task: 200 };
/** Начало заметки ленты о принятом сообщении: по таким заметкам ядро считает сообщения запуска, счёт переживает перезапуск. */
const PROBLEM_NOTE = "Исполнитель сообщил о проблеме среды";

/** Джарвису с браузером: что смотреть самому, а что отдавать исполнителю. */
const JARVIS_BROWSER_NOTE = `- Тебе браузер — для короткой справки: одна-две страницы, цена, наличие, раздел документации. Обход многих страниц или сайтов отдавай исполнителю: dispatch_worker с role: "work" и browser: true — иначе страницы и скриншоты забьют твой контекст.`;

/**
 * Тело запроса помощника с прежним полем projectId — от вкладки панели, открытой до обновления ядра: молча завести
 * свободного помощника вместо помощника с проектом хуже, чем попросить обновить страницу.
 */
function staleField(b: Record<string, unknown>) {
  if ("projectId" in b) throw fail("Панель устарела: обнови страницу (проекты помощника теперь списком)", 400);
}

/** Сколько остановленный или оборванный запуск держит свои файлы от автоуборки. */
const CUT_GRACE_MS = 14 * 86400_000;

export class Control {
  private longLevel(model: string, level: unknown): level is string {
    return typeof level === "string" && this.engines.program(model)?.long?.level === level;
  }

  private longOutcome(run: Run, data: LongState, restoring: boolean) {
    if (!data.outcome) return this.updateDelegation(run, "waiting", data.reason);
    const done = data.outcome === "done";
    const title = data.outcome === "paused" ? "Долгая работа на паузе" : "Долгая работа завершена";
    if (done) {
      run.review.complete(run);
      this.scheduleSave(run);
    }
    this.updateDelegation(run, done ? "done" : data.outcome === "paused" ? "waiting" : "stopped", data.reason.slice(0, 600));
    this.d.onNotice?.({ tone: done ? "lime" : "amber", title, detail: maskVault(data.reason).slice(0, 300), href: "#/r/" + run.id });
    if (run.parentRunId) {
      const body = [data.reason, run.reportReply(), run.takeConsultLine()].filter(Boolean).join("\n");
      this.queueReport(run, done ? "done" : "cut", this.reportText(run, body), null, restoring);
    }
  }

  private watchLong(run: Run, data: LongState, restored = false) {
    const engine = this.engines.program(run.model);
    if (!engine?.long) throw fail("Программа не поддерживает долгую работу", 400);
    bindLong(run, data, {
      engine: engine.long,
      outcome: d => this.longOutcome(run, d, restored),
      reset: () => { if (!this.closing && this.limitBlocked(run.model)) this.onQuota({ rejected: false, scope: "all", untilMs: null, windows: [] }, run.model); },
      clock: Date.now,
      guard: () => this.guardPctOf(this.engines.idOf(run.model)),
      save: () => { if (this.d.persist !== false) run.save(undefined, true); },
      emit: () => this.emitRuns(),
      read: async () => {
        const engine = this.engines.of(run.model)?.engine;
        if (!engine || !await this.engineLimits(engine.id)) return null;
        return engine.jobReading?.() ?? null;
      },
      send: text => this.sendWorker(run, text, [], [], undefined, "system"),
      halt: () => { this.res?.stopping(run.id); run.stop(); },
    }, restored);
    restored = false;
  }
  runs = new Map<string, Run>();
  /**
   * Исчерпанная квота (core/quota.ts): подписка движка и свой лимит модели — до какого времени. Ставит сигнал квоты
   * запуска этого движка (onQuota); смотрят только запуски на моделях того же движка, свой лимит — только модели с ним.
   */
  readonly quota = new Quota();
  /** Ведущие: Джарвис и помощники владельца. Состояние разговора, отчёты и автоцепочка — у каждого свои (core/lead.ts). */
  readonly leads: Leads;
  /** Будильники ведущих (core/alarms.ts): тик — из main.ts, постановка — инструментом alarm. */
  readonly alarms: Alarms;
  private runsTimer: NodeJS.Timeout | null = null;
  /** Запись журналов: взведённый таймер запуска, его срок и состояние хода, которое уже записано (scheduleSave). */
  private readonly saves = new WeakMap<Run, { stage: string; due: number; timer?: NodeJS.Timeout }>();
  private reportedRev = new Map<string, number>();
  private passScheduled = false;
  /** Захват папки проекта (core/claim.ts): кто держит право записи, отметки ожидания и «Запустить всё равно». */
  private readonly claims = new Claims(this.runs);
  private readonly writeGuard = new WriteGuard();
  /** Место для Workflow — одно на весь Jarvis (core/flow-gate.ts). */
  readonly flows = new FlowGate(() => this.flowShort());
  private archivedStats: HistoryStat[] = [];
  /** Сессия → запуск, которого в памяти нет: страница сессии ведёт в него, а не предлагает начать копию. */
  private readonly awaySessions = new Map<string, string>();
  private readonly archivedDirs = new Map<string, Pick<RunView, "createdAt" | "updatedAt" | "cwd" | "cleanupReady">>();

  private rememberDir({ id, createdAt, updatedAt, cwd, cleanupReady }: RunView) {
    this.archivedDirs.set(id, { createdAt, updatedAt, cwd, cleanupReady });
  }

  private holdsFiles(r: Run) {
    return r.isAlive || r.cleanupReady !== true || this.alarms.ofRun(r.id) || this.leadOf(r)?.hasPendingReport(r.id);
  }

  finishedBefore(id: string, createdAt: number, before: number): boolean {
    const live = this.runs.get(id);
    const r = live ?? this.archivedDirs.get(id);
    if (!r || r.createdAt !== createdAt || !r.cleanupReady || live?.isAlive || this.alarms.ofRun(id) || (live && this.leadOf(live)?.hasPendingReport(id))) return false;
    // Остановленный или оборванный запуск владелец может продолжить: ему ещё две недели сверх срока
    return r.updatedAt < before - (r.cleanupReady === "cut" ? CUT_GRACE_MS : 0);
  }

  folderBusy(dir: string, repo?: string): boolean {
    const name = path.basename(dir).toLowerCase();
    const mentions = (s: string) => s.toLowerCase().includes(name);
    for (const [id, r] of this.archivedDirs) {
      // У старых журналов отметки нет вовсе: без срока они держали бы свои копии вечно
      if (r.cleanupReady !== true && r.updatedAt > Date.now() - CUT_GRACE_MS && !this.runs.has(id) && insideDir(r.cwd, dir)) return true;
    }
    for (const r of this.runs.values()) {
      if (!this.holdsFiles(r)) continue;
      const cwd = placeKey(r.cwd);
      if (insideDir(cwd, dir) || (repo && r.kind === "worker" && insideDir(cwd, repo) &&
        (r.isAlive || r.isActive || r.status === "queued" || r.waitsSomething))) return true;
      // Исполнитель может оставаться в основной папке и указывать копию в команде.
      if (mentions(r.title) || r.items.some(x => x.k === "tool" ? mentions(x.file ?? "") || mentions(x.target)
        : x.k === "user" ? mentions(x.full ?? x.text) : x.k === "text" && mentions(x.text))) return true;
    }
    return false;
  }
  /** Проверки из старых журналов, где в самом итоге ещё не было reviewId. */
  private readonly priorChecks = new Map<string, { id: string; createdAt: number }>();

  priorReview(run: string, result: string) {
    return this.priorChecks.get(run + "/" + result)?.id;
  }
  /** Версии задач у исполнителей, которых в памяти нет (away): по ним узнаётся устаревшее продолжение. */
  private readonly awayTasks = new Map<string, Pick<Run, "id" | "taskId" | "requirementVersion" | "lead" | "projectId">>();
  /** Файлы журналов, которые не прочитались при старте. */
  private readonly badJournals: string[] = [];
  /** Запуски, поднятые с диска по обращению: их открыли или продолжили, до перезапуска ядра они остаются в памяти. */
  private readonly reopened = new Set<string>();
  /** Когда последний раз выгружались законченные запуски. */
  private unloadedAt = Date.now();
  /** Ящик отчётов на диске (core/outbox.ts): от постановки в очередь ведущего до передачи его модели. */
  private readonly outbox: Outbox;
  /** Ядро выключается: остановка запусков меняет их состояние, но ожидающие старта и отчёты на это уже не реагируют. */
  private closing = false;
  /** Тик замера машины идёт (machineTick): следующий ждёт его конца, а не накладывается. */
  private ticking = false;
  /** Таймер на ближайший сброс лимита, под которым ждёт старта исполнитель (limitWake). */
  private wakeTimer: NodeJS.Timeout | null = null;
  readonly d: ControlDeps;
  /** Разбор «От тебя» (core/review-desk.ts). */
  private readonly review: ReviewDesk;
  /** Ключи глазами ведущего: планы, разрешения с карточек и список (core/keys-desk.ts). */
  readonly keys: KeysDesk;
  /** Уборка памяти и пакет пересменки (core/tidy.ts). */
  readonly tidy: TidyDesk;
  /** Консультанты и черновики правок (core/draft-desk.ts). */
  readonly draftDesk: DraftDesk;
  /** Движки исполнителя: кто ведёт модель, какие модели и уровни есть, запуск процесса. */
  readonly engines: Engines;
  /** Каталог моделей (core/models.ts): список, уровни, подписи, выбор и пригодность модели по всем программам. */
  readonly catalog: ModelCatalog;
  /** Роли (core/role-desk.ts): на чём ядро запускает разговор, исполнителей, сводки и обход, если модель не названа. */
  readonly roles: RoleDesk;
  /** Настройки, которые ещё не приняты: на время проверки правки ядро отвечает по ним (under). */
  private trial: Settings | null = null;
  /** Ресурсы запусков: планировщик только спрашивает модуль (можно ли стартовать, чьё, тормозить ли). */
  readonly res: Resources | null;

  constructor(deps: ControlDeps) {
    this.d = deps;
    this.outbox = new Outbox(deps.outboxFile ?? null);
    this.res = deps.resources ?? (deps.machine ? new Resources({ machine: deps.machine, kill: async () => undefined }) : null);
    // Выключатель владельца у каждого движка, читается на каждый вопрос к реестру; нет записи — Engine.defaultOn
    this.engines = new Engines(
      deps.engines ?? engineList({ claude: { query: deps.query }, tiers: (id) => this.getSettings().engineTiers?.[id],
        minEffort: (id) => this.getSettings().engineMinEffort?.[id], geminiModels: deps.geminiModelsFile }),
      (id) => this.getSettings().engines?.[id]?.on,
    );
    this.catalog = new ModelCatalog(this.engines, { settings: () => this.getSettings(), guardPctOf: (id) => this.guardPctOf(id), onListed: () => this.listed() });
    this.roles = new RoleDesk(this.engines, this.catalog, {
      settings: () => this.getSettings(), over: (m) => this.overLimit(m), held: (role, m) => this.roleHeld(role, m), facts: (problem) => this.routeFacts(problem),
      under: (s, fn) => this.under(s, fn),
    });
    // Программа отдала список моделей позже, чем его ждали, или обновила его в фоне: каталог собирается заново
    this.engines.watchModels(() => void this.catalog.models().catch(() => undefined));
    // Лимит той же подписки, прочитанный по чужому запросу (консультант Neon после вопроса), — тоже замер движка
    this.engines.watch((id, list) => this.d.onEngineLimits?.(id, list));
    // Разовый переезд профилей помощников на уровни: имя становится ссылкой, только если его семья и ведёт этот уровень
    // («opus» → tier:mid; «haiku» остаётся — лёгкий уровень ведёт другая семья). Таблица семей Claude Code, а не реестр:
    // переезд идёт один раз и не должен пройти впустую оттого, что владелец выключил Claude Code (как у settings.json)
    this.leads = new Leads(this.leadHost(), deps.leadsFile ?? null, deps.reportGapMs ?? REPORT_GAP, (m) => claudeTierRef(m) ?? m);
    this.alarms = new Alarms(this.alarmHost(), deps.alarmsFile ?? null);
    const emitTasks = (list: ReturnType<typeof tasks.list>) => deps.emit("tasks", list);
    const tasksFile = () => this.tasksFile();
    const findProject = (q: string) => this.findProject(q);
    this.review = new ReviewDesk({ leads: this.leads, tasksFile, emitTasks, sendLead: (...a) => this.sendLead(...a) });
    this.keys = new KeysDesk({ vault: deps.vault, findProject });
    this.tidy = new TidyDesk({
      agentDir: deps.agentDir, attachments: deps.attachments, leads: this.leads, tasksFile, emitTasks,
      alarms: (lead) => this.alarms.brief(lead), waitWords: (run) => this.waitWords(run), projectName: (run) => this.projectName(run),
    });
    this.draftDesk = new DraftDesk({
      consultants: deps.consultants, drafts: deps.drafts, attachments: deps.attachments, runs: this.runs, leadOf: (run) => this.leadOf(run),
      findProject, similar: (q) => this.similar(q), notice: (n) => deps.onNotice?.(n),
    });
  }

  /**
   * Шов между будильниками и ядром (core/alarms.ts): окна лимита, квота, остановка исполнителей ведущего и очередь его
   * ходов. Будильнику ведущего — только его исполнители и его вкладка.
   */
  private alarmHost(): AlarmHost {
    const views = () => this.d.engineLimits?.() ?? [];
    // Окна программы, чей лимит ведёт само ядро: подпись группы — название её подписки; выключена — окон нет
    const whole = (): WholeLimits | null => {
      const l = this.d.claudeLimits?.();
      const e = this.metered();
      return l && e && this.engines.on(e.id) ? { engine: e.id, title: this.engines.subscriptionName(e), limits: l } : null;
    };
    return {
      now: () => Date.now(),
      windows: () => limitWindows(views(), whole()),
      resolve: (m) => this.engines.resolve(m),
      engineOf: (m) => this.engines.idOf(m),
      ownLimit: (m) => this.engines.ownLimit(m),
      quotaUntil: (e, m) => this.quota.wakeAt(e, this.engines.ownLimit(m)) ?? 0,
      busy: (e) => [...this.runs.values()].some((r) => r.isActive && this.engines.idOf(r.model) === e),
      measure: (e, gap) => this.d.measureLimits?.(e, gap),
      probeError: (e) => views().find((v) => v.engine === e)?.probe.lastError ?? null,
      stop: (lead, has, why, alarm) =>
        [...this.runs.values()]
          .filter((r) => r.kind === "worker" && r.lead === lead && r.parentRunId && r.isActive && has(r.model))
          .map((r) => (this.softStop(r, { kind: "limit", who: "будильник ведущего", why, alarm }), { id: r.id, title: r.title })),
      wake: (a, title, body, quiet) => (a.run && !quiet ? this.wakeRun(a.run.id, body) : (this.leads.byId(a.lead)?.alarmWake({ id: a.id, title, body, gen: a.gen, quiet }) ?? false)),
      release: (id) => {
        for (const l of this.leads.all()) l.release(id);
      },
      runFreed: (id) => {
        const r = this.runs.get(id);
        if (!r || !this.reportHeld(r, "будильник исполнителя снят, сам он не продолжится")) return;
        r.note("Будильник исполнителя снят: отложенный отчёт уходит ведущему", "plain");
      },
      note: (lead, text, tone) => {
        const l = this.leads.byId(lead);
        if (l && !l.closed) (l.current() ?? l.conversation()).note(text, tone);
      },
      notice: (lead, tone, title, detail) => {
        const l = this.leads.byId(lead);
        this.d.onNotice?.({ tone, title: l && !l.senior ? `${title} · ${l.name}` : title, detail, ...(!l || l.senior ? { action: "drawer" as const } : { href: `#/a/${lead}` }) });
      },
      changed: () => {
        this.d.emit("alarms", this.alarms.view());
        // Защёлка снята (сброс, снятие, срок жизни) — ждавшие её исполнители стартуют сразу
        if ([...this.runs.values()].some((r) => r.kind === "worker" && r.status === "queued")) this.pumpQueue();
        this.emitRuns();
      },
    };
  }

  /**
   * Будильник исполнителя сработал: сообщение ядра в его сессию тем же путём, что у message_worker (sendWorker: лимит,
   * чужая папка и память держат старт как обычно). Не вышло (запуска нет, программа выключена, помощник закрыт) — его
   * отложенный отчёт уходит ведущему с причиной. false — запуска нет вовсе.
   */
  private wakeRun(runId: string, body: string): boolean {
    const r = this.runs.get(runId);
    if (!r) return false;
    r.doing = null;
    try {
      this.sendWorker(r, body, [], [], "Будильник ядра: пора продолжать", "system");
    } catch (e) {
      r.note(`Будильник сработал, но продолжить не вышло: ${(e as Error).message}`, "amber");
      this.reportHeld(r, `исполнитель ждал своего будильника, но продолжить его не вышло (${(e as Error).message})`);
    }
    return true;
  }

  /**
   * Отдать ведущему отчёт, который ждал будильника исполнителя: сам исполнитель уже не продолжится. Состояние узнаётся по
   * запуску, а не по строке doing: перезапуск ядра её не хранит. Занятый и ждущий старта отчитается сам, у открытого
   * листа отчёт — после ответов. false — отдавать нечего.
   */
  private reportHeld(run: Run, why: string): boolean {
    if (!run.parentRunId || run.isActive || run.status === "queued" || run.openSurvey()) return false;
    run.doing = null;
    const full = run.reportReply();
    run.dropHeld();
    // Ход, который оборвал перезапуск ядра, — не итог
    const cut = !!run.restartCut;
    if (!cut) run.review.complete(run);
    this.reportedRev.set(run.id, run.rev);
    const text = full ? this.reportText(run, full) : "(исполнитель завершил ход без текста)";
    this.updateDelegation(run, cut ? "stopped" : "done", (full || text).slice(0, 600));
    this.queueReport(run, cut ? "cut" : "done", `${text}\n\n[Ядро Jarvis: ${why}. Отчёт выше — его последний${cut ? ", ход оборвал перезапуск ядра" : ""}.]`);
    this.scheduleSave(run);
    this.emitRuns();
    return true;
  }

  /**
   * Шов между ведущим и ядром: всё, что ведущий просит у ядра (семь методов, как в плане помощников). Исполнителей ведущий
   * получает только своих.
   */
  private leadHost(): LeadHost {
    return {
      run: (id) => this.runs.get(id),
      workers: (lead) => [...this.runs.values()].filter((r) => r.kind === "worker" && r.lead === lead),
      open: (lead, resume, id, model) => this.openLead(lead, resume, id, model),
      moved: (lead, run) => this.leadMoved(lead, run),
      past: (id) => this.pastTalk(id),
      autonomousProblem: (run, pct) => this.autonomousProblem(run, pct),
      routeWait: (lead) => {
        const d = this.leadRoute(lead);
        return d.kind === "wait" ? { why: d.why, until: d.recheckAtMs } : null;
      },
      rerouted: (lead, run) => this.rerouted(lead, run),
      stored: (lead, ...reports) => this.outbox.put(lead.id, ...reports),
      boxed: (lead) => this.outbox.all().filter((b) => b.lead === lead.id).map((b) => b.report),
      seenReport: (id) => this.outbox.all().some((b) => b.report.id === id) || this.outbox.recent().some((r) => r.id === id),
      delivered: (list, state) => {
        // Запись ленты обычно отложена. Перед снятием единственной дисковой копии сохрани текст и итог
        // в журнале. При сбое между записями restoreReports узнает уже разобранную попытку по этим ID.
        if (state && this.d.persist !== false) {
          for (const id of new Set(list.map((r) => r.shown?.run))) {
            const run = id && this.runs.get(id);
            if (!run) throw fail("Не найден журнал разбора. Отчёт оставлен в ящике.", 400);
            run.save(undefined, true);
          }
        }
        this.outbox.drop(list.map((r) => r.id), state);
      },
      alarmHold: (id) => this.alarms.holdWords(id),
      wakes: (run) => !!this.alarms.ofRun(run.id),
      chainLimit: () => this.getSettings().autoChainLimit,
      projectName: (run) => this.projectName(run),
      notice: (n) => this.d.onNotice?.(n),
      changed: () => this.emitRuns(),
      autoHandoff: () => this.getSettings().autoHandoff ?? DEFAULT_SETTINGS.autoHandoff,
      reportWait: () => this.getSettings().reportWaitMin * 60_000,
      pack: (lead, old, o) => this.tidy.handoffPackFor(lead, old, o),
      dailyTidy: (lead) => this.tidy.dailyTidy(lead),
    };
  }

  /** «Вернуть прошлый разговор» (POST /api/leads/:id/restore, x-jarvis). Модель и мышление — те, что у вкладки сейчас. */
  restoreLead(id: string, from: string): Run {
    const lead = this.leads.open(id);
    const run = lead.restore(from);
    void this.syncLeadChoice(lead).catch((e: Error) => run.note(`Модель вкладки к возвращённому разговору не применилась: ${e.message}`, "amber"));
    return run;
  }

  /** Можно ли сейчас вернуть прошлый разговор ведущего: null или причина словами. */
  returnProblem(id: string, from: string): string | null {
    return this.leads.open(id).returnProblem(from);
  }

  /** Прошлый разговор ведущего. Одну сессию вели несколько запусков (подъём после ошибки, возврат до 2026-12-28) — последний из них. */
  private pastTalk(id: string): Run | undefined {
    const run = this.seek(id);
    if (run?.kind !== "jarvis" || !run.sessionId) return run;
    const twins = [...this.runs.values()].filter((r) => r.kind === "jarvis" && r.lead === run.lead && r.sessionId === run.sessionId);
    return twins.reduce((a, r) => (r.createdAt > a.createdAt ? r : a), run);
  }

  // Прежние имена состояния Джарвиса — обращения к старшему ведущему. В ядре их читает только jarvisId; запись jarvisId
  // и turnDepth, а также chainOf и surveyDone оставлены для проверок ядра (core/checks/*), которые ставят и читают
  // состояние Джарвиса напрямую. Код ядра состояние ведущего меняет только его методами.
  private get jarvisId(): string | null {
    return this.leads.senior.runId;
  }
  private set jarvisId(id: string | null) {
    this.leads.senior.use(id);
  }
  get turnDepth(): number {
    return this.leads.senior.turnDepth;
  }
  set turnDepth(n: number) {
    this.leads.senior.setDepthForChecks(n);
  }
  get chainOf(): ReadonlyMap<string, number> {
    return this.leads.senior.chainOf;
  }
  get surveyDone(): boolean {
    return this.leads.senior.surveyDone;
  }

  /** Ведущий запуска; у запуска закрытого или неизвестного помощника — никто. */
  private leadOf(run: Run): Lead | undefined {
    return this.leads.of(run);
  }

  /**
   * Модель разговора ведущего для запуска: у Джарвиса — его роль, у помощника — его профиль. Там лежит ссылка на уровень
   * («tier:mid») или имя; здесь она становится моделью, которой движок ведёт уровень сейчас. Пусто — работать не на чем.
   */
  private leadModel(lead: Lead): string {
    return this.catalog.modelFor(this.leadRefs(lead)[0] ?? "");
  }

  /** Выбор и резервы ведущего: роль Джарвиса или профиль помощника. Пусто — ни одной включённой программы. */
  private leadRefs(lead: Lead): string[] {
    return lead.senior ? this.roles.refs("lead") : [lead.profile.model, ...(lead.profile.fallbacks ?? [])];
  }

  /**
   * Мышление разговора ведущего на этой модели: у Джарвиса — роль, у помощника — выбор в профиле. Списка программы ещё нет — годится ли необычный уровень, не сказать: выбор остаётся
   * как есть, его сверит подъём процесса (Run.start).
   */
  private leadEffort(lead: Lead, model: string): Effort | null {
    const chosen = lead.senior ? this.roles.pick("lead").effort : lead.profile.effort;
    if (validEffort(chosen) && this.engines.modes(model) === null) return this.catalog.effectiveEffort(model, chosen);
    return lead.senior ? this.roles.effort("lead", model) : this.catalog.effortOr(model, lead.profile.effort, "lead");
  }

  /** Факты о моделях для маршрута (core/route.ts): пригодность для роли (problem), квота, уровень. */
  private routeFacts(problem: (model: string) => string | null): RouteFacts {
    return {
      resolve: (ref) => this.engines.resolve(ref.trim()),
      off: (ref) => this.catalog.programOff(ref.trim()),
      unlisted: (ref) => this.catalog.unlisted(ref.trim()),
      problem,
      closedUntil: (model) => this.quota.wakeAt(this.engines.idOf(model), this.engines.ownLimit(model)) ?? 0,
      closedWords: (model) => this.limitWords(model),
      tier: (model) => this.catalog.tierOf(model),
    };
  }

  /** Маршрут ведущего сейчас: выбор, резерв владельца или ожидание сброса квоты. */
  leadRoute(lead: Lead): RouteDecision {
    const refs = this.leadRefs(lead);
    if (!refs.length) return { kind: "blocked", why: NO_ENGINE };
    return route({ refs, source: "owner" }, this.routeFacts((m) => this.catalog.leadProblem(m)));
  }

  /** Модель нового разговора ведущего: по маршруту; ждать или отказ — модель выбора, как до резервов (ход сам скажет, что не так). */
  private routedLeadModel(lead: Lead): string {
    const d = this.leadRoute(lead);
    return d.kind === "start" ? d.model : this.leadModel(lead);
  }

  /** Программа маршрута вкладки не та, что ведёт разговор run: причина словами (с причиной резерва, если он идёт) или null. */
  private leadMoved(lead: Lead, run: Run): string | null {
    const d = this.leadRoute(lead);
    const goal = d.kind === "start" ? d.model : this.leadModel(lead);
    const onReserve = this.leadRefs(lead).slice(1).some((ref) => this.engines.resolve(ref) === run.model);
    const mv = this.programMove(goal, run.model) ?? (goal !== run.model && (onReserve || this.limitBlocked(run.model) || (d.kind === "start" && d.why)) ? `${run.model} → ${goal}` : null);
    return mv && d.kind === "start" && d.why ? `${mv}; ${d.why}` : mv;
  }

  /** Разговор run на программе, закрытой квотой, а маршрут вкладки ведёт на другую программу: причина или null. */
  private rerouted(lead: Lead, run: Run): string | null {
    if (!this.limitBlocked(run.model)) return null;
    const d = this.leadRoute(lead);
    const mv = d.kind === "start" && d.model !== run.model ? this.programMove(d.model, run.model) ?? `${run.model} → ${d.model}` : null;
    return mv ? `${mv} (${this.limitWords(run.model)})` : null;
  }

  /**
   * Разовый переезд на уровни моделей прошёл при старте ядра (core/schedule.ts, решение владельца 06.12): Джарвис
   * переведён на рабочий уровень. Живой разговор получает новую модель сразу, в ленте — заметка, как вернуть прежнюю.
   */
  async tiersMoved(from: string): Promise<void> {
    // Читаемые названия моделей — из списка программы (служебный запрос, модель не вызывается); не ответила — id
    await this.catalog.models().catch(() => undefined);
    const now = this.leadModel(this.leads.senior);
    const was = this.catalog.modelFor(from);
    const run = this.jarvis();
    await run.setModel(now);
    // Уровень мышления Джарвиса, которого у новой модели нет, возвращается к «по умолчанию», как при смене модели в панели
    const level = this.roles.pick("lead").effort;
    if (level && this.catalog.effortProblem(now, level, "lead")) {
      await this.d.applySettings?.({ roles: { lead: { effort: "" } } }).catch(() => undefined);
      // Отказ программы уже назван в ленте разговора
      await run.setEffort(this.roles.effort("lead", now)).catch(() => undefined);
    }
    // Заметка — только если модель сменилась: та же семья («opus» и «claude-opus-5-5») — не смена (приёмка 06.12)
    const same = was === now || (!!this.engines.family(was) && this.engines.family(was) === this.engines.family(now));
    if (!same) {
      run.note(
        `Уровни моделей: Джарвис переведён на рабочую модель (${this.catalog.modelLabel(now)}), прежняя — ${this.catalog.modelLabel(was)}. Старшая модель теперь приходит консультантом и на трудные запуски. Вернуть прежнюю можно в настройках Джарвиса.`,
        "plain",
      );
    }
    this.emitRuns();
  }

  // При старте каталог отдельной программы может быть ещё пуст, а в профиле — ссылка на уровень.
  // Запоминаем только такие разговоры. Обновление списка не меняет живую сессию или резерв.
  private readonly coldLeads = new Map<string, string>();

  /** Только программы восстановленных разговоров. Читаем список моделей с обычным таймаутом, без генерации. */
  async syncLeadModels(): Promise<void> {
    const leads = this.leads.list().filter(l => l.current());
    const needed = new Set<string>();
    for (const lead of leads) {
      const ref = this.leadRefs(lead)[0];
      if (!ref) continue;
      const id = this.engines.idOf(ref);
      if ((this.engines.blind(ref) || this.levelUnread(lead, ref)) && this.engines.idOf(lead.current()!.model) === id) needed.add(id);
    }
    if (needed.size) await this.engines.models(false, needed);
    for (const lead of leads) await this.syncLeadChoice(lead);
  }

  /** Программа списка ещё не прислала, а выбран уровень не из пяти обычных: годится ли он, пока не сказать. */
  private levelUnread(lead: Lead, ref: string): boolean {
    const chosen = lead.senior ? this.roles.pick("lead").effort : lead.profile.effort;
    return !!chosen && this.engines.modes(ref) === null && !!this.catalog.effortProblem(ref, chosen, "lead");
  }

  private async syncLeadChoice(lead: Lead) {
    const run = lead.current();
    if (!run) return;
    const ref = this.leadRefs(lead)[0];
    if (!ref) return;
    const want = this.engines.resolve(ref);
    const id = this.engines.idOf(ref);
    this.coldLeads.delete(run.id);
    if (!this.engines.on(id) || this.programMove(ref, run.model)) return;
    if (!want || !this.catalog.isJarvisModel(want)) {
      if (!run.isAlive) this.coldLeads.set(run.id, ref);
      return;
    }
    if (run.model !== want) await run.setModel(want);
    if (run.isActive || run.isAlive || lead.current() !== run) return;
    // Уровень проверит только список программы: придёт он — выбор сверится снова
    if (this.engines.blind(ref) || this.levelUnread(lead, ref)) this.coldLeads.set(run.id, ref);
    const effort = this.leadEffort(lead, want);
    if (run.effort !== effort) await run.setEffort(effort).catch(() => undefined);
  }

  private async retryColdLeads() {
    if (!this.coldLeads.size) return;
    for (const lead of this.leads.list()) {
      const run = lead.current();
      if (!run || !this.coldLeads.has(run.id)) continue;
      const ref = this.coldLeads.get(run.id)!;
      this.coldLeads.delete(run.id);
      if (run.isAlive || run.status !== "idle" || this.leadRefs(lead)[0] !== ref) continue;
      if (run.model === ref || run.model === this.engines.resolve(ref)) await this.syncLeadChoice(lead);
    }
  }

  // Каталог моделей: маршруты панели, правка настроек и проверки зовут его у Control
  models(force?: boolean) {
    return this.catalog.models(force);
  }
  modelFor(value: string) {
    return this.catalog.modelFor(value);
  }
  resolveModel(requested: string | undefined, fallback: string) {
    return this.catalog.resolveModel(requested, fallback);
  }
  namedModelProblem(raw: string | undefined) {
    return this.catalog.namedModelProblem(raw);
  }
  isKnownModel(model: string) {
    return this.catalog.isKnownModel(model);
  }
  isJarvisModel(model: string) {
    return this.catalog.isJarvisModel(model);
  }
  leadProblem(model: string, who?: string) {
    return this.catalog.leadProblem(model, who);
  }
  runFallbacksValue(raw: unknown) {
    return this.catalog.runFallbacksValue(raw);
  }
  launchProblem(model: string, role: WorkerRole | null, mode: string, browser: boolean) {
    return this.catalog.launchProblem(model, role, mode, browser);
  }
  effortProblem(model: string, effort: string, place: ModePlace | null) {
    return this.catalog.effortProblem(model, effort, place);
  }
  engineList() {
    return this.catalog.engineList();
  }
  hasEngine(id: string) {
    return this.catalog.hasEngine(id);
  }
  engineDefaultOn(id: string) {
    return this.catalog.engineDefaultOn(id);
  }
  engineProblem(id: string) {
    return this.catalog.engineProblem(id);
  }
  engineTiersProblem(id: string, picks: unknown) {
    return this.catalog.engineTiersProblem(id, picks);
  }
  async engineStatus(id: string) {
    const s = await this.catalog.engineStatus(id);
    // Владелец только что вошёл, а списка моделей ещё нет: спросить его сейчас, а не когда панель попросит
    if (s.account && this.engines.cold(id)) void this.catalog.models().catch(() => undefined);
    else void this.rolesChanged();
    return s;
  }
  engineLogin(id: string, cancel?: boolean) {
    return this.catalog.engineLogin(id, cancel);
  }
  warmEngine(id: string, late: () => void) {
    return this.catalog.warmEngine(id, late);
  }
  /** Уровни моделей основной программы: ссылки в них полные, поэтому ведущий на любой подписке зовёт живую модель. */
  tiersView() {
    return this.catalog.tiersView(this.roles.main());
  }
  /** Модели остальных программ для live_state: уровни основной там уже есть (tiersView). */
  get otherModels() {
    const main = this.roles.main();
    return this.catalog.lineup.filter((m) => this.engines.idOf(m.model) !== main);
  }

  getSettings(): Settings {
    return { ...DEFAULT_SETTINGS, ...(this.trial ?? this.d.settings?.()) };
  }

  /** Ответить так, будто настройки уже s: правку проверяют до записи. Только синхронно — между делом ядро живёт по принятым. */
  private under<T>(s: Settings, fn: () => T): T {
    const was = this.trial;
    this.trial = s;
    try {
      return fn();
    } finally {
      this.trial = was;
    }
  }

  /** Роли и основная подписка из правки настроек (RoleDesk.apply): проверка на копии и что сменилось у Джарвиса. */
  planRoles(...a: Parameters<RoleDesk["apply"]>) {
    return this.roles.apply(...a);
  }

  // ---------- общее ----------

  private deps(): RunDeps {
    return {
      query: this.engines.query,
      localModel: (old, model) => {
        const hit = this.engines.of(model);
        if (!hit || this.programMove(model, old)) throw fail("Смена программы требует нового разговора.", 409);
        return hit.model;
      },
      emit: (type, payload) => {
        if (type === "run-item") return void this.d.emit("run-item", payload, true);
        // Любая смена состояния запуска может отпустить ждущего старта или освободить Джарвиса. Ждущие и отчёты
        // проверяются здесь, а не в каждом месте, где запуск заканчивается, падает или останавливается.
        this.schedulePass();
        this.emitRuns();
      },
      onQuota: (signal, model) => this.onQuota(signal, model),
      guardPct: (model) => this.guardPctOf(this.engines.idOf(model)),
      // Сообщение владельца — на диск сразу. Запуск, которого ещё нет в списке, запишет обычный порядок
      saveNow: (run) => {
        if (this.d.persist !== false && !this.closing && this.runs.get(run.id) === run) run.save();
      },
      onSave: () => this.d.onProblems?.(),
      modelLabel: (model) => this.catalog.modelLabel(model),
      program: (model) => this.engines.of(model)?.engine.title ?? null,
      windowOf: (model) => this.engines.windowOf(model),
      subscription: (model) => {
        const e = this.engines.of(model)?.engine;
        return e ? this.engines.subscriptionName(e) : null;
      },
      ...(this.d.changes ? { changes: this.d.changes } : {}),
      nativePdf: (model) => this.engines.of(model)?.engine.traits.nativePdf === true,
      effortProblem: (run) => this.catalog.effortProblem(run.model, run.effort ?? "", placeOfRun(run)),
      effectiveEffort: (model, value) => this.catalog.effectiveEffort(model, value),
      // Списка режимов ещё нет (ядро только поднялось) — решает сама программа: запуск сверит её ответ на подъёме
      modeProblem: (run, id) => (this.engines.modes(run.model) === null ? null : this.catalog.switchProblem(run.model, id, placeOfRun(run))),
      turnProblem: (run, turn) => this.catalog.turnRefusal(run.model, turn, placeOfRun(run)),
      modesReady: async (run) => void (this.engines.modes(run.model) === null && (await this.models())),
      can: (model) => this.engines.of(model)?.engine.traits.live ?? [],
      writeGuard: this.writeGuard,
      flows: this.flows,
      flowGraceMs: this.d.flowGraceMs,
      flowStopMs: this.d.flowStopMs,
      onTurnEnd: (run) => this.handleTurnEnd(run),
      onDelivery: (run, event) => this.leadOf(run)?.delivery(run, event),
      hasInFlightReports: (run) => run.kind === "jarvis" && !!this.leadOf(run)?.hasInFlightReports(run),
      onRequirement: (run, text) => this.recordTask(run, amendTask(taskOf(run), text, "owner")),
      // Карточка делегирования у Джарвиса показывала бы «готово», пока исполнитель снова работает.
      onSelfTurn: (run) => this.updateDelegation(run, "running"),
      onWaiting: (run, item) => this.handleWaiting(run, item),
      onError: (run) => this.handleWorkerFailure(run),
      claim: (run, mode) => {
        const h = this.claims.holder(run, mode);
        return h ? this.holdWords(h, run) : null;
      },
      attachments: this.d.attachments,
      retryPauseMs: this.d.retryPauseMs,
      cutPlan: (run, loop, streak) => this.cutPlan(run, loop, streak),
      restartProblem: (run) => this.restartProblem(run),
      restartWaits: (run) => this.restartWaits(run),
      cutResumed: (run, n) => this.cutResumed(run, n),
      resumePauseMs: this.d.resumePauseMs,
      bgWaitMs: this.d.bgWaitMs,
      bgGraceMs: this.d.bgGraceMs,
      agentsRetryMs: this.d.agentsRetryMs,
      ...(this.res ? { res: this.res } : {}),
    };
  }

  /**
   * Свой недельный лимит модели (у старшей — свой, он кончается раньше общего), если он не ниже порога владельца;
   * иначе null. Имя лимита даёт реестр движка (ownLimit), процент — замер подписки. Порог — topGuardPct или общий.
   * Замера нет либо он старше окна — null: неизвестное не блокирует. Модель без своего лимита — null.
   */
  private ownLimitOver(model: string): { name: string; pct: number } | null {
    const name = this.engines.ownLimit(model);
    if (!name) return null;
    const pct = this.d.modelLimitPct?.(name) ?? null;
    const s = this.getSettings();
    return pct !== null && pct >= (s.topGuardPct ?? s.limitGuardPct) ? { name, pct } : null;
  }

  /** Отказ старшей модели в утреннем обходе: запуск, продолжение исполнителя (решение владельца 06.12). */
  morningTopWords(model: string): string {
    const id = this.engines.idOf(model);
    return `в утреннем обходе ${TIER_WORDS.top} модель (${this.catalog.modelLabel(model)}) не запускается и не продолжается: её дорогой лимит без владельца не тратится. Возьми model: "${this.catalog.ref(id, "mid")}" (${this.catalog.midLabel(id)}) или напиши в сводке, что предлагаешь.`;
  }

  /**
   * Почему старшая модель сейчас недоступна консультанту и запуску ведущего: свой лимит исчерпан (отказ сервера) или
   * не ниже порога владельца. null — доступна. model — модель старшего уровня.
   */
  topProblem(model: string): string | null {
    const name = this.engines.ownLimit(model);
    if (name && this.quota.ownUntil(this.engines.idOf(model), name)) return `свой лимит ${name} исчерпан до сброса`;
    if (this.limitBlocked(model)) return this.limitWords(model);
    const over = this.ownLimitOver(model);
    return over ? `лимит ${over.name} ${Math.round(over.pct)} % не ниже порога ${this.getSettings().topGuardPct ?? this.getSettings().limitGuardPct} %` : null;
  }

  /**
   * Лимит подписки движка, который отдаёт его сам (Engine.limits), для модели запуска, если он не ниже порога этого движка (guardPctOf); иначе null.
   * Порог смотрит на группу лимита, в которую движок записал модель, и на большее из её свежих окон (5 часов, неделя):
   * новая модель той же группы подхватывается без правки кода. Замера нет или все окна старые — null.
   */
  private engineOver(model: string): { pct: number; account: string } | null {
    // Лимит подписки своей программы отдают не все движки: у Claude Code свой учёт (общий недельный порог limitGuardPct)
    if (!this.engines.of(model)?.engine.limits) return null;
    const hit = groupPct(this.d.engineLimits?.() ?? [], model);
    return hit && hit.pct >= this.guardPctOf(this.engines.idOf(model)) ? hit : null;
  }

  /**
   * Лимит подписки этой модели не ниже порога её программы, словами; null — запас есть или замера нет. Чей лимит меряет
   * само ядро, у той порог общий (limitGuardPct), у остальных — свой (engineOver). Чужой лимит сюда не попадает.
   */
  private overLimit(model: string): string | null {
    if (!this.engines.metered(this.engines.idOf(model))) {
      const hit = this.engineOver(model);
      return hit && `лимит ${hit.account} ${Math.round(hit.pct)} %`;
    }
    const pct = this.d.weeklyLimitPct?.() ?? null;
    return pct !== null && pct >= this.getSettings().limitGuardPct ? `недельный лимит ${Math.round(pct)} %` : null;
  }

  /** Есть ли у роли запас на вызов без владельца: ей есть на чём идти, и лимит этой программы ниже порога. */
  roleFree(role: LaunchRole): boolean {
    if (this.roles.blind(role)) return true;
    const d = this.roles.route(role);
    return d.kind === "start" && !this.overLimit(d.model);
  }

  /**
   * Чего роль ждёт на этой модели, словами для панели. Исчерпанный лимит держит любую; порог — только вызовы без владельца
   * (обход и сводки): остальным у порога нужен его клик, но работать они могут.
   */
  private roleHeld(role: RoleId, model: string): string | null {
    if (role === "consult") {
      const why = this.topProblem(model);
      return why && `Недоступен: ${why}`;
    }
    if (this.limitBlocked(model)) return this.quotaWords(model);
    if (role === "morning") return this.workerGuard(model, true);
    const over = role === "service" ? this.overLimit(model) : null;
    return over && `Фоновые сводки ждут: ${over} не ниже порога.`;
  }

  /** Что панель уже знает о ролях и о маршрутах вкладок (rolesChanged). */
  private sent = { roles: "", routes: "", models: "" };

  /**
   * Роли могли смениться — из-за настроек, входа, списка моделей или лимита. Событие уходит, только когда панели есть что
   * показать иначе: по нему она перечитывает список моделей, а список зовёт сюда же, и без сверки круг не кончился бы.
   * Маршруты вкладок считаются из того же, поэтому список ведущих уходит вслед.
   */
  rolesChanged(): Promise<void> {
    return quietly("roles", async () => {
      await this.catalog.checkReady();
      if (this.closing) return;
      // Список уходит целиком: если сменились только цена или причина режима, по ролям этого не видно
      if (this.catalog.stamp !== this.sent.models) {
        this.sent.models = this.catalog.stamp;
        this.d.emit("models", this.catalog.list);
      }
      const roles = this.roles.view();
      const now = JSON.stringify([roles, this.catalog.stamp]);
      if (now !== this.sent.roles) {
        this.sent.roles = now;
        this.d.emit("roles", roles);
      }
      const leads = this.leadsView();
      const routes = JSON.stringify(leads.map((l) => [l.id, l.model, l.effort, l.fallbacks, l.route]));
      if (routes !== this.sent.routes) {
        this.sent.routes = routes;
        this.d.emit("leads", leads);
      }
    });
  }

  private async listed(): Promise<void> {
    await this.retryColdLeads();
    void this.rolesChanged();
  }

  /** Одинаковая мягкая граница для прямого выбора, резерва, продолжения и автоповтора. */
  private workerGuard(model: string, continuation = false): string | null {
    const own = this.ownLimitOver(model);
    const hit = own ? { account: own.name, pct: own.pct } : this.engineOver(model);
    if (!hit) return null;
    const summary = `Лимит ${hit.account} ${Math.round(hit.pct)} %`;
    // Свой лимит модели подписку не закрывает: рабочая модель той же программы открыта. Порог всей подписки держит и её —
    // тогда годится рабочая основной программы, если это другая
    const id = this.engines.idOf(model);
    const spare = own ? id : this.roles.main();
    return continuation || spare === null || (!own && spare === id) ? `${summary} не ниже порога.` : `${summary}, можно запустить на рабочей модели (${this.catalog.midLabel(spare)}).`;
  }

  /** Отдельная карточка продолжения действует на один текст и условия, которые видел владелец. */
  private readonly continuations = new WeakMap<Run, { stamp: string; speed?: string; text: string; until: number }>();

  private autonomousProblem(run: Run, pct?: number): string | null {
    if (this.limitBlocked(run.model)) return this.quotaWords(run.model);
    const bad = this.catalog.leadProblem(run.model);
    if (bad) return bad;
    if (pct !== undefined) return pct >= this.guardPctOf(this.engines.idOf(run.model)) ? `Порог расхода достигнут (${pct} %).` : null;
    return this.workerGuard(run.model);
  }

  private launchStamp(w: Run): string {
    return JSON.stringify([w.lead, w.model, w.role, w.mode, w.effort, w.on, w.access, this.getSettings().autonomy]);
  }

  private approvalStamp(w: Run): string {
    const s = this.getSettings();
    return JSON.stringify([this.launchStamp(w),
      this.guardPctOf(this.engines.idOf(w.model)), s.topGuardPct ?? s.limitGuardPct, this.workerGuard(w.model)]);
  }

  private guardToken(w: Run): string {
    return createHash("sha256").update(JSON.stringify([w.id, w.queuedAt, w.items.at(-1)?.id, this.approvalStamp(w)])).digest("hex");
  }

  private steering(w: Run): boolean {
    return w.isActive && w.isAlive && !w.retryPending && !w.bgWaiting;
  }

  /** Терять подтверждение при неизвестном исходе безопаснее, чем применять его к следующему поручению. */
  private admitMessage(w: Run, text: string, origin: "owner" | "lead" | "system", speed?: string) {
    const ticket = this.continuations.get(w);
    this.continuations.delete(w);
    const approved = origin === "owner" || (origin === "lead" && !!ticket && ticket.until > Date.now() && ticket.speed === speed && ticket.text === text && ticket.stamp === this.approvalStamp(w));
    if (origin === "lead" && ticket && ticket.text === text && !approved)
      throw fail("Условия продолжения изменились. Нужно актуальное решение владельца.", 409);
    // Поправка идущему ходу и ход ядра продолжают работу, режимы которой уже разрешены; новый ход ведущего — нет
    const same = origin === "system" || this.steering(w);
    const guard = same ? null : (this.modeCard(w.role, w.mode, w.model, { effort: w.effort, speed, on: w.on }) ?? this.workerGuard(w.model));
    if (origin === "lead" && !approved && guard)
      throw fail(`${guard} Продолжение требует нового подтверждения владельца.`, 409);
    this.guardInput(w, approved, { same });
  }

  /** Режимы, которые ведущий берёт только карточкой, словами с ценой; null — карточка из-за них не нужна. */
  private modeCard(role: WorkerRole | null | undefined, mode: string, model: string, want: { effort?: string | null; speed?: string; on?: readonly string[] }): string | null {
    if (this.longLevel(model, want.effort)) return LONG_CARD;
    return this.catalog.modeApproval(model, want, this.roles.pick(jobOf(role ?? null, mode)));
  }

  /** reserve — запуск ушёл на резерв роли; same — ход продолжает работу, режимы которой уже разрешены. */
  private guardInput(w: Run, approved: boolean, { reserve = false, same = false } = {}) {
    const launch = this.launchStamp(w);
    const stamp = approved ? this.approvalStamp(w) : null;
    const measured = approved ? this.engineOver(w.model)?.pct : undefined;
    w.admissionCheck = (pct, during) => {
      // Согласие на уже начатый ход не отзывается следующим замером. Полный запрет проверяет движок.
      if (during && approved) return null;
      if (this.limitBlocked(w.model)) return this.quotaWords(w.model);
      const off = this.catalog.engineOff(w);
      if (off) return off;
      // Условия запуска сверяет только новая задача: начатый ход после паузы идёт дальше на своих, как и без очереди
      const fresh = w.status === "queued" && !w.turnHeld;
      if (fresh && this.launchStamp(w) !== launch)
        return "Изменились условия запуска. Проверь модель и доступ перед подтверждением.";
      if (fresh && reserve && !this.roles.pick(jobOf(w.role, w.mode)).fallbacks.some((ref) => this.engines.resolve(ref) === w.model))
        return "Выбранной модели больше нет в резервах. Подтверди запуск отдельно.";
      if (pct !== undefined && measured !== undefined && pct > measured && pct >= this.guardPctOf(this.engines.idOf(w.model)))
        return `Расход вырос до ${Math.round(pct)} %. Подтверди новый ход на ${w.model} отдельно.`;
      if (stamp && stamp === this.approvalStamp(w)) return null;
      if (w.job) return null;
      const modes = same ? null : this.modeCard(w.role, w.mode, w.model, { effort: w.effort, on: w.on });
      if (modes) return modes;
      if (pct !== undefined) return pct >= this.guardPctOf(this.engines.idOf(w.model))
        ? `Лимит ${Math.round(pct)} % достиг порога. Новый ход на ${w.model} ждёт подтверждения владельца.` : null;
      return this.workerGuard(w.model);
    };
  }

  /**
   * Почему ядро не начнёт после паузы автоматический ход. Порог расхода смотрит действующее решение того же хода
   * (admissionCheck): подтверждение владельца повтор не теряет, а ход по его реплике в разговоре ведущего (проверки нет)
   * держит только исчерпанная квота.
   */
  private restartProblem(run: Run): { why: string; kind?: "quota" } | null {
    if (this.closing || run.softStop) return { why: "ядро или исполнитель остановлены" };
    if (this.limitBlocked(run.model)) return { why: this.quotaWords(run.model), kind: "quota" };
    if (!this.engines.knows(run.model)) return { why: "модель больше недоступна" };
    const why = run.admissionCheck?.();
    return why ? { why } : null;
  }

  /** Чего автоматическому ходу исполнителя ждать в очереди; ничего — память под него бронируется здесь же, как в pumpQueue. */
  private restartWaits(run: Run): string | null {
    if (run.kind !== "worker") return null;
    const alarm = this.alarms.holdsStart(run.lead, run.model);
    const why = this.res?.startShort(this.memFloor()) ? "на машине мало свободной памяти"
      : this.res?.cpuShort(this.startInfo(run)) ? "процессор загружен"
      : alarm ? `сброса окна по будильнику ${alarm.id}` : null;
    if (why) this.updateDelegation(run, "queued");
    else this.res?.reserve(run.id, this.startInfo(run));
    return why;
  }

  /**
   * Порог лимита подписки программы: выбор владельца (engineGuards), иначе свой порог реестра движка, иначе общий
   * engineGuardPct. У программы, чей лимит меряет само ядро, — порог недельного лимита.
   */
  guardPctOf(id: string): number {
    const s = this.getSettings();
    if (this.engines.metered(id)) return s.limitGuardPct;
    return s.engineGuards?.[id] ?? this.engines.get(id)?.guardPct ?? s.engineGuardPct ?? 95;
  }

  /**
   * Исчерпан ли лимит подписки, на которой идёт модель: смотрит движок, который её ведёт. Лимит одной подписки запуски
   * другой не держит.
   */
  limitBlocked(model: string): boolean {
    // Исчерпан свой лимит модели (у старшей): закрыта она, а не подписка — рабочая модель той же подписки идёт дальше
    return this.quota.blocked(this.engines.idOf(model), this.engines.ownLimit(model));
  }

  /** Чей лимит исчерпан — словами для отказа: свой лимит модели, подписка программы или её название. */
  limitWords(model: string): string {
    const own = this.engines.ownLimit(model);
    if (own && this.quota.ownUntil(this.engines.idOf(model), own)) return `Свой лимит ${own} исчерпан`;
    const e = this.engines.program(model);
    return `Лимит подписки ${e?.account ?? e?.title ?? this.engines.idOf(model)} исчерпан`;
  }

  /** Отказ квоты модели словами со сроком, до которого ядро держит модель закрытой (core/quota.ts). */
  private quotaWords(model: string): string {
    const at = this.quota.wakeAt(this.engines.idOf(model), this.engines.ownLimit(model));
    return `${this.limitWords(model)}${at ? `, ядро ждёт сброса до ${dayClock(at)}` : ""}.`;
  }

  /**
   * Почему утренний обход не запускает и не продолжает исполнителя на этой модели, или null. Обход идёт без владельца, а
   * всё, что прочитает исполнитель, уходит поставщику модели. Поэтому программы в обходе — только те, которым владелец сам
   * отдал роли исполнителей: выбрать другую вправе он, а не ведущий. Программа — по префиксу модели, выключатель не важен.
   */
  morningEngineProblem(model: string): string | null {
    const ours = this.roles.programs();
    if (ours.has(this.engines.idOf(model))) return null;
    const e = this.engines.program(model);
    const names = [...ours].map((id) => this.engines.get(id)?.title ?? id).join(", ");
    return `В утреннем обходе исполнители на модели ${this.catalog.modelLabel(model)}${e ? ` (${e.title})` : ""} не запускаются и не продолжаются: владельца рядом нет, а всё, что такой исполнитель прочитает в проекте, уходит ${e?.account ? `в ${e.account}` : "поставщику модели"}. ${names ? `Роли исполнителей владелец отдал другим программам (${names}): не называй model — ядро возьмёт модель роли, —` : "Ни одной программе роли исполнителей не отданы:"} или напиши в сводке, что предлагаешь.`;
  }

  /** Включённые движки, которые отдают лимит подписки, с порогом каждого (guardPctOf): «Топливо» показывает его на шкале. */
  limitEngines(): LimitEngine[] {
    return this.engines.limited().map((e) => ({ ...e, guardPct: this.guardPctOf(e.id) }));
  }

  /** Включённые программы, которые ведут исполнителей: «Арсенал» показывает, кому из них что достанется. */
  workerEngines(): Engine[] {
    return this.engines.list().filter((e) => e.on && e.engine.traits.worker).map((e) => e.engine);
  }

  /** Спросить лимит включённого движка (модели — полными id). Отказ — словами программы. */
  engineLimits(id: string) {
    return this.engines.limits(id);
  }

  /**
   * Что делать с исполнителем, которого оборвал предел шагов (решение владельца 2026-11-24, пересмотрено 2026-12-05 по
   * замеру недели: автопродолжение ни разу не сработало, 37 ходов ведущего ушли на «продолжай»). Чистая функция: решает,
   * ничего не меняет; ядро зовёт её на обрыве, в момент подсказки и ещё раз, когда кончается пауза перед продолжением.
   * resume — ядро продолжает того же исполнителя само; wrap — просит у него короткий отчёт без инструментов, потом отчёт
   * уходит ведущему; report — отчёт «оборван» сразу, без нового вызова модели. Защита держится на признаке зацикливания
   * (loop, считает Run) и потолке RESUME_MAX подряд, а не на глубине автоцепочки: продолжение не добавляет хода ведущему.
   */
  private cutPlan(run: Run, loop: string | null, streak: number): CutPlan {
    // Ручная сессия владельца и утренний обход: ведущего нет — отчёт как раньше, без причин лимитов
    const lead = run.kind === "worker" && run.parentRunId ? this.leadOf(run) : null;
    if (!lead || lead.closed) return { act: "report", why: "" };
    // Лимиты: новый вызов модели не идёт вовсе — ни продолжение, ни просьба об отчёте
    if (this.closing) return { act: "report", why: "ядро выключается" };
    // Ядро попросило его мягко остановиться (память, лимит, ведущий): продолжать его само оно не будет
    if (run.softStop) return { act: "report", why: `исполнитель остановлен мягко (${run.softStop.why})` };
    if (this.limitBlocked(run.model)) return { act: "report", why: "лимит подписки исчерпан" };
    const own = this.ownLimitOver(run.model);
    if (own) return { act: "report", why: `лимит ${own.name} ${own.pct} % не ниже порога` };
    const eng = this.engineOver(run.model);
    if (eng) return { act: "report", why: `лимит ${eng.account} ${eng.pct} % не ниже порога` };
    // Ждёт владельца (карточка, лист): дальше его ход, а не ядра
    if (run.pendingSummary() || run.openSurvey()) return { act: "report", why: "исполнитель ждёт владельца" };
    if (run.role !== "work") return { act: "wrap", why: "разведка, план и приёмка только читают: их предел — потолок расхода на чтение, ядро их не продолжает" };
    if (loop) return { act: "wrap", why: `похоже на зацикливание — ${loop}` };
    if (streak >= RESUME_MAX) return { act: "wrap", why: `ядро уже продолжило его ${streak} раза подряд без твоего слова` };
    // Автоцепочка выключена владельцем (лимит 0): ничего без его слова, но отчёт нужен
    if (this.getSettings().autoChainLimit === 0) return { act: "wrap", why: "автоцепочка выключена (лимит 0): ядро само не продолжает" };
    // Порог лимита своей программы: продолжение — новый полный ход, его не начинаем
    const over = this.overLimit(run.model);
    if (over) return { act: "wrap", why: `${over} не ниже порога защиты` };
    return { act: "resume", why: "" };
  }

  /** Ядро продолжило исполнителя само: ведущему строка с его следующим сообщением, карточка делегирования остаётся «работает». */
  private cutResumed(run: Run, n: number) {
    // в текущий разговор ведущего: после пересменки parentRunId указывает на прошлый, и строка там потерялась бы
    const to = this.leadOf(run)?.current() ?? (run.parentRunId ? this.runs.get(run.parentRunId) : undefined);
    to?.carry.push(`Исполнитель #/r/${run.id} (${this.projectName(run)}, «${run.title}») дошёл до предела шагов, ядро продолжило его само (${n}-й раз подряд). Пока он работает, не перезапускай его и не пиши «продолжай»; отчёт придёт, когда он закончит или ядро остановит его с причиной`);
    this.updateDelegation(run, "running", `предел шагов — ядро продолжило само (${n}-й раз подряд)`);
  }

  // ---------- вложения ----------

  documentProblem(model: string, ids: readonly string[], _role: WorkerRole | null): string | null {
    if (!ids.length) return null;
    const store = this.d.attachments;
    return store ? store.documentProblem(ids, this.engines.of(model)?.engine.traits.nativePdf === true) : "Вложения сейчас недоступны.";
  }

  /** Модель, которой уйдёт следующее сообщение ведущему: свободный разговор перед ходом переезжает по маршруту вкладки, занятый — нет. */
  private nextModel(lead: Lead): string {
    const cur = lead.current();
    return cur && !lead.handingOff && (lead.busy() || cur.openSurvey()) ? cur.model : this.routedLeadModel(lead);
  }

  /** Папки памяти нет — отказ до отправки: процесс ведущего без неё не стартует, а реплика осталась бы в упавшем разговоре. */
  private refuseLost() {
    if (this.d.agentDir) refuseLost(this.d.agentDir);
  }

  /** Негодное вложение — отказ до отправки: из запуска он перевёл бы разговор в ошибку вместе с идущим ходом. */
  private refuseFiles(model: string, ids: readonly string[]) {
    const problem = this.documentProblem(model, ids, null);
    if (problem) throw fail(problem, 400);
  }

  /** Инструментам модели не хватает знания id. Владелец может явно приложить файл к другому разговору. */
  canReadAttachment(run: Run, id: string): boolean {
    if (run.attachmentIds.has(id)) return true;
    const meta = this.d.attachments?.meta(id);
    if (!meta || !meta.runId) return false;
    if (meta.runId === run.id) return true;
    const source = this.seek(meta.runId);
    return !!source && source.kind === "worker" && source.lead === run.lead && !!source.parentRunId &&
      (source.taskState?.report?.id === id || source.taskState?.brief?.id === id);
  }

  /** Открытые с владельцем вложения и материалы продолжения именно этой задачи. */
  checked(ids: string[] | undefined, run?: Run, continuation?: Continuation): string[] {
    if (!ids?.length) return [];
    if (!this.d.attachments) throw fail("Вложения сейчас недоступны", 503);
    const checked = this.d.attachments.checkMessage(ids);
    if (run) {
      const source = continuation && this.seek(continuation.runId);
      // Ручному запуску владельца назначен тот же ведущий по умолчанию. Файл из него не выдан вкладке.
      const inherited = source?.kind === "worker" && source.parentRunId && source.lead === run.lead && taskOf(source).version === continuation?.version ? taskOf(source) : null;
      if (checked.some((id) => !this.canReadAttachment(run, id) && !inherited?.attachments.includes(id) && !inherited?.files.includes(id)))
        throw fail("Вложение не найдено в этом разговоре. Попроси владельца приложить его сюда.", 403);
    }
    return checked;
  }

  /**
   * Передать вложения исполнителю. see — то, что он должен увидеть: изображения, PDF и небольшой текст уйдут
   * блоками в сообщении. have — то, что нужно файлом; туда же попадает из see всё, что блоком не встроить
   * (большой текст, docx, архив). Файлы ядро кладёт копией в <проект>/.jarvis-inbox/<запуск>/ и дописывает пути
   * к задаче. Разведка и приёмка в проект не пишут — для них копия это отказ.
   */
  private handOver(cwd: string, runId: string, role: WorkerRole | null, see: string[], have: string[]): { embed: string[]; copied: string[]; note: string } {
    const att = this.d.attachments;
    if (!att || (!see.length && !have.length)) return { embed: [], copied: [], note: "" };
    const plan = att.plan(see.filter((id) => !have.includes(id)));
    const copy = [...new Set([...have, ...plan.rest])];
    if (copy.length && rightsOf(role) === "inspect")
      throw fail("Разведка и приёмка только читают и в проект не пишут: файлом им вложение не передать. Передай изображение, PDF или небольшой текст — или запусти исполнителя с ролью «работа».", 400);
    const placed = copy.map((id) => att.copyToProject(id, cwd, runId));
    const note = placed.length
      ? `Файлы от владельца лежат в папке проекта (папка .jarvis-inbox временная и в git не попадает — нужное перенеси в подходящее место проекта):\n${placed.map((p) => `- ${p}`).join("\n")}`
      : "";
    return { embed: plan.embed, copied: copy, note };
  }

  /**
   * Запуски, свежие сверху; текущий разговор Джарвиса — всегда первым. Панель показывает первый запуск вида
   * jarvis, а прошлый разговор после пересменки ещё обновляется карточками своих исполнителей.
   */
  list(): RunView[] {
    const cur = (v: RunView) => Number(v.id === this.jarvisId);
    // blockedBy — живая причина ожидания чужого исполнителя (holderOf), queuedWhy — любого ожидания старта (waitWords):
    // только в снимке, в журнал не пишутся
    // res — память, процессы и процессор дерева запуска по последнему снимку (core/resources.ts): только в снимке
    const usage = (r: Run): Partial<RunView> => {
      const u = this.res?.usage(r.id);
      return u ? { res: { mb: Math.round(u.bytes / 2 ** 20), procs: u.procs, cpu: u.cpu, top: u.top, braked: this.res!.isBraked(r.id) } } : {};
    };
    const view = (r: Run): RunView => {
      // Утверждённый план ждёт свободной папки: та же причина и та же кнопка «Запустить всё равно», что у ждущего старта
      const plan = r.planHeld ? this.holderOf(r) : null;
      if (plan) return { ...r.view(), ...usage(r), blockedBy: { runId: plan.id, text: this.holdWords(plan, r) } };
      if (r.status !== "queued") return { ...r.view(), ...usage(r) };
      const h = this.holderOf(r);
      const why = this.waitWords(r, h);
      // memWait — ждёт только ресурса машины (память, процессор) или сброса окна по будильнику: панель даёт «Запустить всё
      // равно», как при чужом исполнителе
      const mem = !h && !this.limitBlocked(r.model) && (!!this.memShort(r) || !!this.cpuShort(r) || !!this.alarmHeld(r));
      const guard = !h && !mem && !this.limitBlocked(r.model) && !this.catalog.engineOff(r) && !!r.admissionCheck?.();
      return { ...r.view(), ...usage(r), ...(h ? { blockedBy: { runId: h.id, text: this.holdWords(h, r) } } : {}), ...(why ? { queuedWhy: why } : {}), ...(mem ? { memWait: true } : {}), ...(guard ? { guardWait: this.guardToken(r) } : {}) };
    };
    return groupWork([...this.runs.values()].map(view), this.archivedStats).sort((a, b) => cur(b) - cur(a) || b.updatedAt - a.updatedAt);
  }

  /** Запуск панели, которому принадлежит сессия Claude Code (SDK-сессии видны и в реестре живых). */
  runBySession(sessionId: string): string | null {
    for (const r of this.runs.values()) if (r.sessionId === sessionId) return r.id;
    return this.awaySessions.get(sessionId) ?? null;
  }

  get(id: string): Run {
    const r = this.seek(id);
    if (!r) throw fail("Запуск не найден", 400);
    return r;
  }

  /**
   * Запуск по id, названному моделью, владельцем или файлом: из памяти, а давно законченный исполнитель — с диска. Прямое
   * this.runs.get — только для тех, кого unload не трогает: живых, ждущих, с будильником и для разговоров ведущих.
   */
  private seek(id: unknown): Run | undefined {
    const key = String(id ?? "").replace(/^#?\/r\//, "").trim();
    return this.runs.get(key) ?? this.fromDisk(key) ?? this.talkFromDisk(key) ?? undefined;
  }

  emitRuns() {
    if (this.runsTimer) return;
    this.runsTimer = setTimeout(() => {
      this.runsTimer = null;
      this.d.emit("runs", this.list());
      // Состояние вкладок считается из запусков: список ведущих уходит вместе с ними и целиком
      this.d.emit("leads", this.leadsView());
      for (const r of this.runs.values()) this.scheduleSave(r);
      if (Date.now() - this.unloadedAt < UNLOAD_EVERY_MS) return;
      this.unloadedAt = Date.now();
      this.unload();
    }, 80);
  }

  /**
   * Запись журнала запуска, пачкой изменений. Идущий ход — тоже: штатного выключения у зависшей машины и упавшего ядра
   * нет, и без записи терялись бы сессия, лента и сам признак обрыва. Старт хода и появление сессии пишутся сразу, как у
   * остальных, а дальше ход пишется редко (LIVE_SAVE_MS): события ленты сюда не приходят, поэтому таймер взводит себя сам.
   */
  private scheduleSave(r: Run) {
    if (this.d.persist === false || this.closing) return;
    const stage = `${r.status} ${r.sessionId}`;
    const saved = this.saves.get(r) ?? { stage: "", due: 0 };
    const due = Date.now() + (r.status === "working" && saved.stage === stage ? LIVE_SAVE_MS : SAVE_MS);
    if (saved.timer && saved.due <= due) return;
    clearTimeout(saved.timer);
    saved.due = due;
    saved.timer = setTimeout(() => {
      saved.timer = undefined;
      saved.stage = `${r.status} ${r.sessionId}`;
      r.save();
      if (r.status === "working") this.scheduleSave(r);
    }, due - Date.now());
    saved.timer.unref();
    this.saves.set(r, saved);
  }

  // ---------- браузер агентов ----------

  /**
   * Браузер для запуска: выключатель читается из настроек на каждый вызов, сервер chrome-devtools — из MCP владельца
   * при подъёме процесса (core/browser.ts). Сайты открываются без карточки (решение владельца 12.12).
   */
  private runBrowser(): RunBrowser {
    return { on: () => this.getSettings().browser.on, server: () => this.browserServer() };
  }

  /** Сервер браузера агентов или null: файла настроек нет, сервер выключен владельцем, его нет или пропал файл запуска. */
  private browserServer(): McpConfig | null {
    const cfg = this.d.mcpConfig && !this.arsenal().mcpOff.includes(AGENT_BROWSER) ? this.ownerServers().global[AGENT_BROWSER] : undefined;
    return cfg && !missingLauncher(cfg) ? cfg : null;
  }

  private arsenal(): ArsenalPrefs {
    return this.getSettings().arsenal ?? ARSENAL_DEFAULT;
  }

  /**
   * MCP владельца из обоих файлов. Своего chrome-devtools нет ни в одном — его место занимает обёртка из репозитория, но
   * только при включённом браузере: иначе имя сервера в тексте задачи открывало бы Chrome мимо выключателя.
   */
  private ownerServers(): ReturnType<typeof ownerMcp> {
    const o = ownerMcp(this.d.mcpConfig, this.d.mcpOwn);
    const builtin = this.d.builtinBrowser;
    return builtin && !o.global[AGENT_BROWSER] && this.getSettings().browser?.on ? { ...o, global: { ...o.global, [AGENT_BROWSER]: builtin } } : o;
  }

  /** Владелец переключил браузер: живым процессам, которым он положен, нужен новый запуск с сервером браузера или без него. */
  browserChanged() {
    for (const r of this.runs.values()) r.browserSwitched();
  }

  // ---------- Джарвис ----------

  /**
   * Где лежат карта и заметки проекта: PROJECT.md в его папке и страница agent/projects/<slug>.md (имя — поле slug,
   * одно для ядра и сборщика страниц).
   */
  private projectDocs(p: Project): string {
    const map = p.hasProjectMd && p.path ? `карта — ${path.join(p.path, "PROJECT.md")}` : "карты PROJECT.md у проекта нет";
    const page = p.slug ? `страница с заметками — agent/projects/${p.slug}.md` : "страницы в agent/projects/ у проекта пока нет";
    return `${map}; ${page}`;
  }

  /**
   * Зона помощника словами для модели: его проекты с картами и страницами заметок либо «свободный». Исчезнувший из
   * списка проектов id пропускается. Один источник у заметки помощника (leadNote) и у строки о смене проектов (updateLead).
   */
  private zoneText(projectIds: readonly string[]): string {
    const all = this.d.projects();
    const ps = projectIds.flatMap((id) => all.filter((p) => p.id === id).slice(0, 1));
    if (!ps.length) return `Ты свободный помощник: зону задаёт владелец в разговоре, общая картина нужна тебе так же, как Джарвису. Исполнителя запускаешь в проекте, о котором задача, и называешь его в task явно.`;
    const one = (p: Project) => `${p.name}${p.path ? ` (${p.path})` : ""}: ${this.projectDocs(p)}`;
    const head = ps.length === 1 ? `Твой проект — ${one(ps[0]!)}.` : `Твои проекты: ${ps.map(one).join(". ")}.`;
    return `${head} Начинай с ${ps.length === 1 ? "его карты и заметок" : "их карт и заметок"}, и сводка в начале разговора у тебя — по ${ps.length === 1 ? "нему" : "ним"}. В любом другом проекте работаешь так же, когда этого требует задача: dispatch_worker принимает любой проект, разрешения на это спрашивать не нужно.`;
  }

  /**
   * Приписка помощника к общим правилам: кто он, что Джарвис старший, его зона. Помощник с проектами начинает с их карт
   * и заметок; свободный — с общей картиной, как Джарвис. Что делают инструменты (письмо не будит адресата, каких
   * инструментов у помощника нет), здесь не повторяется: это видно по их описаниям и списку.
   */
  private leadNote(lead: Lead): string {
    if (lead.senior) return "";
    const zone = this.zoneText(lead.profile.projectIds);
    const about = lead.profile.about.trim() ? ` Владелец о твоей зоне: ${lead.profile.about.trim()}` : "";
    return `
Ты — помощник «${lead.name}», а не Джарвис: владелец завёл тебя вкладкой рядом с Джарвисом. Правила ниже и agent/CLAUDE.md написаны от имени Джарвиса и действуют для тебя: где «Джарвис» сказано о тебе, читай своё имя. Работаешь независимо: своих исполнителей запускаешь сам, их отчёты приходят тебе. Джарвис старший: общие настройки, статусы проектов, утренний обход, уборку общей памяти и улучшения самого Jarvis ведёт он — нужное из этого скажи владельцу или напиши Джарвису письмом. Память общая (agent/TASKS.md, заметки проектов, журнал): записи в журнале подписывай своим именем; пункты «Жду» ядро подписывает само («от «${lead.name}»»), и разбор «От тебя» по ним приходит тебе. ${zone}${about}
`;
  }

  /**
   * Системная заметка ведущего в панели. В ней только то, чего нет в описаниях инструментов ядра и в agent/CLAUDE.md:
   * роль и причина делегирования, пределы хода, модели ролей, правила на стыке инструментов. Что делает каждый
   * инструмент, говорит его описание (jarvisServer); что делать с отчётом, листом или разбором — само сообщение ядра.
   * Лишняя структура стоит токенов в каждом разговоре и точности не даёт, поэтому новое правило клади туда, где его
   * источник: в описание инструмента, в его ответ или в сообщение ядра; сюда — только то, что касается нескольких
   * инструментов сразу. Модели — из ролей владельца и полными ссылками: выключенную программу заметка не называет.
   */
  private jarvisSystemNote(isMorning: boolean, lead: Lead = this.leads.senior): string {
    const s = this.getSettings();
    const at = this.roles.brief().map((r) => `${r.role} — ${r.model}`).join(", ");
    const top = this.roles.top();
    const hard = top
      ? `Старшая (${top.label}, model: "${top.ref}") ${top.ownLimit ? "тратит отдельный дорогой недельный лимит" : "дороже остальных"} и нужна на трудное — выбор архитектуры или устройства, баг, переживший два исправления: один запуск на развилку ролью plan или inspect; реализацию после её совета отдавай роли work. `
      : "";
    // Запуск — один инструмент: стартует ли исполнитель или ляжет карточкой, решает ядро (dispatchFromJarvis) и говорит в ответе
    const launch = isMorning
      ? `Сейчас идёт утренний обход по расписанию, владельца может не быть рядом. Разведку и план запускай сам; запуск с правками ядро положит владельцу карточкой, а то, что ждёт его клика (ключи, новый сайт, повышение настроек, старшая модель), в обходе не пройдёт — предложи это в сводке.`
      : `Запуск в проекте — dispatch_worker: стартует исполнитель сразу или запуск ляжет владельцу карточкой, решает ядро по его настройкам (режим автономности, лимиты, число запусков без его реплики) и говорит в ответе инструмента. propose_session — когда запуск предлагаешь по своей инициативе, а владелец о нём не просил.`;
    // Предел шагов назван с первого хода: у ведущего и обхода подсказки у предела нет (она только у исполнителя)
    const budget = isMorning
      ? `На обход — до ${MORNING_TURNS} шагов (шаг — ответ с вызовом инструмента). Оборванный обход не засчитывается, и сводка владельцу не дойдёт: дай её до предела.`
      : `Твой ход — до ${LEAD_TURNS} шагов (шаг — ответ с вызовом инструмента): на пределе он оборвётся, и продолжит его только новая реплика владельца. Работу длиннее отдавай исполнителю: его предел в разы больше, и на нём ядро продолжает его само.`;
    // Консультант есть только у программ со своими субагентами: у остальных о нём незачем и говорить
    const consult = !this.roles.now("consult")
      ? ""
      : s.consultCap > 0
        ? ` Исполнитель с правками сам зовёт консультанта старшей модели (до ${s.consultCap} на задачу) — в брифе об этом не проси.`
        : " Консультант исполнителям сейчас выключен владельцем.";
    const selfUpgrade = lead.senior
      ? `Трения в интерфейсе, памяти и процессах самого Jarvis, которые замечаешь по ходу, предлагай через propose_self_upgrade — запуск пойдёт после клика владельца; разобраться глубже — разведка в проекте Jarvis. Правку Jarvis, которую поручил владелец, запускай как в любом проекте: dispatch_worker(project: "${projectIdFor(paths.code)}", role: "work"), исполнитель сам работает на отдельной ветке.\n`
      : "";
    // В обходе владельца нет: вопросы и листы там не задаются (ядро откажет), абзац о них не нужен
    const asking = isMorning
      ? ""
      : `Одну-две развилки задавай через AskUserQuestion, рекомендуемый вариант первым. Крупную расплывчатую задачу (два разумных прочтения дают разный результат или затронуто то, что видит посетитель) и любую со словами «опроси меня» сначала уточни листом survey: неверно понятая задача стоит целого запуска. На мелком и ясном, на продолжении согласованной работы и при готовом ТЗ лист не нужен. До листа выясни всё, что выясняется без владельца; после ответов собери мини-ТЗ (spec) и запускай по нему без вопроса «запускать?». Сколько листов и вопросов можно, держит ядро.\n`;
    return `
Сейчас ты отвечаешь владельцу в панели Jarvis (http://127.0.0.1:4780), а не в десктопе. Твои инструменты здесь — mcp__jarvis__*: что делает каждый и где его границы, сказано в его описании.${this.leadNote(lead)}
Ты держишь общую картину — проекты, задачи, решения, — и твой контекст нужен для неё. Файл-два и пару поисков в проекте читай сам; глубокий разбор кода, логов или бага отдавай исполнителю (роль inspect или plan): он читает десятки файлов в своём контексте, а тебе возвращает сжатый итог.
${launch}
${budget}

Модели исполнителей ядро берёт по роли из настроек владельца и по лимитам, параметр model обычно не называй.${at ? ` Сейчас: ${at}.` : ""} ${hard}Приёмку крупной работы запускай отдельно, ролью review: она только читает, поэтому назови ей, что поручали и какие файлы изменены.${consult}

В одном проекте в основную ветку вливает один исполнитель: тем, кто работает параллельно, пиши в брифе «работай в своей ветке, в основную не вливай, общие документы проекта (PROJECT.md, журнал, CHANGELOG) не правь, а опиши правку в отчёте»; вливание и общие документы отдай одному, когда остальные закончили.
Исполнитель с правками работает сам, а публикацию, деплой, удаление вне своих папок, сброс истории, работу с удалённым сервером и обращение к ядру Jarvis ядро отправляет владельцу карточкой. Так идёт уровень допуска «Обычный»; владелец может поставить вкладке «Авто» (карточки только на опасное и необратимое) или «Турбо» (карточек исполнителям нет, кроме выдачи ключей и повышения полномочий). Уровень ставит только владелец в строке ввода; ты его не меняешь и не просишь поднять. Владельцу говори «исполнитель ждёт твоего клика», только когда в сообщении ядра есть строка «сейчас ждёт клика владельца»; что делать с оборванным ходом, говорит сам отчёт.
Всё, что остаётся за владельцем (решение, проверка, шаг вне панели), — пункт «Жду» через tasks: панель показывает ему только этот раздел («От тебя»), свои файлы-списки он не увидит.
${isMorning ? "" : "Файл, который просит владелец («покажи», «скинь», «где то видео»), прикладывай инструментом show_files: он открывает любой файл этого компьютера, кроме ключей и служебных папок. Файлы, которые приложил исполнитель, владелец уже видит под его отчётом.\n"}${selfUpgrade}${asking}Bash у тебя нет. Читаешь любые файлы, кроме секретов; в agent/ — так здесь названа твоя папка памяти ${paths.memory} — пишешь свободно; правка не-кодового файла вне agent/ (PROJECT.md, черновик) и страница с сайта, который владелец ещё не открывал, ложатся ему карточкой.
Нить разговора — ${threadPath(lead.id)}; как её вести — в agent/CLAUDE.md.
Ссылки на страницы панели пиши как #/p/<id проекта>, #/s/<id сессии>, #/r/<id запуска>.`;
  }

  /** Что в запросе self_config расширяет полномочия Джарвиса против текущих настроек — строками для карточки. */
  private raises(a: Record<string, unknown>): string[] {
    const s = this.getSettings();
    const label: Record<AutonomyMode, string> = { delegate: "делегирует сам", inspect: "только разведка", propose: "спрашивать всё" };
    const out: string[] = [];
    // AUTONOMY_MODES идёт от самого свободного режима к самому строгому
    if (validAutonomy(a.autonomy) && AUTONOMY_MODES.indexOf(a.autonomy) < AUTONOMY_MODES.indexOf(s.autonomy)) out.push(`Режим автономности: «${label[s.autonomy]}» → «${label[a.autonomy]}»`);
    if (typeof a.autoChainLimit === "number" && a.autoChainLimit > s.autoChainLimit) out.push(`Запусков подряд без твоего ответа: ${s.autoChainLimit} → ${a.autoChainLimit}`);
    if (typeof a.limitGuardPct === "number" && a.limitGuardPct > s.limitGuardPct) out.push(`Порог защиты недельного лимита: ${s.limitGuardPct}% → ${a.limitGuardPct}%`);
    // обход — вызовы модели по расписанию без владельца: вернуть выключенный может только он
    if (a.morningEnabled === true && !s.morning.enabled) out.push("Утренний обход по расписанию: выкл → вкл");
    return out;
  }

  /**
   * Политика инструментов Джарвиса поверх базовой (jarvisPolicy). Клика владельца ждёт то, чем Джарвис расширяет
   * свои полномочия или открывает новый канал наружу: повышение автономности, страница с нового сайта,
   * продолжение исполнителя в режиме, где запуски идут по карточке. В утреннем обходе владельца рядом нет,
   * и карточку никто не увидит — там это отказ.
   */
  private jarvisGate(name: string, input: Record<string, unknown>, isMorning: boolean, lead: Lead = this.leads.senior, memoryTool = false): PolicyResult {
    const verdict = this.leadVerdict(name, input, isMorning, lead, memoryTool);
    // Карточку обхода не увидит никто: его запуск в панели не показан, и ждать клика он стал бы до перезапуска ядра
    if (isMorning && (!verdict || "card" in verdict))
      return { behavior: "deny", message: "Это действие решает владелец карточкой, а в утреннем обходе его рядом нет. Напиши в сводке, что предлагаешь." };
    return verdict;
  }

  private leadVerdict(name: string, input: Record<string, unknown>, isMorning: boolean, lead: Lead, memoryTool: boolean): PolicyResult {
    const deny = (message: string): PolicyResult => ({ behavior: "deny", message });
    // Общие настройки системы, статусы проектов и правки самого Jarvis предлагает только старший: у помощника этих
    // инструментов нет, отказ — на случай, если вызов дойдёт мимо его сервера
    if (!lead.senior && name.startsWith("mcp__jarvis__") && SENIOR_TOOLS.has(name.slice("mcp__jarvis__".length)))
      return deny(SENIOR_ONLY);
    if (name === "mcp__jarvis__self_config") {
      const auto = this.raises(input);
      const models = this.roles.raises(input);
      const up = [...auto, ...models.up, ...models.moved];
      if (up.length && isMorning) return deny("Повышать автономность и уровень модели любой роли в утреннем обходе нельзя, менять программу роли — тоже: это решает владелец. Напиши в сводке, что предлагаешь.");
      // Заголовок — по самому весомому из запрошенного, строки перечисляют всё
      if (up.length) return { card: { title: auto.length ? "Поднять автономность Джарвиса" : models.up.length ? "Поднять уровень модели роли" : "Сменить программу роли", detail: up.join("\n"), rule: CARD_RULE.raise } };
    }
    if (name === "WebFetch") {
      const host = hostOf(input.url);
      if (!host) return deny("Не разобрал адрес страницы: нужен полный адрес http(s).");
      if (!this.getSettings().webDomains.includes(host)) {
        if (isMorning) return deny(`Сайт ${host} владелец ещё не разрешал, а в утреннем обходе новые сайты не открываются. Напиши в сводке, какую страницу стоит открыть.`);
        return { card: { title: `Открыть сайт ${host}`, detail: `${String(input.url)}\nПосле «Разрешить» Джарвис открывает страницы ${host} без вопроса.`, rule: CARD_RULE.webSite, onAllow: () => this.d.allowDomain?.(host) } };
      }
    }
    if (name === "mcp__jarvis__grant_key" || name === "mcp__jarvis__revoke_key") {
      if (isMorning) return deny("Выдавать и отзывать ключи в утреннем обходе нельзя: это решает владелец кликом. Напиши в сводке, что предлагаешь.");
      try {
        if (name === "mcp__jarvis__grant_key") {
          const plan = this.keys.keyPlan(input);
          if (plan.problem) {
            // Отказ без карточки: владелец должен увидеть причину сам, а не только в пересказе Джарвиса
            this.d.onNotice?.({ tone: "coral", title: `Ключ ${plan.keyName} не выдан проекту ${plan.project}`, detail: plan.problem, href: "#/keys" });
            return deny(`Не выдам: ${plan.problem}`);
          }
          const ticket = grantTicket(plan);
          return { card: { title: `Выдать ключ ${plan.keyName} проекту ${plan.project}`, detail: grantDetail(plan), rule: CARD_RULE.keyGrant, onAllow: () => this.keys.keyTickets.set(ticket, { replaceForeign: plan.existing !== "none" }) } };
        }
        const { key, project, grants } = this.keys.keyRevokeTarget(input);
        if (!grants.length) return deny(`Ключ ${key.name} проекту ${project.name} не выдан — отзывать нечего.`);
        const ticket = `revoke|${key.id}|${project.id}`;
        return {
          card: {
            title: `Отозвать ключ ${key.name} у проекта ${project.name}`,
            detail: `${grants.map((g) => `Уберу переменную ${g.varName} из ${g.file}`).join("\n")}\nСтроку, изменённую вручную, Jarvis не тронет.`,
            rule: CARD_RULE.keyRevoke,
            onAllow: () => this.keys.keyTickets.set(ticket, { replaceForeign: false }),
          },
        };
      } catch (e) {
        return deny((e as Error).message);
      }
    }
    // Будильник — ход ведущего без владельца, как запуск исполнителя: в режиме «спрашивать всё» его ставит клик владельца.
    // Список и снятие карточки не требуют; в утреннем обходе инструмент отказывает сам
    if (name === "mcp__jarvis__alarm" && input.action === "set" && !isMorning && this.getSettings().autonomy === "propose") {
      const cond = input.at ?? (input.inMin !== undefined ? `через ${String(input.inMin)} мин` : input.reset ? `сброс окна ${String(input.window ?? "")} модели ${String(input.model ?? "")}` : `окно ${String(input.window ?? "")} модели ${String(input.model ?? "")} ≥ ${String(input.pct ?? "")} %`);
      return { card: { title: "Поставить будильник", detail: `${cond}${input.do === "pause" ? " → мягко остановить исполнителей, ход после сброса" : ""}${input.note ? `\n${String(input.note)}` : ""}\nВ режиме «спрашивать всё» будильник, который будит ведущего без тебя, ставишь ты.`, rule: CARD_RULE.alarm } };
    }
    if (name === "mcp__jarvis__message_worker") {
      // Тем же поиском, что у самого инструмента: выгруженный из памяти исполнитель без карточки не продолжается
      const w = this.seek(input.runId);
      // Чужой исполнитель — отказ до карточки: клик владельца по «Продолжить» всё равно кончился бы отказом
      const other = w?.kind === "worker" ? this.foreignWorker(lead, w) : null;
      if (other) return deny(other);
      if (w?.kind === "worker") {
        if (isMorning && this.engines.isTop(w.model)) return deny(this.morningTopWords(w.model));
        if (isMorning && this.morningEngineProblem(w.model)) return deny(this.morningEngineProblem(w.model)!);
        const mode = this.getSettings().autonomy;
        const speed = input.speed === "fast" ? input.speed : undefined;
        if (speed) {
          const why = this.catalog.turnRefusal(w.model, { speed }, placeOfRun(w));
          if (why || w.isActive) return deny(why ?? "Скорость выбирается перед началом нового хода");
        }
        const guard = this.steering(w) ? "" : [this.modeCard(w.role, w.mode, w.model, { effort: w.effort, speed, on: w.on }), this.workerGuard(w.model, true)].filter(Boolean).join(" ");
        if (guard || (!isMorning && (mode === "propose" || (mode === "inspect" && canEdit(w))))) {
          const text = String(input.text ?? "");
          const stamp = this.approvalStamp(w);
          return { card: {
            title: `Продолжить исполнителя «${w.title}»`,
            detail: guard ? `${guard} Модель ${w.model}. Продолжение на этой модели решаешь ты.\n${text}` : text,
            rule: CARD_RULE.continueWorker,
            onAllow: () => this.continuations.set(w, { text, speed, stamp, until: Date.now() + 60_000 }),
          } };
        }
      }
    }
    return jarvisPolicy(name, input, { memoryTool });
  }

  /** Текущий разговор Джарвиса (старшего ведущего); упавший поднимается с той же сессией. */
  jarvis(): Run {
    return this.leads.senior.conversation();
  }

  /** Отправка реплики от владельца в главный разговор Джарвиса (shown — что видно в ленте вместо полного текста). */
  sendJarvis(textInput: string, attachments?: string[], shown?: string): Run {
    return this.sendLead(SENIOR, textInput, attachments, shown);
  }

  /** Реплика владельца ведущему: Джарвису или помощнику (id). Неизвестный или закрытый помощник — 404. */
  sendLead(id: string, textInput: string, attachments?: string[], shown?: string, turn?: TurnSettings): Run {
    if (shown === undefined) checkSlash(textInput);
    const lead = this.leads.open(id);
    if (lead.current()?.action.compacting) throw fail("Разговор сжимается. Дождись итога.", 409);
    const files = this.checked(attachments);
    this.refuseLost();
    this.refuseFiles(this.nextModel(lead), files);
    if (turn) this.refuseTurn(lead.conversation(), this.nextModel(lead), turn);
    // Обычная реплика после ответов на лист кончает задачу опроса для счёта листов: следующий лист — новая задача.
    // Отметка лежит на листе, поэтому переживает перезапуск ядра.
    const run = lead.conversation();
    const last = surveyChain(run.items)?.last;
    if (last?.state === "answered" && !last.ownerSpoke) run.addItem({ ...last, ownerSpoke: true });
    return lead.toOwner(textInput, files, shown, false, turn);
  }

  /** Файл задач: только из папки памяти, которую задал main.ts. Без неё (так идут проверки) задачи не трогаются. */
  tasksFile(): string | null {
    return this.d.agentDir ? path.join(this.d.agentDir, "TASKS.md") : null;
  }

  // Разбор «От тебя» и черновики: маршруты панели и проверки зовут их у Control
  reviewTasks(body: unknown) {
    return this.review.reviewTasks(body);
  }
  saveReview(body: unknown) {
    return this.review.saveReview(body);
  }
  dropSaved(body: unknown) {
    return this.review.dropSaved(body);
  }
  undoReview(id: string) {
    return this.review.undoReview(id);
  }
  ownerSend(id: string, text: string, files?: string[], turn?: TurnSettings) {
    return this.review.ownerSend(id, text, files, turn);
  }
  decideDraft(id: string, action: DraftAction) {
    return this.draftDesk.decideDraft(id, action);
  }

  /** Ведущий разговора или отказ: разговор закрытого помощника для ответов закрыт. */
  private ownerOf(run: Run): Lead {
    const lead = this.leadOf(run);
    if (!lead || lead.closed) throw fail("Помощник не найден или закрыт", 404);
    return lead;
  }

  /**
   * Запуск закрытого или неизвестного помощника: отчитываться ему некому, а его очередь pumpQueue не качает — поставленный
   * туда запуск не стартовал бы никогда. Молча к Джарвису такой запуск не переходит: отчёт разбудил бы Джарвиса на его
   * модели без ведома владельца. Отказ называет явное действие владельца — «Передать Джарвису» (handoverRun).
   */
  private refuseOrphan(run: Run) {
    const lead = this.leadOf(run);
    if (lead && !lead.closed) return;
    const who = lead ? `Помощник «${lead.name}» закрыт` : "Помощник этого запуска закрыт";
    if (run.kind === "worker")
      throw Object.assign(fail(`${who}: исполнителю «${run.title}» отчитываться некому, и действие не выполнено. Нажми «Передать Джарвису» на странице запуска — дальше исполнитель работает и отчитывается как исполнитель Джарвиса.`, 409), { handover: true });
    throw fail(`${who}: его карточки больше не запускаются. Если задача нужна, поручи её Джарвису или запусти сам.`, 409);
  }

  /**
   * Почему исполнителю нельзя написать: помощник закрыт, программа выключена (поднять процесс нечем), требования не
   * восстановлены, задачу уже ведёт новый запуск. Зовётся до любых следов сообщения — отметки листа, копий вложений, счёта
   * цепочки: отказ ничего не меняет.
   */
  private refuseMessage(w: Run) {
    if (w.job?.data.phase === "paused") throw fail("Сначала продолжи долгую работу.", 409);
    if (w.job?.data.phase === "finished") throw fail("Долгая работа завершена. Начни новую сессию.", 409);
    if (this.d.changes?.reserved(w.cwd)) throw fail("В папке идёт возврат файлов. Дождись итога.", 409);
    if (w.action.compacting) throw fail("Разговор сжимается. Дождись итога.", 409);
    this.refuseOrphan(w);
    const off = this.catalog.engineOff(w);
    if (off) throw fail(off, 400);
    if (w.taskState?.incomplete) throw fail(MISSING_NOTE, 409);
    const newer = this.newerTaskRun(w);
    if (newer) throw fail(`Продолжай актуальную версию задачи в #/r/${newer.id}.`, 409);
  }

  /**
   * «Передать Джарвису»: исполнитель закрытого помощника переходит к Джарвису — его отчёты дальше идут Джарвису, запуск
   * стоит в его очереди, карточка делегирования появляется в его разговоре. Только действие владельца из панели (у ведущих
   * инструмента нет); модель не зовётся: Джарвис узнает строкой со следующим сообщением, а новый ход исполнителю начнёт
   * следующее действие владельца.
   */
  handoverRun(runId: string): Run {
    const run = this.get(runId);
    if (run.kind !== "worker") throw fail("Передать Джарвису можно только исполнителя", 400);
    const was = this.leadOf(run);
    if (was && !was.closed) throw fail(was.senior ? "Исполнитель уже у Джарвиса" : `Исполнителя ведёт помощник «${was.name}»: он открыт`, 409);
    const jarvis = this.leads.senior;
    const conv = jarvis.conversation();
    run.reassign(SENIOR, conv.id);
    jarvis.ownerActed();
    const state = run.status === "queued" ? "queued" : run.isActive ? "running" : run.status === "error" ? "error" : "stopped";
    conv.addItem({ k: "delegation", id: `del-${run.id}`, t: Date.now(), runId: run.id, projectId: run.projectId ?? "", project: this.projectName(run), title: run.title, role: run.role ?? "work", model: run.model, ...(run.effort ? { effort: run.effort } : {}), ...(run.on.length ? { on: [...run.on] } : {}), state });
    const from = was ? `закрытого помощника «${was.name}»` : "закрытого помощника";
    conv.carry.push(`Владелец передал тебе исполнителя #/r/${run.id} (${this.projectName(run)}, «${run.title}») ${from}: теперь он твой, его отчёты приходят тебе. Сам по себе он не работает — продолжит его следующее сообщение.`);
    run.note(`Передан Джарвису: дальше этот исполнитель отчитывается Джарвису`, "plain");
    // Ведущий сменился: пересчитать ожидания. Передают только остановленного исполнителя закрытого помощника, поэтому
    // ожидания других это обычно не снимает; его следующие правки ждут чужих, как у любого исполнителя Джарвиса.
    this.pumpQueue();
    this.emitRuns();
    return run;
  }

  /** Лист опроса по id во всех запусках. */
  private findSurvey(itemId: string): { run: Run; item: SurveyItem } {
    for (const run of this.runs.values()) {
      const item = run.items.find((x) => x.id === itemId);
      if (item?.k === "survey") return { run, item };
    }
    throw fail("Лист опроса не найден", 404);
  }

  /**
   * Ответ владельца на лист: элемент запоминает ответы, Джарвису уходит полный текст обычным сообщением владельца
   * (автоцепочка обнуляется, ждущие отчёты едут вместе с ним), в ленте — короткая строка.
   */
  answerSurvey(itemId: string, body: Record<string, unknown>): Run {
    const { run, item } = this.findSurvey(itemId);
    if (item.state !== "open") throw fail("Лист уже закрыт: ответы не отправлены", 409);
    // До отметки «отвечен»: отказ оставляет лист открытым, и после «Передать Джарвису» ответ уходит заново
    const lead = run.kind === "worker" ? null : this.ownerOf(run);
    if (lead) this.refuseLost();
    else this.refuseMessage(run);
    const reply = checkReply(item.questions, body);
    run.addItem({ ...item, state: "answered", answers: reply.answers, ...(reply.extra ? { extra: reply.extra } : {}), ...(reply.finish ? { finish: true } : {}) });
    try {
      if (lead) return lead.answered(item.id, !!reply.finish, surveyAnswerText(item, reply), surveyShown(item, reply));
      // Лист исполнителя: ответ — сообщение владельца в его запуск, тем же путём, что реплика со страницы запуска (слоты,
      // очередь, resume после перезапуска). Автоцепочка обнуляется; «Остальное реши сам» записано на самом листе.
      this.leadOf(run)?.ownerActed();
      this.sendWorker(run, surveyAnswerText(item, reply, "self"), [], [], surveyShown(item, reply), "owner");
      return run;
    } catch (e) {
      // Ответы не ушли (не записался журнал): лист снова открыт, владелец отправит их ещё раз
      run.addItem(item);
      throw e;
    } finally {
      this.emitRuns();
    }
  }

  /** «Закрыть опрос»: хода не начинает, Джарвис узнаёт об этом строкой со следующим сообщением. */
  closeSurvey(itemId: string): void {
    const { run, item } = this.findSurvey(itemId);
    if (item.state !== "open") throw fail("Лист уже закрыт", 409);
    this.closeSheet(run, item, "закрыл владелец");
    this.leadOf(run)?.ownerActed();
    if (run.kind === "jarvis") return void run.carry.push(`Владелец закрыл твой опрос «${item.title}» без ответов: эту задачу не запускай, пока он сам не скажет, что делать.`);
    // Исполнитель хода не получает, как и Джарвис: он стоит, пока ему не напишут. Отчёта от него не будет, поэтому
    // карточка делегирования выходит из «ждёт», а Джарвис узнаёт строкой со своим следующим сообщением.
    run.carry.push(`Владелец закрыл твой опрос «${item.title}» без ответов.`);
    if (!run.parentRunId) return;
    this.updateDelegation(run, "stopped", `Опрос «${item.title}» закрыт без ответов: исполнитель стоит`);
    (this.leadOf(run)?.current() ?? this.runs.get(run.parentRunId))?.carry.push(`Владелец закрыл опрос исполнителя #/r/${run.id} (${this.projectName(run)}, «${run.title}») без ответов: исполнитель стоит. Не продолжай его, пока владелец сам не скажет, что делать.`);
  }

  private closeSheet(run: Run, item: SurveyItem, why: string) {
    run.closeSheet(item, why);
    this.leadOf(run)?.sheetGone(item.id);
    this.emitRuns();
  }

  /**
   * Лист в ленту Джарвиса или исполнителя. Вызов сразу возвращается: ход не держится, ответы придут сообщением владельца.
   * Правила листа общие: один открытый лист на запуск, два листа на задачу, «Остальное реши сам» — до следующей обычной
   * реплики владельца. Исполнителю лист даёт сервер owner (workerInit): утреннему обходу и разведке его нет; утреннему
   * обходу Джарвиса отказывает каталог (survey в core/tools/lead.ts).
   */
  openSurvey(run: Run, raw: Record<string, unknown>): string {
    const worker = run.kind === "worker";
    const open = run.openSurvey();
    if (open) return `У владельца уже открыт твой опрос «${open.title}»: второй лист не кладу. Дождись ответов; если лист устарел, попроси владельца закрыть его.`;
    // Лист сразу после ответов на прошлый, без реплики владельца и без мини-ТЗ между ними, — уточнение той же задачи.
    // Потолок держит ядро: третий лист по задаче — отказ.
    const prev = surveyChain(run.items);
    const follows = prev && prev.last.state === "answered" && !prev.last.ownerSpoke && !prev.specced ? prev : null;
    // У исполнителя «Остальное реши сам» — отметка на последнем листе: снимает её обычная реплика владельца (ownerSpoke)
    const lead = this.leadOf(run);
    const done = worker ? !!follows?.last.finish : !!lead?.surveyDone;
    if (done) return `Владелец нажал «Остальное реши сам»: новых вопросов по этой задаче не задавай, решай сам${worker ? " и назови решения в отчёте" : " и помечай «додумал Джарвис»"}.`;
    const wave = follows ? (follows.last.wave ?? 1) + 1 : 1;
    if (follows && wave > SURVEY_WAVES)
      return worker
        ? `Третий лист по задаче «${follows.sheets[0]!.title}» не кладу: на одну задачу ядро даёт ${SURVEY_WAVES} листа. Неясное реши сам и назови решения в отчёте. Новый лист откроется после обычной реплики владельца.`
        : `Третий лист по задаче «${follows.sheets[0]!.title}» не кладу: на одну задачу ядро даёт ${SURVEY_WAVES} листа. Неясное реши сам и внеси в мини-ТЗ с пометкой «додумал Джарвис», затем mcp__jarvis__spec и запуск. Новый лист откроется после обычной реплики владельца или после мини-ТЗ.`;
    const sheet = normalizeSurvey(raw, maskVault);
    if (typeof sheet === "string") return `Лист не показан: ${sheet}`;
    const id = randomUUID();
    // Проект листа исполнителя — его запуск, а не слова модели
    const item: SurveyItem = { k: "survey", id, t: Date.now(), ...sheet, ...(worker ? { project: this.projectName(run) } : {}), state: "open", wave, chain: follows ? follows.chain : id };
    run.addItem(item);
    if (!worker && lead) lead.sheetOpened(item.id);
    this.emitRuns();
    const which = follows ? ` (уточнение задачи «${follows.sheets[0]!.title}», лист ${wave} из ${SURVEY_WAVES}: он последний)` : "";
    if (worker)
      return `Лист «${sheet.title}»${which} из ${sheet.questions.length} вопр. показан владельцу. Закончи ход сейчас одной фразой «жду ответов владельца» и тем, что спросил: работу, которая зависит от ответов, до них не делай. Ответы придут следующим сообщением владельца.`;
    return `Лист «${sheet.title}»${which} из ${sheet.questions.length} вопр. показан владельцу. Ответы придут следующим сообщением владельца. Закончи ход одной-двумя фразами (что спросил и зачем); задачу этого опроса до ответов не запускай.`;
  }

  /**
   * Сообщение исполнителя о проблеме среды (report_problem на сервере owner): нет файла, не работает ключ, инструмент
   * молча падает. Ядро оставляет заметку в ленте запуска и строку ведущему с его ближайшим ходом (письмом в carry: ведущего
   * она не будит); блокирующая проблема — ещё и пункт «Жду» с пометкой «от исполнителя», один на запуск. Текст — данные
   * исполнителя: ведущему он идёт в рамке (reportFrame), значения хранилища закрыты, в «Жду» — одной короткой строкой.
   * Вызовов модели здесь нет, в проекте ничего не меняется.
   */
  reportProblem(run: Run, a: { what: string; tried?: string; blocks?: boolean }): { ok: boolean; text: string } {
    // Счёт — по заметкам ленты запуска, пункт — по файлу задач: то и другое переживает перезапуск ядра
    const seen = run.items.filter((it) => it.k === "note" && it.text.startsWith(PROBLEM_NOTE)).length;
    if (seen >= PROBLEMS_MAX) return { ok: false, text: `Сообщений о проблемах в этом запуске уже ${PROBLEMS_MAX}: больше ядро не принимает. Остальное назови в отчёте.` };
    const line = (s: string, max: number) => maskVault(s).replace(/\s+/g, " ").trim().slice(0, max);
    const what = line(a.what, PROBLEM.what);
    if (what.length < 10) return { ok: false, text: "Опиши проблему: какой файл, ключ, инструмент или команда и что именно произошло." };
    const tried = a.tried ? line(a.tried, PROBLEM.tried) : "";
    const blocks = a.blocks === true;
    run.note(`${PROBLEM_NOTE}${blocks ? ", которая блокирует задачу" : ""}: ${what}${tried ? ` Пробовал: ${tried}` : ""}`, blocks ? "coral" : "amber");
    const pname = this.projectName(run);
    const lead = this.leadOf(run);
    // Пункт «Жду» — только блокирующей проблеме и один на запуск: список «От тебя» владелец держит коротким
    let waiting = "";
    const file = blocks ? this.tasksFile() : null;
    const mark = `От исполнителя #/r/${run.id} `;
    if (file) {
      try {
        if (tasks.list(file).some((t) => t.text.includes(mark))) waiting = " Пункт «Жду» по этому запуску владельцу уже добавлен.";
        else {
          const slug = this.d.projects().find((x) => x.id === run.projectId)?.slug ?? null;
          // Слова исполнителя — без знаков формата строки задачи: тире резало бы название, [[имя]] и «срок дата» меняли бы
          // проект и срок. Пункт помощника подписан его именем, как у его собственных: разбор «От тебя» уйдёт ему
          tasks.add("Жду", `${mark}(${tasks.plainTitle(pname)}): ${tasks.plainTitle(what).slice(0, PROBLEM.task)}`, slug, file, tasks.today(), lead && !lead.senior ? lead.name : null);
          this.d.emit("tasks", tasks.list(file));
          waiting = " Владельцу добавлен пункт «Жду» с пометкой «от исполнителя».";
        }
      } catch (e) {
        console.error("[report_problem] пункт «Жду» не добавлен:", (e as Error).name);
      }
    }
    // Ведущему — с его ближайшим ходом, в текущий разговор (после пересменки parentRunId указывает на прошлый); у запуска
    // утреннего обхода родителя нет — строка ждёт в разговоре Джарвиса
    const to = lead && !lead.closed ? (lead.current() ?? (run.parentRunId ? this.runs.get(run.parentRunId) : undefined) ?? lead.conversation()) : undefined;
    to?.carry.push(
      `Исполнитель #/r/${run.id} (${pname}, «${run.title}») сообщил о проблеме среды${blocks ? ", которая блокирует его задачу" : "; работу он продолжает"}:\n` +
        `${reportFrame(tried ? `${what}\nПробовал: ${tried}` : what, "сообщения исполнителя", "его описание проблемы среды")}` +
        (waiting ? "\nПункт «Жду» с пометкой «от исполнителя» ядро уже добавило: второй не добавляй, а когда проблема решена — сними его." : blocks ? "\nПункта «Жду» по ней ядро не добавило: реши, нужен ли он владельцу." : ""),
    );
    this.emitRuns();
    return {
      ok: true,
      text: blocks
        ? `Принято: ведущий увидит сообщение со своим ближайшим ходом.${waiting} Доделай то, что от проблемы не зависит, и закончи ход отчётом: что сделано и чего не хватает.`
        : "Принято: ведущий увидит сообщение со своим ближайшим ходом. Продолжай задачу.",
    };
  }

  /**
   * Встроенный сервер ядра у исполнителя из каталога (core/tools/worker.ts): лист опроса владельцу и сообщение о проблеме
   * среды. Ни то ни другое в проекте ничего не меняет: так режим plan не принимает вызов за правку. Программе другого
   * движка — те же инструменты объявлениями (core/engines/coretools.ts).
   */
  private ownerServer(getRun: () => Run, give: { survey: boolean; problem: boolean; wake?: boolean; job?: boolean }) {
    return sdkServer<ToolCtx>("owner", this, workerTools(give), () => {
      const run = getRun();
      return { run, lead: this.leadOf(run) ?? null, morning: false, host: this };
    }, { readOnly: true });
  }

  /**
   * Мини-ТЗ в ленту Джарвиса: из ответов последней задачи опроса. Решения проверяет код (цитаты «твои слова» — дословно
   * из слов владельца), ответы владельца дословно дописывает код. Вызов сразу возвращается; запуск — dispatch_worker со spec.
   * В утреннем обходе мини-ТЗ нет: отказывает каталог (spec в core/tools/lead.ts).
   */
  makeSpec(run: Run, raw: Record<string, unknown>): string {
    const ch = surveyChain(run.items);
    if (ch?.last.state === "open" || this.leadOf(run)?.surveyWaits) return "Лист опроса ещё ждёт ответов владельца: мини-ТЗ собирается после них.";
    // Ответы опроса прикладываются к ТЗ, только если цепочка этой задачи: по ней ТЗ ещё не собирали и лист не приехал
    // пересменкой из прошлого разговора. Иначе ТЗ собирается без ответов: аудит 12.12 — 26 запусков получили «ответы
    // владельца дословно» из чужого опроса, уже собранного в другое ТЗ. Опрос привязывается к ТЗ полем survey (название
    // или id листа); без него — только последняя цепочка, и то если других свободных отвеченных опросов в ленте нет.
    const free = freeChains(run.items);
    const named = typeof raw.survey === "string" && raw.survey.trim() ? raw.survey.trim().toLowerCase() : null;
    let mine: { chain: string; sheets: SurveyItem[] } | null = null;
    if (named) {
      mine = free.find((x) => x.sheets.some((s) => s.id.toLowerCase() === named || s.title.trim().toLowerCase() === named)) ?? null;
      if (!mine) return `Мини-ТЗ не собрано: отвеченного опроса «${raw.survey}» без своего ТЗ в этом разговоре нет${free.length ? ` (свободные: ${free.map((x) => `«${x.sheets[0]!.title}»`).join(", ")})` : ""}. Назови опрос этой задачи или убери поле survey — тогда ТЗ пойдёт без ответов.`;
    } else if (ch && free.some((x) => x.chain === ch.chain)) {
      if (free.length > 1) return `Мини-ТЗ не собрано: в разговоре несколько отвеченных опросов без ТЗ (${free.map((x) => `«${x.sheets[0]!.title}»`).join(", ")}). Назови в поле survey опрос этой задачи — ответы другого опроса к ней не приложатся.`;
      mine = { chain: ch.chain, sheets: ch.sheets };
    }
    const sheets = mine ? mine.sheets.filter((x) => x.state === "answered") : [];
    // Слова владельца — его реплики в этом разговоре (и прошлого, перенесённые пересменкой целиком) и его ответы на любых
    // листах ленты: по ним сверяются цитаты
    const answered = run.items.filter((x): x is SurveyItem => x.k === "survey" && x.state === "answered");
    const ownerWords = [
      ...run.items.flatMap((x) => (x.k === "user" && !x.longService ? [x.text] : x.k === "handoff" ? (x.said ?? []) : [])),
      ...answered.flatMap((s) => [...(s.answers ?? []).flatMap((a) => (a.own ? [a.own] : [])), ...(s.extra ? [s.extra] : [])]),
    ];
    const draft = normalizeSpec(raw, ownerWords, maskVault);
    if (typeof draft === "string") return `Мини-ТЗ не собрано: ${draft}`;
    const item: SpecItem = {
      k: "spec",
      id: randomUUID(),
      t: Date.now(),
      ...draft,
      chain: mine?.chain ?? "",
      sheets: sheets.map((s) => ({ id: s.id, title: s.title, answered: (s.answers ?? []).length, count: s.questions.length })),
      answers: sheets.length ? specAnswers(sheets) : "",
    };
    run.addItem(item);
    this.emitRuns();
    const bare = sheets.length ? "" : ch ? " Ответов опроса к нему ядро не приложило: последний опрос в ленте — из другой задачи (по нему уже собрано ТЗ или он приехал из прошлого разговора)." : " Опроса в этом разговоре не было: ТЗ идёт без ответов.";
    return `Мини-ТЗ «${draft.title}» в ленте (id ${item.id}).${bare} Сразу запусти по нему исполнителя: dispatch_worker(spec: "${item.id}", …) — ядро само поставит ТЗ и ответы владельца дословно перед задачей. В task — только то, чего в ТЗ нет (с чего начать, как отчитаться); ответы владельца не пересказывай. Несколько исполнителей по одному ТЗ — тот же id у каждого.`;
  }

  /** Мини-ТЗ по id в ленте этого разговора. */
  findSpec(run: Run, id: string): SpecItem | null {
    const it = run.items.findLast((x) => x.k === "spec" && x.id === id.trim());
    return it?.k === "spec" ? it : null;
  }

  /**
   * Запуск работы или плана после ответов на опрос без мини-ТЗ: один отказ на задачу опроса. Без ТЗ ответы владельца дошли бы
   * до исполнителя только пересказом Джарвиса. Повторный вызов проходит: запуск может быть не про задачу опроса.
   */
  specMissing(run: Run, role: WorkerRole, spec: string | undefined): string | null {
    if (spec || rightsOf(role) === "inspect") return null;
    const ch = surveyChain(run.items);
    const lead = this.leadOf(run);
    if (!ch || !lead || ch.last.state !== "answered" || ch.last.ownerSpoke || ch.specced || !lead.specOnce(ch.chain)) return null;
    return `Владелец ответил на твой опрос «${ch.sheets[0]!.title}», а мини-ТЗ ещё нет. Сначала собери его (mcp__jarvis__spec) и передай id параметром spec: ядро поставит ТЗ и ответы владельца дословно перед задачей. Если этот запуск не про задачу опроса, повтори вызов — второй раз ядро его пропустит.`;
  }

  /** Отметить на мини-ТЗ в ленте Джарвиса, что по нему запущен исполнитель. */
  private specLaunched(specId: string, runId: string) {
    for (const r of this.runs.values()) {
      if (r.kind !== "jarvis") continue;
      const it = this.findSpec(r, specId);
      if (it) r.addItem({ ...it, runs: [...(it.runs ?? []), runId] });
    }
  }

  /** Новый разговор Джарвиса: resume — продолжить сессию Claude Code, id — тот же id запуска при восстановлении. */
  newJarvis(resume?: string, id?: string): Run {
    return this.leads.senior.newRun(resume, id);
  }

  /**
   * Собрать разговор ведущего — Джарвиса или помощника — и зарегистрировать его. Вид запуска у обоих "jarvis": та же
   * политика (jarvisPolicy), те же таймауты; сервер инструментов зовётся jarvis, чтобы политика узнавала их имена.
   * Помощнику — свои модель и уровень, подсказка с припиской и сервер без self_config и manage_projects.
   */
  private openLead(lead: Lead, resume?: string, id?: string, journal?: string): Run {
    const model = journal ?? this.routedLeadModel(lead);
    const parts = this.leadParts(lead, model, false, () => run);
    const run: Run = new Run(
      {
        kind: "jarvis",
        lead: lead.id,
        title: lead.name,
        cwd: paths.memory,
        projectId: projectIdFor(paths.code),
        model,
        effort: this.leadEffort(lead, model),
        mode: "default",
        maxTurns: LEAD_TURNS,
        // Подсказка следующей реплики — настройка владельца, общая для Джарвиса и помощников (по умолчанию выключена)
        suggest: () => this.getSettings().leadSuggestions === true,
        resume,
        // Браузер у Джарвиса — пока включён выключатель владельца и программа его умеет; у утреннего обхода этого поля нет.
        ...(parts.browser ? { browser: { ...this.runBrowser(), note: JARVIS_BROWSER_NOTE } } : {}),
        toolPolicy: parts.policy,
        // Уровень вкладки — и разговору самого ведущего: его правки файлов и браузер идут по той же таблице (core/policy.ts)
        access: () => this.accessOf(lead.id),
        normal: () => this.getSettings().normal,
        options: {
          // В истории сессий разговор помощника отличается заголовком — его именем
          ...(lead.senior ? {} : { title: lead.name }),
          settingSources: ["project"],
          settings: { claudeMdExcludes: LEAD_MD_EXCLUDES },
          skills: [],
          strictMcpConfig: true,
          mcpServers: { jarvis: parts.server },
          tools: ["Read", "Write", "Edit", "Glob", "Grep", "WebSearch", "WebFetch", "AskUserQuestion"],
          systemPrompt: { type: "preset", preset: "claude_code", append: parts.note, snapshot: false },
        },
      },
      this.deps(),
      id,
    );
    this.runs.set(run.id, run);
    return run;
  }

  // ---------- помощники: вкладки рядом с Джарвисом ----------

  /** Ведущие для панели: первым Джарвис, дальше помощники по времени создания, закрытых нет. */
  leadsView(): LeadView[] {
    return this.leads.list().map((l) => this.leadView(l));
  }

  private leadView(lead: Lead): LeadView {
    const refs = this.leadRefs(lead);
    // Разговор не создаётся ради снимка: у Джарвиса до первой реплики runId — null
    const cv = lead.current()?.view();
    const ws = lead.workers();
    const asking = (r: Run) => !r.isActive && r.status !== "queued" && !!r.openSurvey();
    const workers = {
      working: ws.filter((r) => r.status === "working").length,
      queued: ws.filter((r) => r.status === "queued").length,
      waiting: ws.filter((r) => r.status === "waiting" || asking(r)).length,
    };
    const w = ws.find((r) => r.status === "waiting" || asking(r));
    const own = cv?.waitingFor ?? (cv?.survey ? `опрос «${cv.survey.title}»` : null);
    const waitingFor = own ?? (w ? `исполнитель «${w.title}»: ${w.view().waitingFor ?? `опрос «${w.openSurvey()?.title ?? ""}»`}`.slice(0, 160) : null);
    const state: LeadView["state"] =
      cv?.status === "error" ? "error" : waitingFor ? "waiting" : cv?.status === "working" || cv?.status === "waiting" || workers.working || workers.queued ? "working" : "idle";
    return {
      id: lead.id,
      name: lead.name,
      senior: lead.senior,
      // У Джарвиса на «авто» — ссылка, на которой он идёт: панель подписывает ею модель; сам выбор — в роли (settings.roles)
      model: refs[0] ?? "",
      effort: lead.senior ? this.roles.pick("lead").effort : lead.profile.effort,
      fallbacks: refs.slice(1),
      // Фактическая модель маршрута (core/route.ts) и почему не выбор: идёт резерв, ждёт сброса квоты или отказ
      route: this.routeView(lead),
      projectIds: [...lead.profile.projectIds],
      about: lead.profile.about,
      access: this.accessOf(lead.id),
      createdAt: lead.profile.createdAt,
      runId: lead.runId,
      state,
      waitingFor,
      workers,
      turnEndedAt: lead.turnEndedAt,
      unread: lead.unread().length,
      // чип над полем ввода: с этого времени сообщение начнёт новый разговор (автопересменка); null — не начнёт
      ...lead.handoffPreview(),
    };
  }

  /** Маршрут вкладки для панели: на какой модели пойдёт следующий ход и почему не на выбранной. */
  private routeView(lead: Lead): RouteView {
    return this.routeWords(this.leadRoute(lead), this.leadModel(lead));
  }

  /**
   * Маршрут словами для панели. why — почему не выбор: у резерва — причина самого выбора (модель резерва называет label),
   * пусто — идёт выбор. until — когда откроется выбор, закрытый квотой (у ожидания — ближайший сброс).
   */
  private routeWords(d: RouteDecision, chosen: string): RouteView {
    if (d.kind === "blocked") return { model: null, why: d.why };
    const until = d.kind === "wait" ? d.recheckAtMs : (this.quota.wakeAt(this.engines.idOf(chosen), this.engines.ownLimit(chosen)) ?? 0);
    const why = d.kind === "start" && d.why ? (d.skipped[0]?.why ?? d.why) : d.why;
    return { model: d.model, label: this.catalog.modelLabel(d.model), why, ...(why && until ? { until } : {}), ...(d.kind === "wait" ? { waiting: true as const } : {}) };
  }

  /** «Остаться в старом» у чипа автопересменки: следующее сообщение владельца пойдёт в прежний разговор (POST /api/leads/:id/stay). */
  stayLead(id: string): LeadView {
    const lead = this.leads.open(id);
    lead.stayOnce();
    this.emitRuns();
    return this.leadView(lead);
  }

  /**
   * «Разобрать сейчас» у письма в ленте ведущего — действие владельца, как его реплика: ход начинается, автоцепочка
   * этого ведущего обнуляется, письмо (и другие непрочитанные) уходит модели с этим ходом. Текст реплики — фраза ядра.
   */
  readLetterNow(id: string, letterId: string): Run {
    const lead = this.leads.open(id);
    const it = lead.unread().find((l) => l.id === letterId);
    if (!it) throw fail("Письмо уже прочитано или лежит в прошлом разговоре", 409);
    const who = it.from === SENIOR ? "Джарвиса" : `помощника «${it.fromName}»`;
    return this.sendLead(lead.id, `Владелец просит разобрать письмо от ${who} сейчас: письмо — выше. Сделай по нему, что нужно, и коротко скажи владельцу итог.`, [], `Разобрать письмо от ${it.fromName}`);
  }

  /** Модель помощника: ссылка на уровень или известная модель программы, которая ведёт разговор ведущего (traits.lead). */
  private helperModel(raw: unknown): string {
    return this.catalog.leadModelValue(raw, "помощнику");
  }

  /** Уровень мышления помощника для его модели; пусто или default — «по умолчанию». Текст отказа — как у Джарвиса. */
  private helperEffort(value: string, raw: unknown): string {
    const v = typeof raw === "string" ? raw.trim().slice(0, 20) : "";
    if (v === "" || v === "default") return "";
    const model = this.catalog.modelFor(value);
    const why = this.catalog.effortProblem(model, v, "lead");
    if (why) throw fail(why, 400);
    return v;
  }

  /**
   * Завести помощника (только владелец, из панели). Разговор создаётся сразу: у вкладки есть runId. Модели должны быть
   * уже загружены (main.ts зовёт models()). Чего владелец не назвал — берётся из роли «Новый помощник» и дальше живёт в
   * профиле: смена роли заведённых помощников не трогает.
   */
  createLead(b: Record<string, unknown>): LeadView {
    const name = this.leads.checkName(b.name);
    const model = b.model === undefined ? this.roles.need("helper") : this.helperModel(b.model);
    const effort = b.effort === undefined ? (this.roles.effort("helper", this.catalog.modelFor(model)) ?? "") : this.helperEffort(model, b.effort);
    const fallbacks = b.fallbacks === undefined ? this.roles.pick("helper").fallbacks : this.catalog.fallbacksValue(b.fallbacks, "помощнику");
    const projectIds = b.projectIds === undefined ? [] : this.helperProjects(b.projectIds);
    staleField(b);
    const about = this.helperAbout(b.about);
    const lead = this.leads.create({ name, model, effort, fallbacks, projectIds, about });
    lead.newRun();
    return this.leadView(lead);
  }

  /**
   * Проекты помощника из тела запроса: массив id, повторы схлопываются, порядок сохраняется; пустой — свободный.
   * Неизвестный id — отказ 400 целиком, профиль не меняется.
   */
  private helperProjects(raw: unknown): string[] {
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) throw fail("Проекты помощника — список id проектов", 400);
    const ids = projectList(raw);
    const known = new Set(this.d.projects().map((p) => p.id));
    const lost = ids.find((x) => !known.has(x));
    if (lost) throw fail(`Проект не найден: ${lost.slice(0, 80)}`, 400);
    return ids;
  }

  /** Приписка владельца о зоне помощника: до ABOUT_MAX знаков, пусто — без приписки. */
  private helperAbout(raw: unknown): string {
    const about = typeof raw === "string" ? raw.trim() : "";
    if (about.length > ABOUT_MAX) throw fail(`Приписка о зоне помощника — до ${ABOUT_MAX} знаков`, 400);
    return about;
  }

  /**
   * Имя, модель, уровень, проекты и приписка о зоне помощника; модель и уровень меняются на лету, как у Джарвиса. Смену
   * проектов и приписки идущий разговор узнаёт строкой ядра с его следующим ходом (модель не зовётся), новый — из
   * заметки. Джарвиса правит main.ts через настройки.
   */
  /**
   * Уровень допуска вкладки ведущего (core/access.ts): у Джарвиса — из настроек, у помощника — из профиля. Неизвестный
   * или закрытый ведущий — Обычный. Один источник для запусков (RunInit.access) и панели (LeadView.access).
   */
  accessOf(leadId: string): Access {
    const lead = this.leads.byId(leadId);
    if (!lead || lead.closed) return "normal";
    return lead.senior ? cleanAccess(this.getSettings().jarvisAccess) : cleanAccess(lead.profile.access);
  }

  /**
   * Владелец сменил уровень вкладки (POST /api/leads/:id, поле access) — только он: ни self_config, ни инструменты
   * ведущего и исполнителя этого поля не знают. Значение вне реестра — 400. Живые запуски вкладки проводят открытые
   * карточки через политику заново (Run.recheck): на Турбо они проходят сами. Возвращает, сколько карточек закрылось.
   */
  async setAccess(id: string, raw: unknown, from?: From): Promise<number> {
    if (!isAccess(raw)) throw fail(`Уровень допуска — один из: ${ACCESS_KEYS.join(", ")} (${ACCESS_KEYS.map((k) => ACCESS[k].label).join(", ")})`, 400);
    const lead = this.leads.open(id);
    const was = this.accessOf(lead.id);
    if (lead.senior) {
      if (!this.d.applySettings) throw fail("Настройки ядра недоступны", 500);
      await this.d.applySettings({ jarvisAccess: raw });
    } else {
      lead.update({ access: raw });
      this.leads.save();
    }
    if (was === raw) return 0;
    const n = this.accessChanged(lead.id, from);
    // Ведущему — строкой в его следующем ходе: зачем исполнители перестали (или начали) спрашивать
    lead.current()?.carry.push(`Владелец поставил твоей вкладке уровень допуска «${ACCESS[raw].label}» (был «${ACCESS[was].label}»): ${ACCESS[raw].tip}`);
    this.emitRuns();
    return n;
  }

  /** Живые запуски ведущего — его разговоры и исполнители с уровнем вкладки — перепроверяют открытые карточки. */
  accessChanged(leadId: string, from?: From): number {
    let n = 0;
    for (const r of this.runs.values()) if (r.lead === leadId && !r.view().own) n += r.recheck(from);
    return n;
  }

  async updateLead(id: string, b: Record<string, unknown>): Promise<LeadView> {
    const lead = this.leads.open(id);
    if (lead.senior) throw fail("Джарвиса нельзя переименовать и закрыть", 400);
    // Сначала всё проверить, потом менять: отказ не оставляет профиль наполовину изменённым
    const name = b.name !== undefined ? this.leads.checkName(b.name, lead.id) : lead.name;
    const model = b.model !== undefined ? this.helperModel(b.model) : lead.profile.model;
    // У новой модели прежнего уровня может не быть: тогда он возвращается к «по умолчанию»
    const kept = model === lead.profile.model || !lead.profile.effort || !this.catalog.effortProblem(this.catalog.modelFor(model), lead.profile.effort, "lead");
    const effort = b.effort !== undefined ? this.helperEffort(model, b.effort) : kept ? lead.profile.effort : "";
    const projectIds = b.projectIds !== undefined ? this.helperProjects(b.projectIds) : lead.profile.projectIds;
    staleField(b);
    const about = b.about !== undefined ? this.helperAbout(b.about) : lead.profile.about;
    const fallbacks = b.fallbacks !== undefined ? this.catalog.fallbacksValue(b.fallbacks, "помощнику") : lead.profile.fallbacks;
    const zoneMoved = projectIds.join("\n") !== lead.profile.projectIds.join("\n") || about !== lead.profile.about;
    const aboutWords = about ? ` Владелец о твоей зоне: ${about}` : lead.profile.about ? " Прежнюю приписку о зоне владелец убрал." : "";
    const cur = lead.current();
    const before = lead.name;
    const modelMoved = model !== lead.profile.model;
    const effortMoved = effort !== lead.profile.effort;
    // У той же программы запрос может быть отклонён. До подтверждения профиль и имя остаются прежними.
    const sameProgram = cur && !this.programMove(this.catalog.modelFor(model), cur.model);
    if (cur && modelMoved && sameProgram) await this.leadModelChanged(lead, this.catalog.modelFor(model));
    if (cur && name !== before) cur.title = name;
    lead.update({ name, model, effort, projectIds: [...projectIds], about, ...(fallbacks ? { fallbacks: [...fallbacks] } : {}) });
    // После записи профиля: смену программы ведущий узнаёт по модели вкладки, и новый разговор открывается уже с ней
    if (cur && modelMoved && !sameProgram) await this.leadModelChanged(lead, this.catalog.modelFor(model));
    if (cur && effortMoved && lead.current() === cur && !this.programMove(this.catalog.modelFor(model), cur.model)) await cur.setEffort((effort as Effort) || null).catch(() => undefined); // отказ — в ленте разговора, профиль сохраняется
    if (cur && zoneMoved) lead.current()?.carry.push(maskVault(`Владелец изменил твою зону. ${this.zoneText(projectIds)}${aboutWords}`));
    this.leads.save();
    // Пункты «Жду» подписаны именем: без переписи разбор отдал бы пункты переименованного помощника Джарвису
    const file = this.tasksFile();
    if (file && name !== before && tasks.renameAuthor(file, before, name)) this.d.emit("tasks", tasks.list(file));
    this.emitRuns();
    return this.leadView(lead);
  }

  /**
   * Что живо у ведущего: исполнители с ходом, простаивающие с живым процессом (Claude Code может начать ход сам), очередь,
   * открытые карточки решений, карточки запуска и листы опроса — во всех его разговорах, включая прошлые после пересменки.
   * Один сборщик и для текста последствия, и для остановки: они не расходятся.
   */
  private leadAlive(lead: Lead) {
    const ws = lead.workers();
    const talks = [...this.runs.values()].filter((r) => r.kind === "jarvis" && r.lead === lead.id);
    const all = [...talks, ...ws];
    return {
      talks,
      // идущий ход разговора: закрытие его оборвёт, поэтому без force — переспрос
      turning: talks.filter((r) => r.isActive),
      active: ws.filter((r) => r.isActive),
      idle: ws.filter((r) => !r.isActive && r.isAlive),
      queued: ws.filter((r) => r.status === "queued"),
      cards: all.reduce((n, r) => n + r.view().pending, 0),
      proposals: talks.flatMap((run) => run.items.flatMap((it) => (it.k === "proposal" && it.state === "open" ? [{ run, it }] : []))),
      sheets: all.flatMap((run) => run.items.flatMap((it) => (it.k === "survey" && it.state === "open" ? [{ run, it }] : []))),
      ws,
    };
  }

  /** Что остановит закрытие помощника — словами; null — останавливать нечего. */
  closeCost(id: string): string | null {
    const a = this.leadAlive(this.leads.open(id));
    const many = (n: number, one: string, few: string, lots: string) => {
      const d = n % 10;
      const t = n % 100;
      return `${n} ${d === 1 && t !== 11 ? one : d >= 2 && d <= 4 && (t < 12 || t > 14) ? few : lots}`;
    };
    const parts = [
      a.turning.length ? "оборву идущий ответ" : "",
      a.active.length ? `остановлю ${many(a.active.length, "работающего исполнителя", "работающих исполнителей", "работающих исполнителей")}` : "",
      a.idle.length ? `закрою процесс ${many(a.idle.length, "простаивающего исполнителя", "простаивающих исполнителей", "простаивающих исполнителей")}` : "",
      a.queued.length ? `сниму ${many(a.queued.length, "ждущего старта исполнителя", "ждущих старта исполнителей", "ждущих старта исполнителей")}` : "",
      a.cards ? `закрою ${many(a.cards, "открытую карточку решения", "открытые карточки решений", "открытых карточек решений")}` : "",
      a.proposals.length ? `сниму ${many(a.proposals.length, "карточку запуска", "карточки запуска", "карточек запуска")}` : "",
      a.sheets.length ? `закрою ${many(a.sheets.length, "опрос", "опроса", "опросов")}` : "",
    ].filter(Boolean);
    if (!parts.length) return null;
    const said = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} и ${parts.at(-1)}` : parts[0]!;
    return `${said[0]!.toUpperCase()}${said.slice(1)}`;
  }

  /**
   * Закрыть помощника. После подтверждённого закрытия у него не остаётся ничего живого: процессы остановлены (и разговора,
   * и исполнителей), очередь снята, карточки решений и запуска истекли, листы опроса закрыты. Разговор остаётся в истории
   * сессий. Без force, когда есть что останавливать или закрывать, — 409 с последствием словами (confirm: true).
   */
  closeLead(id: string, force: boolean): void {
    const lead = this.leads.open(id);
    if (lead.senior) throw fail("Джарвиса нельзя переименовать и закрыть", 400);
    const cost = force ? null : this.closeCost(id);
    if (cost) throw Object.assign(fail(cost, 409), { confirm: true });
    const a = this.leadAlive(lead);
    // Сначала закрыть: смена состояния остановленных не должна поднять его ждущих старта (pumpQueue закрытых не качает)
    lead.close();
    this.alarms.dropLead(lead.id);
    // stopRun у исполнителя закрывает и его лист; остановка истекает открытые карточки решений
    for (const r of a.ws) if (r.isActive || r.isAlive || r.status === "queued") this.stopRun(r.id);
    for (const r of a.talks) if (r.isActive || r.isAlive) r.halt();
    for (const { run, it } of a.proposals) run.addItem({ ...it, state: "expired" });
    for (const { run, it } of a.sheets) if (run.openSurvey()?.id === it.id) this.closeSheet(run, it, "помощник закрыт");
    this.leads.save();
    this.emitRuns();
  }

  /** Новый разговор ведущего без резюме. */
  newLeadRun(id: string): Run {
    return this.leads.open(id).fresh();
  }

  /** Пересменка ведущего. Уборка общей памяти — только у Джарвиса: помощнику ядро её не передаёт. */
  handoffLead(id: string): { started: boolean; runId: string } {
    const lead = this.leads.open(id);
    return lead.handoff(lead.senior ? () => this.tidy.tidyNow() : null);
  }

  /**
   * Смена программы между моделью вкладки и моделью разговора: «Claude Code → Antigravity CLI» или null — программа та же.
   * Сессию одной программы другая не продолжает, поэтому такая смена — пересменка (Lead.programMoved), а не setModel.
   */
  private programMove(want: string, have: string): string | null {
    const a = this.engines.idOf(have);
    const b = this.engines.idOf(want);
    return a === b ? null : `${this.engines.get(a)?.title ?? a} → ${this.engines.get(b)?.title ?? b}`;
  }

  /**
   * Новая модель разговора ведущего на лету. Та же программа — модель меняется в живом разговоре; другая программа —
   * пересменка пакетом без прощального хода: сразу, если разговор свободен, иначе перед его следующим ходом. Программа
   * может смену отклонить: почему, владелец читает её словами (502) на любой вкладке, а не «Внутренний сбой».
   */
  private async leadModelChanged(lead: Lead, model: string): Promise<void> {
    const cur = lead.current();
    if (!cur) return;
    const moved = this.programMove(model, cur.model);
    if (!moved) {
      return cur.setModel(model).catch((e: Error) => {
        if (failCode(e)) throw e;
        console.error("[lead] программа не сменила модель разговора:", e);
        throw fail(e.message, 502);
      });
    }
    if (!lead.programMoved()) cur.note(`Модель вкладки — другой программы (${moved}): разговор перейдёт в новый пакетом пересменки перед следующим ходом, когда кончится идущий.`, "amber");
  }

  /**
   * Живой разговор Джарвиса — на модель его роли: сменилась роль, основная подписка или выключатель программы. Разговор не
   * перезапускается; другая программа — пересменка.
   */
  async syncJarvisModel(): Promise<void> {
    const model = this.roles.model("lead");
    // Инструменты Джарвиса нужны программе модели (traits.lead)
    const why = model === null ? NO_ENGINE : this.catalog.leadProblem(model, "Джарвису");
    if (why) throw fail(why, 400);
    await this.leadModelChanged(this.leads.senior, model!);
    // модель Джарвиса видна на его вкладке: снимок ведущих уходит вместе с запусками
    this.emitRuns();
  }

  /** Живому разговору Джарвиса — мышление его роли. Разговор на другой программе не трогается: свой уровень получит новый. */
  async syncJarvisEffort(): Promise<void> {
    const cur = this.jarvisId ? this.runs.get(this.jarvisId) : undefined;
    const model = this.roles.model("lead");
    if (cur && model !== null && !this.programMove(model, cur.model)) await cur.setEffort(this.roles.effort("lead", model)).catch(() => undefined); // отказ — в ленте разговора
    this.emitRuns();
  }

  /**
   * Тихая пересменка: Джарвис записывает свежие решения в файлы памяти и возвращает краткое резюме,
   * после чего стартует чистая лёгкая сессия с этим резюме в carry.
   */
  handoffJarvis(): { started: boolean; runId: string } {
    return this.handoffLead(SENIOR);
  }

  /**
   * Сервер инструментов ведущего из каталога (core/tools/lead.ts). lead — чей разговор (у утреннего обхода — Джарвис).
   * Помощнику — те же инструменты без старших (self_config, manage_projects, propose_self_upgrade, pause_worker), а прямой
   * вызов старшего ядро отклоняет в обработчике; исполнителей он видит, продолжает и останавливает только своих.
   */
  private jarvisServer(getRun: () => Run, isMorning: boolean, lead: Lead = this.leads.senior, memory = false) {
    return sdkServer<LeadCtx>("jarvis", this, leadTools(lead.senior, { memory }), () => ({ run: getRun(), lead, morning: isMorning, host: this }));
  }

  /**
   * Что разговор ведущего получает по программе своей модели. Программа без своих правил проекта
   * (traits.projectRules: false — Antigravity, Codex) получает правила agent/CLAUDE.md системной припиской (leadRulesNote
   * в core/tools/memory.ts), инструмент memory и отказ на прямую запись в agent/ (memoryWrite в core/policy.ts); её
   * служебные вызовы (Engine.quiet: шаги плана, вопрос в тексте) идут без отказа. Браузер — только программе, которая
   * его умеет (traits.browser).
   */
  private leadParts(lead: Lead, model: string, isMorning: boolean, getRun: () => Run) {
    const program = this.engines.program(model);
    const own = program?.traits.projectRules !== false;
    const rules = own || !this.d.agentDir ? "" : leadRulesNote(this.d.agentDir);
    return {
      server: this.jarvisServer(getRun, isMorning, lead, !own),
      note: this.jarvisSystemNote(isMorning, lead) + rules,
      policy: (name: string, input: Record<string, unknown>): PolicyResult =>
        !own && program?.quiet?.(name, input) ? { behavior: "allow", updatedInput: input } : this.jarvisGate(name, input, isMorning, lead, !own),
      browser: program?.traits.browser !== false,
    };
  }

  /** Чужой исполнитель: его отчёт уходит его ведущему, и сообщение от этого ведущего разбудило бы чужой разговор. null — свой. */
  foreignWorker(lead: Lead, w: Run): string | null {
    return w.lead === lead.id ? null : `Исполнитель #/r/${w.id} — не твой: его ведёт ${this.leads.byId(w.lead)?.name ?? "другой ведущий"}, и его отчёты уходят туда. Ни сообщение, ни остановка от тебя ему не идут.`;
  }

  /** Логика автономного делегирования Джарвиса словами: для проверок и прежних вызовов. Исход — dispatchRun. */
  dispatchFromJarvis(jarvisRun: Run, a: DispatchArgs, isMorning: boolean): string {
    return this.dispatchRun(jarvisRun, a, isMorning).text;
  }

  /**
   * Делегирование с исходом: ok — исполнитель запущен, ждёт старта или карточка запуска легла владельцу; иначе отказ
   * словами. Исход нужен мосту программы другого движка (результат вызова с ошибкой или без).
   */
  dispatchRun(jarvisRun: Run, a: DispatchArgs, isMorning: boolean): { ok: boolean; text: string } {
    const r = this.dispatchSay(jarvisRun, a, isMorning);
    return typeof r === "string" ? { ok: false, text: r } : r;
  }

  /**
   * Выжимка закончившего исполнителя для его продолжения новым запуском (dispatch_worker с continueOf): задача, последний
   * отчёт, причина обрыва и напоминание о состоянии рабочей копии. Тексты исполнителя — в рамке, всё через maskVault.
   */
  private continuePack(old: Run, state: TaskState, carrySpec: boolean): string {
    const active = requirementsText(state, carrySpec);
    if (!active.trim()) throw fail("Прежние требования не найдены. Уточни действующую задачу у владельца.", 400);
    return maskVault(
      `Продолжение работы исполнителя #/r/${old.id} (${this.catalog.modelLabel(old.model)}${old.turnCut ? `; ход оборвался: ${old.turnCut.why}` : ""}). ` +
        `Его сессия здесь не продолжается — ниже выжимка. Папка та же: прежний исполнитель мог оставить незакоммиченные правки, начни с git status и не повторяй сделанного.\n` +
        `${CONFLICT_NOTE}\n${active}\n` +
        reportFrame(`Последний отчёт: ${squeeze(old.reportReply() || "(отчёта нет)", REPORT_MAX)}`, "выжимки прежнего исполнителя", "его последний отчёт"),
    );
  }

  private recordTask(run: Run, next: TaskState) {
    const previous = run.taskState;
    if (previous?.incomplete) throw fail(MISSING_NOTE, 409);
    run.taskState = next;
    try {
      if (this.d.persist !== false) run.save(undefined, true);
    } catch (e) {
      run.taskState = previous;
      throw e;
    }
  }

  /** Запуск той же задачи с требованиями новее, в том числе выгруженный из памяти. */
  private newerTaskRun(run: Run): { id: string } | undefined {
    let newer: { id: string; requirementVersion: number } | undefined;
    for (const r of [...this.runs.values(), ...this.awayTasks.values()])
      if (r.lead === run.lead && r.projectId === run.projectId && r.taskId === run.taskId &&
          r.requirementVersion > (newer ?? run).requirementVersion) newer = r;
    return newer;
  }

  /** Запуск ушёл из памяти: от него остаётся, чья это сессия и какую версию задачи он вёл. Свежие зовутся последними. */
  private away({ id, sessionId, taskId, requirementVersion, lead, projectId }: RunView) {
    if (sessionId) this.awaySessions.set(sessionId, id);
    if (taskId && typeof requirementVersion === "number") this.awayTasks.set(id, { id, taskId, requirementVersion, lead: lead ?? SENIOR, projectId });
  }

  /** Логика автономного делегирования Джарвиса с жёсткими предохранителями в коде. Удача — объектом, отказ — строкой. */
  private dispatchSay(jarvisRun: Run, a: DispatchArgs, isMorning: boolean): string | { ok: true; text: string } {
    // Ведущий запуска: чей разговор позвал инструмент. Утренний обход — Джарвис.
    const lead = isMorning ? this.leads.senior : this.leadOf(jarvisRun);
    if (!lead || lead.closed) return "Помощник закрыт: исполнителей он больше не запускает.";
    const rights = rightsOf(a.role);
    // Чтение в ходе с листом допустимо (оно выясняет, а не делает); работа и план ждут ответов владельца
    if (lead.surveyWaits && rights !== "inspect") return SURVEY_WAIT;
    const missing = isMorning ? null : this.specMissing(jarvisRun, a.role, a.spec);
    if (missing) return missing;
    const found = a.spec ? this.findSpec(jarvisRun, a.spec) : null;
    if (a.spec && !found) return `Мини-ТЗ ${a.spec} в этом разговоре не найдено: собери его через mcp__jarvis__spec.`;
    const spec = found ? specCopy(found) : null;
    const p = this.findProject(a.project);
    if (!p) return `Проект «${a.project}» не найден. Похожие: ${this.similar(a.project).join(", ") || "нет"}.`;
    // Свободный помощник (без своих проектов) — только в папке, которую назвал явно в задаче: иначе запуск уходит в папку,
    // к которой задача не относится, и её карточка проекта собирается из чужой работы
    // Продолжение закончившего исполнителя новым запуском — обычно на другой программе, когда его подписку закрыла квота:
    // ядро ставит перед задачей выжимку прежнего (задача, последний отчёт, причина обрыва). Сам прежний запуск не меняется
    let continuation: Continuation | undefined;
    if (a.continueOf) {
      const old = this.seek(a.continueOf);
      if (!old || old.kind !== "worker" || old.lead !== lead.id) return `Не отправил: запуск ${a.continueOf} не найден среди твоих исполнителей.`;
      if (old.projectId !== p.id) return `Не отправил: продолжение идёт в том же проекте, что и #/r/${old.id} (${this.projectName(old)}).`;
      if (old.isActive || old.status === "queued" || old.status === "waiting") return `Не отправил: #/r/${old.id} ещё не закончил — продолжай его через message_worker.`;
      const newer = this.newerTaskRun(old);
      if (newer) return `Не отправил: у задачи есть более новая версия в #/r/${newer.id}. Проверь её перед продолжением.`;
      const state = taskOf(old);
      if (state.incomplete) return `Не отправил: ${MISSING_NOTE}`;
      continuation = { runId: old.id, version: state.version };
      a = {
        ...a,
        attachments: [...new Set([...state.attachments, ...(a.attachments ?? [])])],
        files: [...new Set([...state.files, ...(a.files ?? [])])],
      };
    }
    if (!lead.senior && !lead.profile.projectIds.length && !namesProject(a.task, p))
      return `Не отправил: у тебя нет своих проектов, поэтому папку исполнителя называй явно — впиши в task, что работа идёт в проекте «${p.name}»${p.path ? ` (${p.path})` : ""}, или выбери проект, о котором задача.`;
    if (a.browser) {
      try {
        this.browserFor(a.role);
      } catch (e) {
        return `Не отправил: ${(e as Error).message}`;
      }
    }
    const see = a.attachments ?? [];
    const have = a.files ?? [];
    if (see.length || have.length) {
      try {
        this.checked([...see, ...have], jarvisRun, continuation);
      } catch (e) {
        return `Не отправил: ${(e as Error).message}`;
      }
      if (have.length && rights === "inspect") return "Разведка и приёмка в проект не пишут: передай вложение параметром attachments (изображение, PDF, небольшой текст) или запусти исполнителя с ролью work.";
      if (have.length && isMorning) return "В утреннем обходе файлы в папки проектов не копируются: это запись без владельца. Напиши в сводке, что предлагаешь.";
    }
    // ТЗ едет и на карточку (в любом её случае: режим, лимит цепочки, порог старшей модели, обход), и в запуск
    const given = { ...(a.writeFiles?.length ? { writeFiles: a.writeFiles } : {}), ...(continuation ? { continuation } : {}), ...(see.length ? { attachments: see } : {}), ...(have.length ? { files: have } : {}), ...(a.browser ? { browser: true } : {}), ...(spec ? { spec } : {}), ...(a.mcp?.length ? { mcp: a.mcp } : {}) };
    const s = this.getSettings();
    const named = this.catalog.namedModelProblem(a.model);
    if (named) return `Не отправил: ${named}`;
    const mode: Mode = rights === "plan" ? "plan" : rights === "inspect" ? "default" : (a.mode ?? "auto");
    let decision: WorkerDecision;
    try {
      // Модель не названа — роль запуска, а не модель ведущего: ведущий на старшей не уводит на неё всю работу
      decision = this.workerDecision({ ...a, model: a.model ?? "", mode, lead: lead.id, own: isMorning }, p.path ?? "");
    } catch (e) {
      return `Не отправил: ${(e as Error).message}`;
    }
    const { model, effort } = decision;
    if (this.limitBlocked(model)) return `Не отправил: ${this.quotaWords(model)}`;
    // По итоговой модели, а не по названной: модель разведки из настроек тоже может быть моделью другой программы
    const away = isMorning ? this.morningEngineProblem(model) : null;
    if (away) return `Не отправил: ${away}`;
    // Старшая модель в утреннем обходе не запускается: владельца рядом нет, а её недельный лимит
    // дорогой. Старшая — объявленный верхний уровень или модель со своим лимитом (Engines.isTop).
    if (isMorning && this.engines.isTop(model)) return `Не отправил: ${this.morningTopWords(model)}`;

    const placeProposal = (reason: string) => {
      const targetRun = isMorning ? this.jarvis() : jarvisRun;
      const added = this.addProposal(targetRun, {
        k: "proposal",
        id: randomUUID(),
        t: Date.now(),
        projectId: p.id,
        project: p.name,
        role: a.role,
        task: a.task,
        title: a.title ?? a.task.slice(0, 60),
        model: decision.why ? model : this.catalog.cardModel(decision.requested, decision.requested),
        requested: decision.requested,
        selected: model,
        offer: { guard: decision.approval, access: isMorning ? "normal" : this.accessOf(lead.id) },
        ...(a.speed ? { speed: a.speed } : {}),
        ...(isMorning ? { own: true as const } : {}),
        ...(effort ? { effort } : {}),
        ...(decision.on.length || a.modes ? { modes: decision.on } : {}),
        mode: rights === "inspect" ? "plan" : mode,
        // Причина карточки видна владельцу всегда: по ней понятно, почему Джарвис не запустил сам
        why: [a.why, decision.why, reason, reason === decision.approval ? null : decision.approval].filter(Boolean).join(" · "),
        state: "open",
        ...given,
      });
      if (!added) return `${reason} Такая карточка уже лежит у владельца — второй раз не кладу.`;
      return { ok: true as const, text: `${reason}${decision.why ? ` Запрошено ${decision.requested}, выбран ${model} (${decision.why}).` : ""} Положил карточку предложения владельцу — запуск произойдёт по клику.` };
    };

    // Проект Jarvis идёт по общим правилам: в режиме «делегирует сам» исполнитель с правками стартует без карточки,
    // на отдельной ветке jarvis-auto/… (SELF_UPGRADE_PROTOCOL). Карточка остаётся у propose_self_upgrade — там запуск
    // предлагает сам Джарвис, а не владелец.
    // Патч черновика правок входит в проект только по клику владельца: с ним запуск — всегда карточка, в любом режиме автономности
    if ([...see, ...have].some((id) => this.d.attachments?.meta(id)?.draft)) return placeProposal("Патч черновика правок попадает в проект только по клику владельца.");
    if (s.autonomy === "propose") return placeProposal("В настройках выбран режим «спрашивать всё».");
    if (isMorning && a.role === "work") return placeProposal("Утренний обход не запускает правки кода без владельца.");
    if (s.autonomy === "inspect" && a.role === "work") return placeProposal("В режиме «только разведка» правки кода требуют подтверждения.");
    if (lead.chainClosed()) {
      return placeProposal("Достигнут лимит автоматической цепочки без реплики владельца.");
    }
    // Свой недельный лимит модели (у старшей) кончается раньше общего: не ниже порога владельца запуск на ней ведущий сам не
    // начинает — карточка, как до уровней (решение владельца 06.12). Ручной запуск владельца и клик по карточке порог не смотрят.
    // Так же, на любом уровне допуска, — Ultra, «Быстро» и Ultra Code, которых владелец роли не ставил (modeCard)
    if (decision.approval) return placeProposal(decision.approval);

    try {
      const w = this.startWorker({
        projectId: p.id,
        task: a.task,
        title: a.title,
        model,
        effort: effort ?? "",
        mode,
        parentRunId: isMorning ? null : jarvisRun.id,
        lead: lead.id,
        role: a.role,
        planAuto: true,
        ...given,
        // Исполнители утреннего обхода — на Обычном: владельца рядом нет
        ...(isMorning ? { own: true } : {}),
      }, decision);
      lead.touch(w.id);
      if (!isMorning) {
        jarvisRun.addItem({
          k: "delegation",
          id: `del-${w.id}`,
          t: Date.now(),
          runId: w.id,
          projectId: p.id,
          project: p.name,
          title: w.title,
          role: a.role,
          model,
          ...(decision.why ? { requested: decision.requested } : {}),
          ...(effort ? { effort } : {}),
          ...(w.on.length ? { on: [...w.on] } : {}),
          state: w.status === "queued" ? "queued" : "running",
        });
      }
      const near = this.overLimit(model);
      const warn = near ? ` (внимание: ${near}, выбрана модель ${model})` : "";
      const who = `#/r/${w.id} (${p.name}, роль «${roleLabel(a.role)}», модель ${w.model}${effort ? `, мышление ${effort}` : ""})${warn}${decision.why ? ` (запрошено ${decision.requested}, ${decision.why})` : ""}`;
      const tail = "Отчёт придёт тебе отдельным сообщением, как только исполнитель закончит, — остальных он не ждёт. Не жди в этом ходе и не запускай задачу повторно — кратко скажи владельцу, что отправил.";
      const held = this.holderOf(w);
      if (held)
        return { ok: true, text: `Агент-исполнитель ждёт старта: ${who}. Он ${this.waitWords(w, held)}. ${held.lead === w.lead ? "Оба объявили этот файл в writeFiles и затёрли бы правки друг друга" : "Два исполнителя с правками разных ведущих в одной папке проекта ломают друг другу git и сборку"}, поэтому ядро запустит его само, когда тот закончит или остановится; владелец может запустить его и раньше. ${tail}` };
      const why = this.waitWords(w, held);
      if (why) return { ok: true, text: `Агент-исполнитель ждёт старта: ${who}. Он ${why}. ${tail}` };
      return { ok: true, text: `Агент-исполнитель запущен: ${who}. ${tail}` };
    } catch (e) {
      return `Не удалось запустить исполнителя: ${(e as Error).message}`;
    }
  }

  /**
   * Открытые карточки запуска того же проекта и той же задачи (по тексту задачи или заголовку) во всех разговорах ведущего
   * lead. Карточки одного ведущего другого не касаются: запуск помощника не гасит карточку Джарвиса, и наоборот.
   */
  private openProposals(lead: string, projectId: string, task: string, title: string): { run: Run; item: ProposalItem }[] {
    const t = normTask(task);
    const h = normTask(title);
    const out: { run: Run; item: ProposalItem }[] = [];
    for (const run of this.runs.values()) {
      if (run.lead !== lead) continue;
      for (const it of run.items)
        if (it.k === "proposal" && it.state === "open" && it.projectId === projectId && (normTask(it.task) === t || (h.length >= 8 && normTask(it.title) === h)))
          out.push({ run, item: it });
    }
    return out;
  }

  /** Положить карточку запуска, если такой же открытой ещё нет. false — дубль, карточка не добавлена. */
  addProposal(run: Run, item: ProposalItem): boolean {
    if (this.openProposals(run.lead, item.projectId, item.task, item.title).length) return false;
    run.addItem(item);
    return true;
  }

  // ---------- обратный провод: воркер → Джарвис ----------

  acceptResult(runId: string, resultId: string) {
    const run = this.get(runId);
    if (run.taskState?.incomplete) throw fail(MISSING_NOTE, 409);
    if (run.kind !== "worker" || this.newerTaskRun(run)) throw fail("У задачи уже другой результат", 409);
    run.review.accept(run, resultId);
    this.updateDelegation(run, "done");
    this.scheduleSave(run);
    this.emitRuns();
  }

  private updateDelegation(worker: Run, state: "queued" | "running" | "waiting" | "done" | "error" | "stopped", summary?: string) {
    if (!worker.parentRunId) return;
    const parent = this.runs.get(worker.parentRunId);
    if (!parent) return;
    const prev = parent.items.find((x) => x.k === "delegation" && x.id === `del-${worker.id}`);
    if (!prev || prev.k !== "delegation") return;
    parent.addItem({ ...prev, state, on: worker.on.length ? [...worker.on] : undefined, outcome: state === "done" ? worker.review.current(worker) : undefined, summary: summary ?? prev.summary });
  }

  private projectName(run: Run): string {
    return run.projectId ? (this.d.projects().find((p) => p.id === run.projectId)?.name ?? run.projectId) : "проект";
  }

  private handleWaiting(run: Run, _item: RunItem) {
    if (run.kind !== "worker" || !run.parentRunId) return;
    const waitText = run.pendingSummary() ?? "нужно решение владельца";
    this.updateDelegation(run, "waiting", waitText);
    // Джарвису о карточке сообщает waitingNotes в момент отправки ему сообщения: строка, положенная здесь заранее,
    // доезжала уже после клика владельца, и Джарвис считал ждущим исполнителя, который давно закончил.
    // исполнитель помощника подписан его именем: владелец видит, чья это работа
    const by = this.leads.of(run);
    this.d.onNotice?.({ tone: "amber", title: `Агент ждёт решения · ${this.projectName(run)}${by && !by.senior ? ` · ${by.name}` : ""}`, detail: waitText, href: `#/r/${run.id}` });
  }

  /**
   * Ход исполнителя кончился при открытом листе: это не отчёт, а ожидание владельца. Карточка делегирования — «ждёт»,
   * Джарвис отдельным ходом не просыпается (как и на карточку): ему скажет waitingNotes. Заметку на острове владелец
   * получает от панели по появлению листа в снимке запусков (diffRuns), уведомление — от core/news.ts; у Джарвиса так же.
   */
  private sheetWaiting(run: Run, sheet: NonNullable<RunView["survey"]>) {
    this.updateDelegation(run, "waiting", `ждёт твоих ответов на опрос «${sheet.title}» (${sheet.count} вопр.)`);
  }

  private handleWorkerFailure(run: Run) {
    if (run.job) {
      if (!this.closing) run.job.pause(redact(run.error ?? "Сбой программы") + ". Сверь изменения перед продолжением.");
      return;
    }
    // Программа могла отказать из-за входа: роли на ней скажут об этом сразу
    void this.rolesChanged();
    if (run.kind === "jarvis") return void (this.settleSent(run, true), this.leadOf(run)?.failed(run));
    const err = redact(run.error ?? "неизвестная ошибка").slice(0, 400);
    // Владельцу — сразу, всплывающим уведомлением: до аудита 12.12 падение он видел только в ленте или в пересказе ведущего,
    // который успевал сказать «запущен» (Neon падал трижды за два дня, владелец узнавал через час)
    const by = this.leads.of(run);
    this.d.onNotice?.({ tone: "coral", title: `Запуск упал · ${this.projectName(run)}${by && !by.senior ? ` · ${by.name}` : ""}`, detail: maskVault(err).slice(0, 200), href: `#/r/${run.id}` });
    // Упавший сам не просыпается: ведущий узнаёт о падении сейчас и мог передать задачу другому
    this.alarms.dropRun(run.id, "запуск упал");
    // Тексты ходов, ждавших будильника или фоновой команды, ведущий не получал
    const held = run.dropHeld();
    if (!run.parentRunId) return;
    this.updateDelegation(run, "error", err);
    // Текст ошибки бывает словами программы исполнителя: данные, в рамке
    this.queueReport(run, "error", `Ошибка:\n${reportFrame(err, "текста ошибки", "сообщение об ошибке от программы исполнителя")}${held ? `\nДо падения исполнитель написал:\n${this.reportText(run, held)}` : ""}`);
  }

  /**
   * Ход разговора ведущего кончился: пометки «ушло, ждёт разбора» его пунктов снимаются, у оборванного хода — остаются
   * с cut (tasks.settleSent). Отправленное разбирает текущий разговор, поэтому конец прошлого пометок не трогает; ход, во
   * время которого сообщения отложила пересменка, — тоже: модель их ещё не видела. ponytail: остановка владельцем хода не
   * кончает — пометка ждёт конца следующего хода; сообщение, принятое посреди хода, засчитывается этому ходу.
   */
  private settleSent(run: Run, cut: boolean) {
    const file = this.tasksFile();
    const lead = this.leadOf(run);
    if (file && lead && run === lead.current() && !lead.hasLate && tasks.settleSent(file, lead.id, cut)) this.d.emit("tasks", tasks.list(file));
  }

  private handleTurnEnd(run: Run) {
    if (run.turnCut?.kind === "auth") void this.rolesChanged();
    if (run.kind === "jarvis") return void (this.settleSent(run, !!run.turnCut), this.leadOf(run)?.turnEnded(run));
    // Ход исполнителя другой программы расходует её лимит: ядро уточняет его (не чаще своего промежутка)
    const engine = this.engines.of(run.model)?.engine;
    if (engine?.limits) this.d.onEngineTurn?.(engine.id);
    if (run.status === "stopped" || run.status === "waiting") return;
    // Ход с открытым листом — ожидание ответов, а не итог: отчёта нет, в том числе у хода, оборванного после листа
    // (лимит ходов, сбой модели) — ответ владельца продолжит работу сам.
    if (run.job && run.job.finish(run)) return;
    const sheet = run.openSurvey();
    if (sheet) return this.sheetWaiting(run, sheet);
    if (!run.parentRunId && !run.turnCut && run.status === "idle") { run.review.complete(run); this.scheduleSave(run); this.emitRuns(); }
    if (!run.parentRunId) return;
    // Исполнитель поставил себе будильник (wake_me): ход отчёта не даёт, его текст уйдёт началом отчёта после пробуждения.
    // Оборванный ход будильник снимает: ведущий должен узнать сразу (упавший — в handleWorkerFailure)
    const own = this.alarms.ofRun(run.id);
    if (own && run.turnCut) this.alarms.dropRun(run.id, "ход оборвался");
    else if (own?.when.kind === "time") {
      run.holdForAlarm(`ждёт своего будильника · ${dayClock(own.when.atMs)}${own.note ? ` · ${own.note}` : ""}`);
      this.emitRuns();
      return;
    }
    if (this.reportedRev.get(run.id) === run.rev) return;
    this.reportedRev.set(run.id, run.rev);
    // Тексты ходов, ждавших фоновую команду, Джарвис не получал: они идут началом этого отчёта
    const full = run.reportReply();
    run.dropHeld();
    // Текст исполнителя — в рамке, которую он не подделает (reportFrame в core/lead.ts); строки ядра — вне её
    const consulted = run.takeConsultLine();
    const reply = (full ? this.reportText(run, full) : "(исполнитель завершил ход без текста)") + (consulted ? `\n\n[Ядро Jarvis: ${consulted}.]` : "");
    // Ход, оборванный лимитом ходов или ошибкой, итога не дал: последняя реплика — промежуточная, и Джарвис должен это знать.
    if (run.turnCut) {
      // Подсказка «продолжи» — для лимита ходов и сбоя запроса к модели: там дело не в задаче. Иначе ход мог прервать
      // владелец, и возобновлять его без слова владельца нельзя.
      // Оборванный квотой встаёт в перечень мягкой остановки своего ведущего на этом окне (adopt в core/alarms.ts): его
      // отчёт ждёт сброса вместе с остальными
      const alarm = run.turnCut.kind === "quota" ? this.alarms.adopt(run.lead, run.model, { id: run.id, title: run.title }) : null;
      const resume = run.turnCut.kind === "turns"
          ? " Задача не закончена: продолжить можно через message_worker."
          : run.turnCut.kind === "api"
            ? " Это сбой сервера модели или связи с ним, а не задачи: работа не закончена или не начата. Продолжить можно через message_worker, когда сервер ответит."
            : run.turnCut.threshold
              ? alarm
                ? ` Будильник ${alarm} разбудит тебя после сброса. Тогда продолжи через message_worker.`
                : " Будильника нет. Сам запуск после сброса не продолжится. Продолжить можно через message_worker."
            : run.turnCut.kind === "quota"
              ? ` ${run.turnCut.why.includes(this.quotaWords(run.model).replace(/\.$/, "")) ? "" : `${this.quotaWords(run.model)} `}Дело не в задаче: работа не закончена, сделанное лежит в рабочей копии. Два пути: после сброса — message_worker, сессия продолжится с того же места${alarm ? ` (будильник ${alarm} разбудит тебя после сброса, этот отчёт придёт вместе с ним)` : ""}; сейчас — dispatch_worker с continueOf на модели другой программы.`
              : run.turnCut.kind === "unchecked"
                ? " Дело не в задаче и не в модели: названные действия не выполнены, потому что программа не смогла их проверить. Продолжить можно через message_worker; если повторится — скажи владельцу, он выберет другой режим запуска."
                : run.turnCut.kind === "auth"
                  ? " Дело не в задаче: программа не вошла в подписку, а войти может только владелец — скажи ему. После входа продолжить можно через message_worker; сейчас — dispatch_worker с continueOf на модели другой программы."
                  : run.turnCut.kind === "refusal"
                  ? " Это отказ, а не сбой: повтор того же задания кончится так же, простое «продолжай» не поможет. Уточни задание через message_worker, отдай его другой модели (dispatch_worker с continueOf) или спроси владельца."
                  : run.turnCut.kind === "unknown"
                  ? `${run.turnCut.said ? "" : " Причину программа не назвала."} В чём дело — в задаче, программе или сервере модели, — ядро не знает: не выдавай догадку за причину. Продолжить можно через message_worker, но если обрыв повторится, третий раз не пробуй, а скажи владельцу.`
                  : " Если ход прервал владелец, без его слова не продолжай.";
      // Зацикливание и потолок подряд: «продолжай» без новой вводной вернёт исполнителя в тот же круг ещё на четыре хода
      const stuck = /зацикливание|раза подряд без твоего слова/.test(run.turnCut.why);
      const next = stuck
        ? `${run.turnCut.kind === "quota" ? resume : ""} Ядро остановило его намеренно: не пиши «продолжай» без новой вводной — сначала разберись в причине${run.turnCut.wrapped ? " по его отчёту" : ""}, дай другой путь или спроси владельца.`
        : resume;
      const missed = run.unreadLeft ? " Сообщение, дописанное к этому ходу, исполнитель мог не прочитать: ядро приложит его к следующему сообщению исполнителю." : "";
      // Ни строки от исполнителя (так оборвался Gemini, #/r/0fd8d09d): сводка ядра по ленте, вне рамки текста исполнителя
      const summary = full ? "" : run.feedSummary();
      const none = summary ? ` ${summary}` : " Реплик в этом ходе у исполнителя не было.";
      this.updateDelegation(run, "error", run.cutWords());
      // Остановка на пределе шагов с ходом-отчётом: текст исполнителя — его короткий отчёт по просьбе ядра, а не промежуточная реплика
      if (run.turnCut.wrapped) {
        this.queueReport(run, "cut", `Ход оборвался (${run.turnCut.why}); ядро попросило у исполнителя короткий отчёт без инструментов.${next}${missed}${full ? ` Отчёт исполнителя:\n${reply}` : none}`);
        return;
      }
      const last = full ? ` Последняя реплика исполнителя — промежуточная:\n${reply}` : none;
      // Что ответила программа — данные, в рамке: по этим словам ведущий судит о причине сам
      const answer = run.turnCut.said ? `\n${reportFrame(run.turnCut.said, "ответа программы", `сообщение об ошибке от программы исполнителя (${this.engines.of(run.model)?.engine.title ?? run.model})`)}\n` : "";
      this.queueReport(run, "cut", `Ход оборвался (${run.turnCut.why}), итогового отчёта нет.${next}${missed}${answer}${answer ? last.trimStart() : last}`, alarm);
      return;
    }
    // Субагент, запущенный в фоне, мог пережить ход: тогда этот отчёт — промежуточный, и Джарвис должен это знать
    const left = run.agentLeft
      ? "\n\n[Ядро Jarvis: в этом ходе исполнитель запускал субагента в фоне. Если итога субагента в отчёте нет — он придёт отдельным отчётом этого же исполнителя: до него следующий шаг по этой задаче не начинай и исполнителя не продолжай.]"
      : "";
    // Ход кончился при живой фоновой команде, а хода по её уведомлению ядро не дождалось: отчёт может быть промежуточным
    const bg = run.bgLeft;
    const bgNote = !bg
      ? ""
      : bg.kind === "limit"
        ? `\n\n[Ядро Jarvis: ход исполнителя кончился, когда у него шла фоновая команда (${bg.what}). За ${bg.min} мин программа нового хода по ней не начала — отчёт отдан как есть и может быть промежуточным. Через 10 минут простоя процесс исполнителя закроется, и команда кончится вместе с ним: её итог проверь или попроси исполнителя запустить её заново и дождаться в том же ходе.]`
        : bg.kind === "owner"
          ? `\n\n[Ядро Jarvis: у исполнителя шла фоновая команда (${bg.what}), и ожидание её конца прервали: отчёт отдан как есть и может быть промежуточным.]`
          : `\n\n[Ядро Jarvis: фоновая команда исполнителя (${bg.what}) закончилась, но программа нового хода по ней не начала — итога команды в отчёте может не быть. Нужен итог — спроси исполнителя через message_worker.]`;
    // карточке в панели — текст исполнителя без рамки
    run.review.complete(run);
    this.scheduleSave(run);
    this.emitRuns();
    this.updateDelegation(run, "done", (full || reply).slice(0, 600));
    const missed = run.unreadLeft ? "\n\n[Ядро Jarvis: сообщение, дописанное к этому ходу, исполнитель мог не прочитать, и отчёт может его не учитывать. Ядро приложит его к следующему сообщению исполнителю.]" : "";
    this.queueReport(run, "done", reply + left + bgNote + missed);
  }

  /**
   * Текст отчёта для Джарвиса. До REPORT_MAX — целиком. Длиннее — начало и конец, а полный текст ядро кладёт вложением
   * (значения хранилища ключей маскируются при сохранении и на каждой отдаче страницы): Джарвис дочитывает середину
   * инструментом attachment и не переспрашивает исполнителя. Вложения недоступны — остаются начало и конец.
   */
  private reportText(worker: Run, full: string): string {
    if (full.length <= REPORT_MAX) return reportFrame(full);
    const id = fullText(this.d.attachments, worker, full, "report");
    if (id) this.leadOf(worker)?.current()?.attachmentIds.add(id);
    // Внутри рамки на месте середины — строка «…»; что она значит, говорит строка ядра после рамки
    const where = "[Ядро Jarvis: в тексте исполнителя выше на месте строки «…»";
    const gap = id
      ? `${where} середина сокращена: показаны начало и конец, весь отчёт — ${full.length} знаков. Полный текст дочитай по страницам: mcp__jarvis__attachment, id ${id} …]`
      : `${where} середина сокращена: показаны начало и конец, весь отчёт — ${full.length} знаков; полный текст не сохранился.]`;
    return `${reportFrame(squeeze(full, REPORT_MAX, "\n…\n"))}\n${gap}`;
  }

  /** alarm — будильник, который принял оборванного квотой в свой перечень (adopt): отчёт ждёт сброса вместе с ним. */
  private queueReport(worker: Run, status: "done" | "error" | "cut", body: string, alarm: string | null = null, restoring = false) {
    const pname = this.projectName(worker);
    // Сколько шёл запуск — сигнал ведущему о цене такой задачи; меньше минуты не пишется
    const took = elapsedText(Date.now() - worker.createdAt);
    const st = worker.softStop;
    const outcome = status === "done" ? worker.review.current(worker) : undefined;
    const verdict = this.newerTaskRun(worker) ? "устаревшая версия задачи" : outcome ? labels[outcome.state] : "Нужна проверка";
    const hint = worker.meter.view().repeatHint;
    const step = hint?.step ? `Последний успешный вызов в запуске #/r/${worker.id}?at=${encodeURIComponent(hint.step)}.` : "Подтверждённого шага в ленте не найдено.";
    const progress = hint ? `\n[Ядро Jarvis. Замечены повторы без новых фактов. ${step} Запроси точный фрагмент, смени подход или передай краткую сводку следующему исполнителю.]` : "";
    const header = `[Отчёт исполнителя #/r/${worker.id} · ${pname} · «${worker.title}» · роль: ${worker.role ? roleLabel(worker.role) : "сессия"} · статус: ${status === "cut" ? "оборван, не закончил" : status === "done" ? verdict : status}${st ? ` · остановлен мягко по просьбе ядра (${st.why}): работа может быть не закончена` : ""}${took ? ` · запуск шёл ${took}` : ""}]`;
    // Остановленного будильником отчёт ждёт сброса окна вместе с ним: хода у порога нет (core/alarms.ts)
    const by = alarm ?? st?.alarm;
    const held = by && this.alarms.holds(by) ? { heldBy: by } : {};
    // Отчёт — ведущему исполнителя по полю lead, а не по parentRunId: после пересменки тот указывает на прошлый разговор.
    // Исполнитель закрытого или неизвестного помощника отчитываться некому: Джарвису его отчёт не уходит.
    // Оборванный и упавший остальных не ждут (пачка отчётов): по ним ведущий решает сразу
    const lead = this.leadOf(worker);
    if (!lead || lead.closed) return;
    // У паузы и следующего конца может быть один и тот же последний result.
    const resultId = worker.job && status === "cut" ? randomUUID() : outcome?.id ?? (status === "cut" ? worker.items.findLast((i) => i.k === "result")?.id : undefined);
    const files = worker.takeShown();
    const shown = files.length ? `\n[Ядро Jarvis: к отчёту приложены файлы, владелец уже видит их карточками под ним: ${files.map((f) => f.name).join(", ")}. Второй раз не показывай и пути не пересказывай.]` : "";
    const report = { from: worker.id, at: Date.now(), title: `${pname}: ${worker.title}`, body: `${header}\n${body}${shown}${progress}`, ...(status !== "done" ? { urgent: true } : {}), ...(files.length ? { files } : {}), ...held };
    if (restoring) lead.restoreReports([{ ...report, id: resultId ?? randomUUID() }]);
    else lead.queueReport({ ...report, id: resultId });
  }

  /** Доставка ждущих отчётов всем ведущим (flush в core/lead.ts): каждый получает только отчёты своих исполнителей. */
  private flushReports() {
    for (const lead of this.leads.all()) lead.flush();
  }

  /** Владелец сменил ожидание пачки отчётов: ждущие отчёты сверяются с новым сроком. */
  reportWaitChanged() {
    this.schedulePass();
  }

  /**
   * Проход по ждущим старта и отчётам после смены состояния запусков: один на все смены одного шага, а не на каждую
   * (проход сверяет папки и файлы ждущих с диском). К микрозадаче конец хода уже положил свой отчёт в очередь.
   */
  private schedulePass() {
    if (this.passScheduled) return;
    this.passScheduled = true;
    queueMicrotask(() => {
      this.passScheduled = false;
      this.pumpQueue();
      this.flushReports();
    });
  }

  /**
   * Отпустить всех ждущих старта у открытых ведущих, в порядке постановки. Потолка одновременных исполнителей нет
   * (решение владельца 11.12): сколько запускать, решает ведущий. Ждут три случая (waitWords): лимит подписки модели
   * исчерпан — до сброса (его будит limitWake), в той же папке правит исполнитель другого ведущего (holderOf) и свободной
   * памяти машины меньше порога (memShort; будит тик замера, machineTick). Память — защита ресурса, а не потолок: при
   * свободной памяти проход отпускает всех сразу.
   * Чужого исполнителя проверяем перед каждым стартом, а не заранее: только что стартовавший сам начинает держать папку.
   */
  private pumpQueue() {
    if (this.closing) return;
    // Утверждённые планы, ждавшие свободной папки, — первыми: они ждали раньше ждущих старта, а начав правки, сами держат
    // папку от следующих в очереди
    for (const r of this.runs.values()) if (r.planHeld && !this.holderOf(r)) r.releasePlan();
    for (const lead of this.leads.all()) {
      if (lead.closed) continue;
      const waiting = lead.workers().filter((r) => r.status === "queued").sort((a, b) => a.queuedAt - b.queuedAt);
      for (const next of waiting) {
        if (next.status !== "queued" || this.limitBlocked(next.model) || this.alarmHeld(next) || this.holderOf(next) || this.memShort(next) || this.cpuShort(next) || next.admissionCheck?.()) continue;
        // Бронь — до старта и в том же проходе: следующий ждущий уже видит память, которую этот наберёт за минуты
        this.res?.reserve(next.id, this.startInfo(next));
        next.release();
        if (next.isActive) this.updateDelegation(next, "running");
      }
    }
    this.noteHolds();
    this.limitWake();
  }

  /**
   * Ждущие сброса лимита стартуют в момент сброса, а не при следующей смене состояния какого-нибудь запуска: таймер на
   * ближайший срок исчерпанного лимита, под которым стоит хоть один ждущий старта. Ставит его pumpQueue после каждого
   * прохода; ждущих лимита нет — таймера нет.
   */
  private limitWake() {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    if (this.closing) return;
    const now = Date.now();
    let at = Infinity;
    for (const r of this.runs.values()) {
      if (r.kind !== "worker" || r.status !== "queued") continue;
      const wake = this.quota.wakeAt(this.engines.idOf(r.model), this.engines.ownLimit(r.model));
      if (wake) at = Math.min(at, wake);
    }
    if (at === Infinity) return;
    // +50 мс: limitBlocked сравнивает строго, в сам момент сброса лимит ещё считается исчерпанным
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.pumpQueue();
      this.emitRuns();
    }, Math.min(at - now + 50, 2 ** 31 - 1));
    this.wakeTimer.unref?.();
  }

  /**
   * Почему исполнитель ждёт старта — словами для ведущего, ленты и панели (queuedWhy в снимке); пусто — не ждёт. Один
   * источник для ответов dispatch_worker и message_worker, заметок в ленте и снимка.
   */
  waitWords(r: Run, h: Run | null = this.holderOf(r)): string {
    if (r.status !== "queued") return "";
    if (h) return this.holdWords(h, r);
    if (this.limitBlocked(r.model)) return `ждёт сброса лимита (${this.limitWords(r.model)}): ядро запустит его само сразу после сброса`;
    const al = this.alarmHeld(r);
    if (al) return this.alarms.startWords(al);
    const m = this.memShort(r);
    if (m)
      return m.reserved
        ? `ждёт: мало памяти — свободно ${gb(m.free)} ГБ из ${gb(m.total)}, из них ${gb(m.reserved)} ГБ забронировано под недавно стартовавших исполнителей, порог ${this.memFloor()} ГБ: ядро запустит его само следующей волной`
        : `ждёт: мало памяти — свободно ${gb(m.free)} ГБ из ${gb(m.total)}, порог ${this.memFloor()} ГБ: ядро запустит его само, когда память освободится`;
    const c = this.cpuShort(r);
    if (c) return `ждёт: процессор загружен на ${c.pct} % уже ${c.min} мин — тяжёлый исполнитель (работа, браузер) стартует, когда нагрузка спадёт ниже ${CPU_BUSY_PCT} %; разведка и план идут сразу`;
    const denied = r.admissionCheck?.();
    if (denied) return `ждёт: ${denied}${this.catalog.engineOff(r) ? "" : " Продолжить можно по решению владельца."}`;
    return "";
  }

  /**
   * Ждущий старта исполнитель, которого держит защёлкнутая мягкая остановка своего ведущего на окне его модели
   * (holdsStart в core/alarms.ts): новые и продолженные не тратят окно до сброса. «Запустить всё равно» владельца снимает.
   */
  private alarmHeld(r: Run) {
    if (r.status !== "queued" || r.kind !== "worker") return null;
    const alarm = this.alarms.holdsStart(r.lead, r.model);
    return alarm && !this.claims.permitted(r.id, "alarm/" + alarm.id) ? alarm : null;
  }

  /** Ждущий старта тяжёлый запуск, которого держит долгая загрузка процессора (core/resources.ts); null — не держит. */
  private cpuShort(r: Run): { pct: number; min: number } | null {
    if (r.status !== "queued" || r.kind !== "worker" || !this.res || this.claims.permitted(r.id, "cpu")) return null;
    return this.res.cpuShort(this.startInfo(r));
  }

  /** Что модуль ресурсов знает о запуске до старта: папка (история проекта), роль и браузер. */
  private startInfo(r: Run): StartInfo {
    return { cwd: r.cwd, role: r.rights, browser: r.view().browser };
  }

  /** Порог памяти из настроек владельца, ГБ; 0 — запуск по памяти не ждёт. */
  private memFloor(): number {
    return this.getSettings().memFloorGb ?? MEM_FLOOR_DEFAULT;
  }

  /**
   * Ждущий старта, которого держит нехватка памяти: замер, если свободно меньше порога плюс брони молодых запусков
   * (core/resources.ts), иначе null. Не держит запуск, который владелец пустил «Запустить всё равно», и ядро без замера
   * (проверки не про память).
   */
  private memShort(r: Run): (Mem & { reserved: number }) | null {
    if (r.status !== "queued" || r.kind !== "worker" || !this.res || this.claims.permitted(r.id, "memory")) return null;
    return this.res.startShort(this.memFloor());
  }

  /**
   * Тик замера машины (main.ts, раз в TICK_MS из core/machine.ts). Модуль ресурсов пересчитывает деревья запусков,
   * брони и тормоз; ждущих памяти будит проход очереди — отдельного таймера нет; снимок уходит, чтобы панель видела
   * свежие цифры. Тревога — свободно меньше ALARM_GB два замера подряд, уведомление не чаще раза в десять минут:
   * владельцу с кнопкой «Приостановить самых тяжёлых» и строка Джарвису с виновниками по запускам.
   */
  async machineTick(): Promise<void> {
    const res = this.res;
    // Тик не накладывается на тик: снимок процессов на занятой машине идёт дольше интервала, и второй тик посчитал бы
    // тот же замер дважды (счёт тревоги, загрузка процессора)
    if (!res || this.closing || this.ticking) return;
    this.ticking = true;
    try {
      const wasActive = res.alarmActive;
      const { alarm, mem, active } = await res.tick(this.memFloor());
      if (this.closing) return;
      // Тревога: Workflow уходит первым — он самый тяжёлый, и его агентов можно продолжить с места (resumeFromRunId)
      const flow = active ? this.runs.get(this.flows.holder?.runId ?? "") : undefined;
      flow?.stopWorkflows(`на машине мало памяти${mem ? ` (свободно ${gb(mem.free)} ГБ из ${gb(mem.total)})` : ""}`, true);
      if ([...this.runs.values()].some((r) => r.kind === "worker" && r.status === "queued")) this.pumpQueue();
      if (wasActive && !active && mem) {
        const back = `Память вернулась в ${clock()}: свободно ${gb(mem.free)} ГБ из ${gb(mem.total)}. Тормоз снят.`;
        const cur = this.leads.senior.current();
        cur?.note(back, "plain");
        // Письмо о тревоге, которое Джарвис ещё не прочёл, устарело: вместо него — строка, что тревога снята
        if (cur && dropAlarmLetters(cur.carry)) cur.carry.push(`${back} Тревога памяти, о которой ядро писало раньше, уже снята: исполнителей из-за неё не останавливай.`);
      }
      this.emitRuns();
      if (alarm && mem) await this.memoryAlarm(mem);
    } finally {
      this.ticking = false;
    }
  }

  /** Почему памяти мало для Workflow: идёт тревога или свободно меньше порога старта. null — хватает или замера нет. */
  private flowShort(): string | null {
    const mem = this.res?.mem();
    if (!mem || !(this.res!.alarmActive || mem.free < this.memFloor() * GB)) return null;
    return `свободно ${gb(mem.free)} ГБ из ${gb(mem.total)}`;
  }

  /** Запуск словами для тревоги и монитора: «Стол мудрецов · Ресерч, волна 1 (#/r/…)». */
  private runWho(r: Run): string {
    const by = this.leads.of(r);
    return `${by && !by.senior ? by.name : "Джарвис"} · ${r.title} (#/r/${r.id})`;
  }

  /** Деревья запусков по памяти, тяжёлые первыми: запуск, его ведущий, ГБ и самая тяжёлая программа. */
  machineRuns(): { runId: string; who: string; lead: string; title: string; bytes: number; procs: number; cpu: number | null; top: string; braked: boolean }[] {
    if (!this.res) return [];
    const res = this.res;
    return res
      .usages()
      .map(({ runId, usage }) => ({ run: this.runs.get(runId), runId, usage }))
      .filter((x): x is { run: Run; runId: string; usage: RunUsage } => !!x.run)
      .sort((a, b) => b.usage.bytes - a.usage.bytes)
      .map(({ run, runId, usage }) => {
        const by = this.leads.of(run);
        return { runId, who: this.runWho(run), lead: by && !by.senior ? by.name : "Джарвис", title: run.title, bytes: usage.bytes, procs: usage.procs, cpu: usage.cpu, top: usage.top, braked: res.isBraked(runId) };
      });
  }

  private async memoryAlarm(mem: Mem): Promise<void> {
    const { list, groups } = await this.res!.top();
    const workers = [...this.runs.values()].filter((r) => r.kind === "worker");
    const working = workers.filter((r) => r.status === "working");
    const mine = working.filter((r) => r.lead === SENIOR).length;
    const memWait = workers.filter((r) => this.memShort(r)).length;
    const head = `свободно ${gb(mem.free)} ГБ из ${gb(mem.total)}`;
    const at = clock();
    const heavy = this.machineRuns().slice(0, 5);
    const byRun = heavy.length ? heavy.map((h) => `- ${h.who} — ${gb(h.bytes)} ГБ, процессов ${h.procs}${h.cpu !== null ? `, процессор ${h.cpu} %` : ""}${h.top ? `, больше всех ${h.top}` : ""}${h.braked ? " · тормоз держит его команды" : ""}`).join("\n") : "- деревья запусков ещё не замерены";
    const top = list.length ? topLines(list) : "- список процессов не получен";
    const first = heavy[0];
    this.d.onNotice?.({
      tone: "coral",
      title: `Мало памяти: ${head}`,
      // «Стол мудрецов · Ресерч, волна 1 — 26 ГБ, whisper.exe ×15»: виновник по запуску, а не PID
      detail: maskVault(first ? `${first.lead} · ${first.title} — ${gb(first.bytes)} ГБ${first.top ? `, ${first.top}` : ""}` : groups || list.slice(0, 3).map((p) => `${p.name} ${p.mb.toLocaleString("ru-RU")} МБ`).join(", ") || "Список процессов не получен").slice(0, 200),
      action: "pause-heavy",
    });
    // Командная строка процесса может нести ключ: строка Джарвису — через маскировку значений хранилища
    const letter = maskVault(
      `${ALARM_LETTER} — ${head}, замер в ${at} (два замера подряд ниже ${ALARM_GB} ГБ). Если читаешь это намного позже — сверь live_state (machine.alarm): тревога могла уже пройти. Команды оболочки самых тяжёлых исполнителей тормоз держит, пока память не вернётся; новые запуски ждут.\n` +
        `Запуски по памяти:\n${byRun}\n` +
        `Тяжёлые процессы машины:\n${top}\n` +
        (groups ? `Много копий одной программы: ${groups}.\n` : "") +
        `Исполнителей работает: твоих ${mine}, у помощников ${working.length - mine}${memWait ? `; ${memWait} ждут старта из-за памяти` : ""}. ` +
        "Тяжёлых исполнителей (сборка, dev-сервер, браузер) не добавляй. Пока идёт тревога, pause_worker мягко останавливает любого исполнителя, в том числе помощника: он сохранит работу, погасит свои процессы и отчитается. Если память съели чужие программы — назови их владельцу.",
    );
    const to = this.leads.senior.current() ?? this.jarvis();
    // Непрочитанное прежнее письмо о тревоге заменяется новым: два замера в одном ходе путали бы, какой из них сейчас
    dropAlarmLetters(to.carry);
    to.carry.push(letter);
    to.note(`Мало памяти (${at}): ${head}. Запуски по памяти:\n${maskVault(byRun)}${groups ? `\nМного копий: ${maskVault(groups)}` : ""}`, "coral");
    this.emitRuns();
  }

  /**
   * Мягкая остановка исполнителя — одна для памяти, лимита и ведущего: сообщение ядра «сохрани, погаси свои процессы,
   * отчёт» и отметка Run.softStop (её снимет следующее сообщение). Работа не теряется: ход продолжается до отчёта,
   * который уйдёт его ведущему обычным путём. Тормоз команд — только у памяти (kind memory): он держит их до её
   * возврата, а чужому ведущему исполнителя (не Джарвису) идёт строка в разговор. Лимит (будильник ведущего) и просьба
   * ведущего ничего не тормозят: остановку попросил сам ведущий. who — кто нажал или что сработало, словами.
   */
  softStop(r: Run, s: { kind: "memory" | "limit" | "lead"; who: string; why?: string; alarm?: string }): string {
    const steps = (r.workflows ? "Твой Workflow ядро уже останавливает, заново его не запускай. " : "") + "Сейчас: 1) сохрани работу — коммит в рабочую ветку; 2) погаси свои процессы — dev-серверы, сборки, браузеры и фоновые команды, которые ты запускал; 3) закончи ход коротким отчётом: что сделано, что осталось и с чего продолжить.";
    let words: string;
    let text: string;
    let shown: string;
    if (s.kind === "memory") {
      const mem = this.res?.mem();
      words = mem ? `свободно ${gb(mem.free)} ГБ из ${gb(mem.total)}` : "памяти мало";
      this.res?.pause(r.id);
      text = `Пауза от ядра Jarvis (нажал ${s.who}): на машине владельца кончается память (${words}). Новое тяжёлое (сборка, dev-сервер, браузер, расшифровка) не запускай. ${steps} Команды оболочки, кроме остановки процессов, git и чтения, ждут памяти.`;
      shown = `Пауза ядра: мало памяти (${words})`;
    } else if (s.kind === "limit") {
      words = s.why ?? "лимит подписки у порога";
      text = `Пауза от ядра Jarvis (${s.who}): ${words}. Новое не начинай, чтобы не дойти до отказа посреди работы. ${steps} Ведущий продолжит тебя после сброса лимита.`;
      shown = `Пауза ядра: лимит у порога (${words})`;
    } else {
      words = s.why ? `просит ${s.who}: ${s.why}` : `просит ${s.who}`;
      text = `Пауза от ядра Jarvis: ведущий просит мягко остановиться (${words}). Новое не начинай. ${steps}`;
      shown = `Пауза ядра: ${words}`;
    }
    // Команда, которая ждёт памяти в перехвате, получает текст паузы отказом сразу: из входящих он дошёл бы только после
    // её ожидания (до BRAKE_MAX_MS). Тогда во входящие его не кладём — второй раз то же самое исполнителю не нужно
    const cut = s.kind === "memory" && r.refuseBrakes(text);
    r.stopWorkflows("мягкая пауза");
    if (cut) r.note(`Пауза ядра: команда, ждавшая памяти, получила отказ с текстом паузы`, "amber");
    else if (r.isActive) r.send("system", text, [], [], shown);
    else r.note(`Пауза ядра (${s.who}): запуск сейчас не работает, сообщение не отправлено${s.kind === "memory" ? "; тормоз держит его команды до возврата памяти" : ""}`, "amber");
    // Отметка — после отправки: само сообщение её бы сняло
    r.softStop = { kind: s.kind, why: words, at: Date.now(), ...(s.alarm ? { alarm: s.alarm } : {}) };
    r.note(`Мягкая пауза (${s.who}): ${words}`, "amber");
    const owner = this.leadOf(r);
    if (s.kind === "memory" && owner && !owner.senior) {
      const cur = owner.current();
      cur?.carry.push(`Ядро поставило на мягкую паузу твоего исполнителя #/r/${r.id} «${r.title}» (нажал ${s.who}): на машине мало памяти (${words}). Он сохранит работу, погасит свои процессы и отчитается; продолжай его, когда память вернётся.`);
      cur?.note(`Пауза твоего исполнителя #/r/${r.id} «${r.title}»: ${words} (нажал ${s.who})`, "amber");
    }
    this.emitRuns();
    return this.runWho(r);
  }

  /**
   * pause_worker ведущего. Свой исполнитель — мягкая остановка в любое время (при тревоге памяти — пауза памяти с
   * тормозом); чужой — только у Джарвиса и только при тревоге памяти (решение владельца 12.12).
   */
  pauseWorker(lead: Lead, runId: string, why?: string): string {
    const w = this.seek(runId);
    if (!w || w.kind !== "worker") return `Исполнитель ${runId} не найден.`;
    const memory = !!this.res?.alarmActive;
    const foreign = this.foreignWorker(lead, w);
    if (foreign && !(lead.senior && memory))
      return `${memory ? "Идёт тревога памяти, но" : "Тревоги памяти сейчас нет:"} чужого исполнителя мягко останавливает только Джарвис и только при тревоге памяти. ${foreign}`;
    const who = lead.senior ? "Джарвис" : `помощник «${lead.name}»`;
    const resume = w.job ? `владелец продолжит кнопкой «Продолжить» в #/r/${w.id}` : "продолжить — message_worker";
    if (w.job && !["finished", "working", "paused"].includes(w.job.data.phase)) {
      w.job.pause(`Пауза по просьбе ведущего (${who}). ${why?.trim().slice(0, 300) ?? ""}`.trim());
      return `На паузе #/r/${w.id}, ${resume}.`;
    }
    if (!w.isActive && !w.retryPending) return `Исполнитель #/r/${w.id} сейчас не работает (${w.status}) — ставить на паузу нечего.`;
    if (memory) {
      if (this.res!.isPaused(w.id)) return `Исполнитель #/r/${w.id} уже на паузе.`;
      return `На паузе: ${this.softStop(w, { kind: "memory", who })}. Он сохранит работу, погасит процессы и отчитается своему ведущему.`;
    }
    if (w.softStop) return `Исполнитель #/r/${w.id} уже на паузе: ${w.softStop.why}.`;
    return `На паузе: ${this.softStop(w, { kind: "lead", who, ...(why?.trim() ? { why: why.trim().slice(0, 300) } : {}) })}. Он сохранит работу, погасит процессы и отчитается тебе, ${resume}.`;
  }

  /**
   * Кнопка владельца «Приостановить самых тяжёлых»: по всем ведущим — исполнители с самыми тяжёлыми деревьями, пока их
   * сумма не покроет нехватку до порога старта (хотя бы один); без замера — все работающие. Отчёт — словами.
   */
  pauseHeavy(by: "owner" | "jarvis" = "owner"): { paused: string[]; text: string } {
    if (!this.res) throw fail("Замера памяти нет: пауза недоступна", 409);
    const live = [...this.runs.values()].filter((r) => r.kind === "worker" && (r.isActive || r.retryPending) && !this.res!.isPaused(r.id));
    const mem = this.res.mem();
    // Замер не удался — нехватка неизвестна: на паузу встаёт самый тяжёлый
    const need = mem ? Math.max(this.memFloor(), ALARM_GB) * GB - mem.free : 0;
    const usage = live.map((r) => ({ runId: r.id, bytes: this.res!.usage(r.id)?.bytes ?? 0 }));
    const ids = need > 0 ? brakeSet(usage, need) : brakeSet(usage, 0).slice(0, 1);
    const paused = ids.map((id) => this.softStop(this.runs.get(id)!, { kind: "memory", who: by === "owner" ? "владелец" : "Джарвис" }));
    const text = paused.length ? `На паузе ${paused.length}: ${paused.join("; ")}` : "Работающих исполнителей нет — ставить на паузу некого";
    this.leads.senior.current()?.note(`${by === "owner" ? "Владелец" : "Джарвис"} приостановил самых тяжёлых: ${text}`, "amber");
    this.d.onNotice?.({ tone: paused.length ? "amber" : "plain", title: paused.length ? `Пауза: ${paused.length} исп.` : "Пауза: некого", detail: maskVault(text).slice(0, 200), action: "drawer" });
    this.emitRuns();
    return { paused, text };
  }

  /**
   * Два ведущих в одном проекте (docs/boundaries/workers.md): кто держит папку запуска, который ждёт старта, продолжения
   * или права записи по утверждённому плану. Решает захват папки (core/claim.ts) — единственный вход в запись: старт,
   * продолжение и восстановление идут очередью (pumpQueue), утверждение плана и смена режима — через него же
   * (deps.claim у Run, setMode). После «Запустить всё равно» (startAnyway) чужой исполнитель запуск больше не держит.
   */
  private holderOf(r: Run): Run | null {
    return this.claims.holder(r);
  }

  /**
   * Причина ожидания r словами: чей исполнитель держит проект и не ждёт ли он сам владельца. Свой исполнитель держит
   * не папку, а объявленный обоими файл: ведущему называется он.
   */
  private holdWords(o: Run, r: Run): string {
    const by = this.leads.of(o);
    const who = !by || by.senior ? "исполнитель Джарвиса" : `исполнитель помощника «${by.name}»`;
    const self = o.status === "waiting" ? "; он сам сейчас ждёт клика владельца на карточке" : o.status === "queued" ? "; он сам ждёт старта, чтобы продолжить" : !o.isActive ? "; он сам ждёт ответов владельца на опрос" : "";
    return `ждёт: ${o.lead === r.lead ? `общий файл ${sharedFiles(r, o)[0]}` : "в проекте"} правит ${who} — #/r/${o.id} «${o.title}»${self}`;
  }

  /** Кого запуск r не стал ждать после «Запустить всё равно»: писателя чужого ведущего в папке или своего — в общем файле. */
  private heldBy(o: Run, r: Run): string {
    return o.lead === r.lead ? `исполнителя того же ведущего с общим файлом ${sharedFiles(r, o)[0]}` : "исполнителя другого ведущего в этом проекте";
  }

  /**
   * Заметки об ожидании — по переходу, а не на каждом проходе очереди: запуск начал ждать или его держит уже другой
   * исполнитель. Заметка ложится в ленту запуска и в текущий разговор его ведущего; живую причину панель берёт из снимка
   * (blockedBy в list), ведущий — из ответа dispatch_worker и message_worker.
   */
  private noteHolds() {
    const { noted, forced } = this.claims;
    const waits = (id: string) => {
      const r = this.runs.get(id);
      return r?.status === "queued" || !!r?.planHeld;
    };
    for (const id of noted.keys()) if (!waits(id)) noted.delete(id);
    for (const id of forced.keys()) if (!waits(id)) forced.delete(id);
    for (const r of this.runs.values()) {
      if (r.kind !== "worker" || !waits(r.id)) continue;
      const h = this.holderOf(r);
      if (!h) {
        noted.delete(r.id);
        continue;
      }
      if (noted.get(r.id) === h.id) continue;
      noted.set(r.id, h.id);
      // Утверждённый план: свою строку запуск положил сам (Run.decide), ведущему — здесь
      if (r.planHeld) {
        this.leadOf(r)?.current()?.note(`Исполнитель #/r/${r.id} «${r.title}»: план утверждён, но правки ${this.holdWords(h, r).replace(/^ждёт:/, "ждут:")}.`, "amber");
        continue;
      }
      const words = this.holdWords(h, r);
      r.note(`Не стартует сам: ${words}. Стартует, когда тот закончит${h.lead === r.lead ? " или остановится" : ", остановится или его помощника закроют"}; «Запустить всё равно» — не дожидаясь.`, "amber");
      this.leadOf(r)?.current()?.note(`Исполнитель #/r/${r.id} «${r.title}» ${words}.`, "amber");
    }
  }

  /**
   * «Запустить всё равно»: действие владельца на запуске, который ждёт чужого исполнителя в своём проекте. Запуск стартует
   * сразу, если лимит его подписки не исчерпан (тогда ждёт сброса). Утверждённый план, который ждёт свободной папки,
   * сразу получает свой режим и начинает правки. Это явное исключение из правила одного писателя: строка с тем, кто
   * правит рядом, ложится в журнал запуска и в разговор ведущего. У ведущих такого инструмента нет.
   */
  startAnyway(runId: string, guard?: string, expected?: string): Run {
    const run = this.get(runId);
    if (run.kind !== "worker") throw fail("Запустить всё равно можно только исполнителя", 400);
    this.refuseOrphan(run);
    const held = this.holderOf(run);
    const reason = held ? "writer/" + held.id : this.waitWords(run);
    if (expected !== undefined && expected !== reason)
      throw fail("Причина ожидания изменилась. Проверь актуальную карточку.", 409);
    if (run.planHeld) {
      this.claims.noted.delete(run.id);
      this.leadOf(run)?.ownerActed();
      if (held) {
        const line = `Владелец пустил правки по утверждённому плану, не дожидаясь ${this.heldBy(held, run)} (#/r/${held.id} «${held.title}»): два писателя в ${held.lead === run.lead ? "одном файле" : "одной папке"} — исключение владельца`;
        run.note(line, "amber");
        this.leadOf(run)?.current()?.note(`Исполнитель #/r/${run.id} «${run.title}»: ${line}.`, "amber");
      }
      if (held) this.claims.permit(run.id, reason);
      if (!this.holderOf(run)) run.releasePlan();
      this.noteHolds();
      this.emitRuns();
      return run;
    }
    const mem = this.memShort(run);
    const cpu = this.cpuShort(run);
    const al = this.alarmHeld(run);
    // Подтверждение порога — отдельное действие, оно не обходит ожидание папки, процессора или памяти.
    if (guard || (!held && !mem && !cpu && !al && run.admissionCheck?.())) {
      if (!guard || guard !== this.guardToken(run) || run.status !== "queued" || held || mem || cpu || al || this.catalog.engineOff(run) || this.limitBlocked(run.model) || !run.admissionCheck?.())
        throw fail("Условия запуска изменились. Проверь актуальное состояние карточки.", 409);
      this.guardInput(run, true);
      run.note(`Владелец подтвердил запуск на ${run.model} при текущем расходе.`, "plain");
      this.leadOf(run)?.ownerActed();
      this.pumpQueue();
      this.emitRuns();
      return run;
    }
    if (!held && !mem && !cpu && !al) throw fail("Запуск уже не ждёт ни другого исполнителя, ни памяти, ни процессора", 409);
    this.claims.permit(run.id, held ? reason : al ? "alarm/" + al.id : mem ? "memory" : "cpu");
    this.claims.noted.delete(run.id);
    this.leadOf(run)?.ownerActed();
    run.note(held ? `Владелец запустил, не дожидаясь ${this.heldBy(held, run)}` : mem ? `Владелец запустил, не дожидаясь памяти (свободно ${gb(mem.free)} ГБ)` : cpu ? `Владелец запустил, не дожидаясь, пока спадёт загрузка процессора (${cpu.pct} %)` : `Владелец запустил, не дожидаясь сброса окна по будильнику ${al!.id}`, "plain");
    // Бронь под него ставит pumpQueue в момент старта, как всем: запуск, который ещё держит лимит подписки, брони не берёт
    this.pumpQueue();
    const why = this.waitWords(run);
    if (why) run.note(`Ещё не стартовал: ${why}`, "plain");
    this.emitRuns();
    return run;
  }

  /**
   * Смена режима владельцем на странице запуска. Та же проверка возможностей программы, что при старте (launchProblem):
   * режима plan у программы без него нет — 400. Переход живого запуска из плана в запись — через захват папки: в ней
   * правит исполнитель другого ведущего — 409 со словами, режим прежний. Ждущий и свободный запуск проверит очередь при
   * старте. Уход из записи в план отпускает папку: ждущие стартуют сразу.
   */
  async setMode(runId: string, mode: Mode): Promise<Run> {
    const run = this.get(runId);
    const problem = this.catalog.launchProblem(run.model, run.role, mode, false);
    if (problem) throw fail(problem, 400);
    const h = run.isActive || run.openSurvey() ? this.claims.holder(run, mode) : null;
    if (h && !writes(run)) throw fail(`Режим не сменился: ${this.holdWords(h, run).replace(/^ждёт: /, "")}. Правки начнутся после него — смени режим, когда он закончит или остановится.`, 409);
    await run.setMode(mode);
    this.pumpQueue();
    this.emitRuns();
    return run;
  }

  /** Уровень мышления идущего исполнителя — по клику владельца на его странице; пусто — «по умолчанию». */
  async setRunEffort(runId: string, raw: string): Promise<Run> {
    const run = this.get(runId);
    if (run.kind !== "worker") throw fail("Мышление разговора меняется на его вкладке", 400);
    const off = this.catalog.engineOff(run);
    if (off) throw fail(off, 409);
    const effort = raw === "" || raw === "default" ? null : raw;
    const why = effort && this.catalog.effortProblem(run.model, effort, placeOfRun(run));
    if (why) throw fail(why, 400);
    await run.setEffort(effort);
    this.emitRuns();
    return run;
  }

  /** Переключатель запуска — по клику владельца на его странице. Выключить можно всегда, включить — где он положен. */
  async setRunSwitch(runId: string, id: string, on: boolean): Promise<Run> {
    const run = this.get(runId);
    const off = this.catalog.engineOff(run);
    if (off) throw fail(off, 409);
    if (!cleanSwitches([id]).length) throw fail(`Неизвестный переключатель: ${id.slice(0, 40)}`, 400);
    const why = on && this.catalog.switchProblem(run.model, id, placeOfRun(run));
    if (why) throw fail(`${switchTitle(id)} здесь не включить: ${why}`, 400);
    await run.setSwitch(id, on);
    this.emitRuns();
    return run;
  }

  /**
   * Владелец сам набрал слово ultracode: ход идёт с Ultra Code. Чужому тексту — задаче ведущего, отчёту, файлу — ядро этого
   * не разрешает; у запуска, где режим уже включён или не положен, слово ничего не добавляет.
   */
  private wordTurn(w: Run, typed: string): { word: true } | undefined {
    const id = RUN_SWITCHES[0];
    return saysUltracode(typed) && !w.on.includes(id) && !this.catalog.switchProblem(w.model, id, placeOfRun(w)) ? { word: true } : undefined;
  }

  /** Настройки одного хода от владельца: годны модели и месту, а ход ещё не идёт — идущему их уже не сменить. */
  private refuseTurn(run: Run, model: string, turn: TurnSettings | undefined) {
    if (!turn || !dialOf(turn)) return;
    const why = run.isActive ? "Настройки на один ход ставятся до его начала: дождись конца хода" : this.catalog.turnRefusal(model, turn, placeOfRun(run));
    if (why) throw fail(why, 400);
  }

  /** Сообщение ведущему с настройками хода: как ownerSend, но уровень и скорость программа берёт до отправки (deeper). */
  async ownerSendTurn(id: string, text: string, files?: string[], turn?: TurnSettings): Promise<Run> {
    if (/^\s*\/compact(?:\s|$)/.test(text)) return this.sendRunTurn(this.leads.open(id).conversation().id, text, files, turn);
    const dial = dialOf(turn);
    return this.deeper(dial ? this.leadTurnRun(this.leads.open(id), dial) : null, dial, () => this.ownerSend(id, text, files, dial));
  }

  /** Сообщение в запуск с настройками хода: как sendRun. Автопересменка успела сменить разговор — реплика идёт в новый. */
  async sendRunTurn(runId: string, text: string, files?: string[], turn?: TurnSettings): Promise<Run> {
    const cmd = /^\s*\/compact(?:\s+([\s\S]*))?$/.exec(text);
    if (cmd) {
      if (files?.length || turn) throw fail("Сжимай отдельным сообщением без вложений и настроек хода");
      const r = this.get(runId);
      const result = await this.compactRun(r, cmd[1]?.trim() ?? "");
      if ("no" in result) throw fail(result.no + (result.late ? ". Не повторяй, проверь ленту." : ""), 409);
      return r;
    }
    const dial = dialOf(turn);
    const run = dial ? this.turnRun(this.get(runId), dial) : null;
    return this.deeper(run, dial, () => this.sendRun(run?.id ?? runId, text, files, turn));
  }

  /**
   * Уровень и скорость на один ход ставятся до отправки, поэтому отказ программы ничего не меняет: ни ленты, ни отчётов,
   * ни требований — а текст остаётся у владельца. Сообщение хода не начало (очередь, отказ отправки) — прежнее возвращается;
   * ждущему старта настройки поставит очередь (Run.release).
   */
  private async deeper(run: Run | null, turn: TurnSettings | undefined, send: () => Run): Promise<Run> {
    if (!run) return send();
    await run.deepen(turn!);
    try {
      return send();
    } finally {
      run.deepenDone();
    }
  }

  compactRun(run: Run, hint: string) {
    if (run.kind === "worker") this.refuseMessage(run);
    else {
      const lead = this.ownerOf(run);
      if (lead.current() !== run || lead.handingOff || lead.waitingReports) throw fail("Открой текущий разговор и дождись отчётов");
    }
    if (this.limitBlocked(run.model)) throw fail(this.limitWords(run.model));
    if (hint.length > 2000) throw fail("Оставь до 2000 знаков");
    return run.compact(hint);
  }

  private leadTurnRun(lead: Lead, turn: TurnSettings): Run {
    this.refuseLost();
    this.refuseTurn(lead.conversation(), this.nextModel(lead), turn);
    return lead.turnRun();
  }

  /** Чей процесс поведёт этот ход; null — настройки поставит очередь: запуск в ней уже стоит или памяти под процесс нет. */
  private turnRun(run: Run, turn: TurnSettings): Run | null {
    if (run.kind === "worker") {
      this.refuseMessage(run);
      this.refuseTurn(run, run.model, turn);
      return run.status === "queued" || (!run.isAlive && this.res?.startShort(this.memFloor())) ? null : run;
    }
    const lead = this.ownerOf(run);
    // Тот же выбор разговора, что у sendRun
    const cur = lead.current();
    if (run.id === lead.runId) return this.leadTurnRun(lead, turn);
    const to = run.sessionId && cur?.sessionId === run.sessionId ? cur : run;
    this.refuseLost();
    this.refuseTurn(to, to.model, turn);
    return to;
  }

  /** Факты о проектах, которые ядро уже посчитало кодом: строка на проект вместо чтения папок моделью. */
  projectFacts(names: string[] | undefined, withArchived: boolean): string {
    const missing: string[] = [];
    // Без имён — те же проекты, что в индексе: ядро знает ещё сотни папок без карты и сессий, они в ответе только шум.
    let list = this.d.projects().filter((p) => p.path && isTracked(p) && (withArchived || p.status !== "archived"));
    if (names?.length) {
      list = [];
      for (const n of names) {
        const p = this.findProject(n);
        if (p) list.push(p);
        else missing.push(n);
      }
    }
    const day = (t: number | null | undefined) => (t ? localDate(new Date(t)) : "нет");
    const has = (v: boolean) => (v ? "есть" : "нет");
    const lines = list.map((p) => {
      const stage = p.stage ? ` · этап ${p.stage[0]}/${p.stage[1]}` : "";
      const git = p.git ? `${p.git.branch ?? "без ветки"}, изменён ${day(p.git.changedAt)}` : "нет";
      const stale = p.stale ? ` · карта отстала: после её правки сессий — ${p.stale.sessions}, коммитов — ${p.stale.commits}` : "";
      const you = p.brief?.you && !/^ничего/i.test(p.brief.you) ? ` · от владельца: ${p.brief.you}` : "";
      return `- ${p.name} · ${p.status}${stage} · PROJECT.md: ${has(p.hasProjectMd)} · CLAUDE.md: ${has(p.hasClaudeMd)} · память: ${has(p.hasMemory)} · git: ${git} · последняя сессия: ${day(p.lastAt)}${stale}${you}`;
    });
    return [lines.join("\n") || "Проектов не найдено.", missing.length ? `Не найдены: ${missing.join(", ")}.` : ""].filter(Boolean).join("\n");
  }

  findProject(q: string): Project | undefined {
    const n = q.trim().toLowerCase();
    return this.d.projects().find((p) => p.path && (p.id === q || p.name.toLowerCase() === n || p.id === `doc:${n}`));
  }

  similar(q: string): string[] {
    const n = q.trim().toLowerCase();
    return this.d
      .projects()
      .filter((p) => p.path && p.name.toLowerCase().includes(n.slice(0, 4)))
      .slice(0, 5)
      .map((p) => p.name);
  }

  /**
   * Сигнал квоты запуска на модели model: отказ закрывает до сброса отклонённого окна запуски на подписке этого движка,
   * а не все (core/quota.ts). Что закрывать, решает сигнал, а не модель запуска: окно своего лимита старшей модели
   * приходит и в поток запуска на рабочей (её консультант тратит этот лимит) и закрывает только модели с этим лимитом.
   * Показания идут в учёт лимитов Claude только от его запусков: сигнал другой программы туда не пишется.
   * Возвращает true, если отказ закрыл саму модель запуска: обрыв её хода — квота (turnCut quota в core/runner.ts).
   */
  private onQuota(s: QuotaSignal, model: string): boolean {
    const id = this.engines.idOf(model);
    if (this.quota.apply(id, s)) this.pumpQueue();
    void this.rolesChanged();
    const closed = s.rejected && this.limitBlocked(model);
    if (!this.engines.metered(id)) return closed;
    const m = quotaReadings(s);
    if (m.weekly || m.fiveHour || m.models?.length) this.d.onRateLimit(m);
    return closed;
  }

  /**
   * Почему сводки («Коротко») сейчас ждут, словами для панели; null — можно звать. Программа роли «Сводки» выключена или её
   * лимит исчерпан — они ждут её, а не переезжают на другую, кроме резервов этой роли: куда уходят тексты проектов, решает
   * владелец. Пока он не закончил первый запуск, без его слова не идёт ни один вызов модели.
   */
  serviceWait(): string | null {
    if (!this.getSettings().setupDone) return "ждут конца первого запуска";
    const ref = this.roles.ref("service");
    if (ref === null) return `ждут подписку: ни одна не подключена (Настройки → Подписки)`;
    if (this.roles.blind("service")) return null;
    const d = this.roles.route("service");
    if (d.kind === "start") return null;
    if (d.kind === "wait") return `ждут сброса: ${this.quotaWords(d.model)}`;
    const e = this.engines.program(ref);
    return e && !this.engines.on(e.id) ? `ждут ${e.title}: программа выключена в настройках` : `ждут: ${d.why}`;
  }

  /** Программа, чей недельный лимит меряет само ядро; null — в реестре такой нет. Выключатель не важен. */
  private metered(): Engine | null {
    const id = this.engines.meteredId();
    return id === null ? null : (this.engines.get(id) ?? null);
  }

  /** Почему ядро сейчас не меряет недельный лимит само, словами; null — меряет. Выключенную программу оно не зовёт ни для чего. */
  meterWait(): string | null {
    const e = this.metered();
    if (!e) return "мерить нечего: такой программы нет";
    return this.engines.on(e.id) ? null : `${e.title} выключен в настройках`;
  }

  /**
   * Почему утренний обход сейчас ждёт, коротко для панели; null — не ждёт. Программа его модели выключена — «ждёт
   * <программу>» (обход не переезжает сам, решение владельца); не ведёт разговор ведущего — слова leadProblem; лимит
   * подписки исчерпан — чего ждёт и до какого срока.
   */
  morningWait(): string | null {
    if (!this.getSettings().setupDone) return "ждёт конца первого запуска";
    if (this.roles.ref("morning") === null) return `ждёт подписку: ни одна не подключена (Настройки → Подписки)`;
    if (this.d.agentDir && !fs.existsSync(this.d.agentDir)) return `ждёт папку памяти: ${this.d.agentDir} нет на месте`;
    const model = this.morningModel();
    const e = this.engines.program(model);
    if (e && !this.engines.on(e.id)) return `ждёт ${e.title}: программа выключена в настройках`;
    return this.catalog.leadProblem(model, "утреннему обходу")
      ?? (this.engines.isTop(model) ? "ждёт рабочую модель этой программы" : this.limitBlocked(model) ? `ждёт сброса: ${this.quotaWords(model)}` : this.workerGuard(model));
  }

  // ---------- рабочие сессии ----------

  /**
   * Можно ли дать браузер исполнителю с этой ролью: отказ со словами. Браузер получает только исполнитель с правками
   * (роль work или ручная сессия владельца): разведка и приёмка только читают код, план правок и действий не делает.
   */
  browserFor(role: WorkerRole | null): void {
    if (role && role !== "work") throw fail("Браузер даётся только исполнителю с правками (role: work): разведка, план и приёмка в браузере не работают", 400);
    if (!this.getSettings().browser.on) throw fail("Браузер выключен в настройках панели: включает его только владелец", 400);
    if (this.arsenal().mcpOff.includes(AGENT_BROWSER)) throw fail(`Сервер ${AGENT_BROWSER} выключен в Арсенале: включает его только владелец`, 400);
    if (!this.browserServer()) throw fail(`Браузера агентов нет: не найден файл запуска сервера ${AGENT_BROWSER} из настроек MCP`, 400);
  }

  /**
   * Рамки исполнителя по его роли: лимит ходов, запрет субагентов, формат отчёта, только чтение для разведки.
   * Одни и те же при запуске и при восстановлении после перезапуска ядра, иначе продолженный исполнитель их теряет.
   */
  private workerInit(a: { long?: boolean; title: string; projectId: string | null; parentRunId: string | null; lead?: string; role: WorkerRole | null; browser?: boolean; model: string; self: () => Run; cwd: string; task?: string; named?: string[]; ask?: string[]; own?: boolean }): Pick<RunInit, "maxTurns" | "compactWindow" | "options" | "toolPolicy" | "access" | "normal" | "own" | "runGrants" | "browser" | "engine" | "consult" | "mcp" | "skills"> {
    // Программа запуска: её рамка (у другой программы другие инструменты) и что о ней нужно знать политике инструментов.
    // Берётся по префиксу модели и при выключенной программе: запуск, восстановленный до её включения, продолжит потом
    // со своей рамкой и своей политикой, а не с общими — у роли «план» общая политика пропустила бы весь белый список.
    const engine = this.engines.program(a.model) ?? undefined;
    const frame: EngineFrame = engine?.frame ?? { delegation: WORKER_DELEGATION_NOTE, rules: WORKER_RULES, survey: WORKER_SURVEY_NOTE };
    const isDelegated = !!a.parentRunId || !!a.role;
    // Права у приёмки те же, что у разведки: отличается только строка рамки
    const rights = rightsOf(a.role);
    const isInspect = rights === "inspect";
    // Своих инструментов только для чтения у программы без классификатора нет: разведку держит её политика ролей в ядре
    // (core/policy.ts), а inspectPolicy, которая стоит раньше правил ядра и читает где угодно, кроме секретов, — только у Claude Code
    const solo = engine?.traits.classifier === false;
    const options: Partial<Options> = { title: a.title };
    // Лист опроса — тем, у кого рядом владелец: исполнителю Джарвиса с правками и планировщику (уточнение плана у владельца
    // дешевле переделки) и ручной сессии. Разведке и приёмке нет: они только читают, их вопросы идут в отчёт. Утренний обход (роль
    // без родителя) идёт без владельца: его планировщику листа нет. Ручная сессия — роль null без родителя.
    const asks = rights === null ? !a.parentRunId : rights !== "inspect" && !!a.parentRunId;
    // Сообщение о проблеме среды — каждому исполнителю ведущего, в том числе разведке и плану утреннего обхода: у них
    // владельца рядом нет, и поломку (нет файла, не работает ключ) иначе никто не увидит. Ручной сессии оно не нужно:
    // владелец сам смотрит её ленту.
    // Будильник для себя (wake_me) — исполнителю, которого запустил разговор ведущего: его будит ядро, отчёт ждёт ведущий
    if (asks || isDelegated) options.mcpServers = { owner: this.ownerServer(a.self, { survey: asks, problem: isDelegated, job: a.long, wake: !a.long && !!a.parentRunId }) };
    // MCP владельца — по делу (core/mcp.ts): все глобальные серверы в каждой сессии — сотни процессов на машине. Набор
    // идёт строгим списком: ~/.claude.json владельца не правится. Ручная сессия на Claude Code живёт по его настройкам, а
    // программа, которая их не читает, получает в ней тот же набор, что роль «работа».
    // Восстановленный запуск берёт прежние имена (named), заново выбирается только по роли, браузеру и проекту.
    const native = !engine || engine.traits.skills !== "index";
    const strict = isDelegated || !native;
    const mcp = this.pickWorkerMcp(a, engine, strict);
    if (mcp && !strict) {
      // Настройки Claude Code эта сессия читает сама; ядро добавляет серверы, которых в них нет, и закрывает выключенные
      options.mcpServers = { ...(mcp.servers as NonNullable<Options["mcpServers"]>), ...options.mcpServers };
      options.mcpServersDelivery = "initialize";
      const off = this.arsenal().mcpOff.filter((n) => n !== "owner");
      if (off.length) options.settings = { deniedMcpServers: off.map((serverName) => ({ serverName })) };
    } else if (mcp) {
      // Конфигурацию серверов ядро не разбирает: как её записал владелец, так она и уходит Claude Code
      options.mcpServers = { ...(mcp.servers as NonNullable<Options["mcpServers"]>), ...options.mcpServers };
      options.strictMcpConfig = true;
      // Конфигурация серверов (с env и заголовками) — через stdin, а не в командной строке claude.exe, которую видят
      // снимок процессов и тревога (совет консультанта 12.12; встроенный Claude Code это умеет)
      options.mcpServersDelivery = "initialize";
    }
    // Консультант старшей модели — исполнителю с правками и ручной сессии владельца (там советник
    // тоже выключен) у программы со своими субагентами, когда сам запуск не на старшей; уровень и мышление — роль
    // «Консультант». Плану и разведке его нет:
    // архитектурный вопрос ведущий сразу отдаёт плану на старшей модели. Субагент объявляет ядро, к ядру он не обращается;
    // счёт и порог держит перехват (core/policy.ts). Имена моделей субагента — свои у движка: для реестра — с его префиксом.
    const edits = a.role === "work" || (a.role === null && !a.parentRunId);
    const full = (m: string) => (engine ? this.engines.fullName(engine.id, m) : m);
    const adviser = edits && engine && !this.engines.isTop(a.model) ? this.roles.consult(engine) : null;
    const top = adviser?.model ?? null;
    const consult: RunConsult | undefined = top
      ? {
          agent: CONSULT_AGENT,
          cap: () => this.getSettings().consultCap,
          problem: () => adviser!.paid ?? this.topProblem(full(top)),
          above: (m) => this.engines.isTop(full(m)),
          label: (m) => this.catalog.modelLabel(full(m)),
        }
      : undefined;
    // Счётчик 0 при создании запуска — консультант выключен: субагента и строки рамки нет, а перехват по-прежнему
    // считает и отказывает зову старшей модели в обход (Agent с её моделью, субагент на ней)
    const declared = !!top && !adviser?.paid && this.getSettings().consultCap > 0;
    if (top && declared) {
      options.agents = {
        [CONSULT_AGENT]: {
          description: "Консультант на старшей модели: выбор подхода на трудной развилке, баг после двух неудачных исправлений. На обычной задаче не нужен. Видит только бриф — дай в нём, что решается, что известно, варианты и файлы.",
          prompt: CONSULT_PROMPT,
          model: top,
          // Уровень родителя на модель консультанта не переходит: без своего он думал бы на уровне по умолчанию
          ...(adviser?.effort ? { effort: adviser.effort as NonNullable<Options["effort"]> } : {}),
          // Консультация — совет по брифу, а не работа: чтение нужных файлов и ответ (приёмка 06.12, было 40)
          maxTurns: 15,
          // Вложенные субагенты и сценарии консультанту не нужны: его расход — один разговор на развилку
          disallowedTools: ["Agent", "Workflow"],
        },
      };
    }
    if (isDelegated) {
      // Субагенты проекта (Agent) — только исполнителю с правками: проекты держат в них свою работу. Перехват ядра видит
      // вызовы инструментов внутри субагента (agent_id есть, отказ держится, «спросить» доходит до карточки). Ролям на
      // чтение Agent и Workflow закрыты: их утренний обход запускает сам, а агенты Workflow правят файлы.
      if (a.role !== "work") options.disallowedTools = ["Agent", "Workflow"];
      const selfNote = inJarvisRepo(a.cwd) && a.role === "work" ? `\n${SELF_UPGRADE_PROTOCOL}` : "";
      const rules = rights !== "work" ? `${frame.readOnly ?? ""}${a.role === "review" ? WORKER_REVIEW : ""}` : `${frame.rules}${declared ? consultRule(this.getSettings().consultCap) : top ? NO_ADVISOR_RULE : ""}`;
      const sheet = asks ? frame.survey : "";
      // Исполнитель помощника пишет отчёт помощнику: рамка — с его именем (закрытый помощник имя сохраняет)
      const by = this.leads.byId(a.lead ?? SENIOR) ?? this.leads.senior;
      options.systemPrompt = { type: "preset", preset: "claude_code", append: `${leadWords(frame.delegation, by)}${sheet}${rules}${selfNote}`, snapshot: false };
    }
    if (isInspect) options.tools = ["Read", "Glob", "Grep"];
    return {
      // Предел шагов — настройка владельца (workerTurns, по умолчанию 300; было 150), разведке и плану — их доля (roleTurns).
      // Читается при каждом подъёме процесса: смена в панели действует на живых исполнителей со следующего хода.
      maxTurns: () => roleTurns(rights ?? "work", this.getSettings().workerTurns ?? DEFAULT_SETTINGS.workerTurns),
      // Окно автосжатия — настройка владельца в тысячах (решение 06.12: 400), в запуск — токенами; 0 — не передаётся.
      // Читается при подъёме процесса, как предел шагов.
      compactWindow: () => {
        const k = this.getSettings().workerCompactK ?? DEFAULT_SETTINGS.workerCompactK;
        return k > 0 ? k * 1000 : null;
      },
      options,
      // Разведке — инструменты серверов, которые ведущий запросил явно (и после перезапуска — по прежним именам)
      toolPolicy: isInspect && !solo ? inspectPolicyWith((mcp?.why ?? []).filter((w) => w.endsWith("(запрошен)")).map((w) => w.replace(/\s*\(.*$/, ""))) : undefined,
      // Уровень допуска — вкладки ведущего (core/access.ts), читается на каждом вызове: смена в строке ввода действует на его
      // живых исполнителей сразу. Ведущий — нынешний: переданный Джарвису идёт по его вкладке, а не по закрытой. Свой запуск
      // ядра (утренний обход, предложение Джарвиса) идёт на Обычном при любом уровне.
      access: () => (a.own ? "normal" : this.accessOf(a.self().lead)),
      normal: () => this.getSettings().normal,
      ...(a.own ? { own: true } : {}),
      // «Разрешить до конца этого запуска» на карточке деплоя — только у исполнителя с правками. Разведка и план команд не
      // выкладывают (утренний обход сам запускает только их). В коде Jarvis деплоя нет: такая команда там стоит клика каждый раз,
      // это же закрывает запуски, которые предложил сам Джарвис (propose_self_upgrade).
      runGrants: !isInspect && rights !== "plan" && !inJarvisRepo(a.cwd),
      // Браузер — только тому запуску, которому его назвали, и не разведке с планом. Работает, пока включён выключатель владельца.
      ...(a.browser && !isInspect && rights !== "plan" ? { browser: this.runBrowser() } : {}),
      ...(engine && solo ? { engine: { classifier: false, guard: engine.guard?.(), ...(engine.quiet ? { quiet: engine.quiet } : {}) } } : {}),
      ...(consult ? { consult } : {}),
      ...(mcp && (strict || mcp.why.length) ? { mcp: mcp.why } : {}),
      ...(this.d.skillsHome && a.cwd && !isInspect ? { skills: this.workerSkills(a.cwd, native ? "native" : "index", this.d.skillsHome) } : {}),
    };
  }

  /** Скиллы запуска: каталог и выключатели владельца читаются при каждом подъёме процесса, а не при создании запуска. */
  private workerSkills(cwd: string, kind: "native" | "index", home: string): () => RunSkills {
    return () => {
      const usage = skillUsage(home);
      return runSkills(kind, catalog(cwd, this.arsenal().skillsOff, home), (n) => usage(n).uses);
    };
  }

  /**
   * Набор MCP исполнителя (pickMcp в core/mcp.ts): роль, свои серверы проекта, его правила и задача. Браузер агентов по
   * browser: true добавляет сам запуск (Run.start). Восстановленный после перезапуска запуск задачи не знает — ему
   * возвращаются прежние имена (named), если они ещё есть у владельца. strict: false — ручная сессия на Claude Code: его
   * настройки она читает сама, здесь только серверы ~/.jarvis/mcp.json, которых он не видит (браузер даёт запуск).
   */
  private pickWorkerMcp(a: { role: WorkerRole | null; cwd?: string; task?: string; named?: string[]; ask?: string[] }, engine: Engine | undefined, strict: boolean): McpPick | null {
    if (!a.cwd || !this.d.mcpConfig) return null;
    const { mcpAlways: always, mcpOff: off } = this.arsenal();
    const owner = this.ownerServers();
    const common = { delegated: true, off, ...(engine ? { refuses: (c: McpConfig) => mcpRefusal(engine, c) } : {}) };
    if (!strict) {
      const jarvis = Object.keys(owner.jarvis).filter((n) => n !== AGENT_BROWSER);
      if (!jarvis.length && !off.length) return null;
      return pickMcp({ ...common, role: "work", global: owner.jarvis, own: {}, docs: "", task: "", always: jarvis });
    }
    const own = projectMcp(a.cwd, owner.local(a.cwd), cleanEnv());
    return pickMcp({ ...common, role: rightsOf(a.role) ?? "work", global: owner.global, own, docs: mcpDocs(a.cwd), task: a.task ?? "", always, ...(a.ask ? { ask: a.ask } : {}), ...(a.named ? { named: a.named } : {}) });
  }

  /**
   * Явно запрошенные MCP (параметр mcp у dispatch_worker и propose_session): имена из настроек владельца и своих серверов
   * проекта; браузерный — только исполнителю с правками. Программа модели должна принимать серверы владельца
   * (traits.ownerMcp): иначе запрошенный сервер потерялся бы молча. Текст отказа со списком доступных или null.
   */
  mcpAsk(cwd: string, role: WorkerRole | null, names: readonly string[] | undefined, model: string): string | null {
    if (!names?.length) return null;
    const e = this.engines.program(model);
    if (e && !e.traits.ownerMcp)
      return `MCP-серверы владельца (${names.join(", ")}) программа ${e.title} не принимает: исполнитель на модели ${this.catalog.modelLabel(model)} их не получил бы. Запусти его на модели программы, которая их принимает, или без параметра mcp.`;
    if (!this.d.mcpConfig) return "MCP-серверы владельца ядру недоступны: параметр mcp здесь не работает.";
    const owner = this.ownerServers();
    const own = projectMcp(cwd, owner.local(cwd), cleanEnv());
    const { mcpOff } = this.arsenal();
    const closed = names.filter((n) => mcpOff.includes(n));
    if (closed.length) return `MCP-серверы ${closed.join(", ")} выключены в Арсенале: включает их только владелец. Запусти без них или спроси его.`;
    const all = { ...owner.global, ...own };
    const available = Object.keys(all).filter((n) => n !== "owner" && !mcpOff.includes(n)).sort();
    const bad = mcpAskProblem(names, available);
    if (bad) return bad;
    const refused = e && names.map((n) => mcpRefusal(e, all[n]!)).find((x) => x);
    if (refused) return `Запрошенный MCP-сервер исполнитель не получил бы: ${refused}. Запусти его на модели другой программы или без этого сервера.`;
    const br = names.filter(isBrowserMcp);
    if (br.length && role && role !== "work") return `Браузерный MCP-сервер (${br.join(", ")}) даётся только исполнителю с правками (role: work): разведка, план и приёмка в браузере не работают.`;
    return null;
  }

  /** Модель не входит в тариф, и владелец не ставил её этой роли сам: запуск за отдельные деньги — только по его клику. */
  private unasked(role: WorkerRole, model: string): string | null {
    const paid = this.engines.paid(model);
    return paid && !this.roles.refs(role).some((ref) => this.catalog.modelFor(ref) === model) ? `${paid}.` : null;
  }

  /** Переключатели запуска: названные — все годные или отказ; не названные — те, что владелец поставил роли, где они годятся. */
  private switchesFor(a: WorkerRequest, model: string): { on: string[]; onLost: string } {
    const role = a.role ?? null;
    const why = (id: string) => this.catalog.switchProblem(model, id, role ?? "manual");
    const asked = a.modes && cleanSwitches(a.modes);
    for (const id of asked ?? []) {
      const no = why(id);
      if (no) throw fail(`${switchTitle(id)} здесь не включить: ${no}`, 400);
    }
    // Ручная сессия берёт только названное: владелец видит переключатель в её окне
    const own = asked ?? (role ? this.roles.pick(role).on ?? [] : []);
    const lost = own.flatMap((id) => { const no = why(id); return no ? [`${switchTitle(id)}: ${no}`] : []; });
    return { on: own.filter((id) => !why(id)), onLost: lost.join("; ") };
  }

  /** Единое решение для карточки, сообщения ведущему и запуска. Работающая сессия сохраняет свою программу. */
  private workerDecision(a: WorkerRequest, cwd: string): WorkerDecision {
    const role = a.role ?? null;
    const { asked: requested, primary, d } = this.workerRoute(a, cwd);
    // Программа выбора выключена, а резервы ждут сброса: ждать на самом выборе нечего
    if (d.kind === "blocked" || (d.kind === "wait" && !primary)) throw fail(d.why, 400);
    const model = d.kind === "start" ? d.model : primary!;
    const why = d.kind === "start" ? d.why : "";
    const effort = this.longLevel(model, a.effort) ? a.effort : this.roles.effort(jobOf(role, a.mode), model, a.effort);
    const switches = this.switchesFor(a, model);
    return { requested, model, why, effort, ...switches, approval: this.launchCard(role, a.mode, model, { effort, speed: a.speed, on: switches.on }) };
  }

  /** Почему этот запуск ведущий сам не начнёт, одной строкой: деньги, порог лимита, режимы. null — начнёт. */
  private launchCard(role: WorkerRole | null | undefined, mode: string, model: string, want: { effort?: string | null; speed?: string; on?: readonly string[] }): string | null {
    // Слова о деньгах старше порога лимита
    const limit = this.unasked(jobOf(role ?? null, mode), model) ?? this.workerGuard(model);
    return [limit, this.modeCard(role, mode, model, want)].filter(Boolean).join(" ") || null;
  }

  private workerProblem(model: string, a: WorkerRequest, cwd: string): string | null {
    const role = a.role ?? null;
    if (!this.engines.knows(model)) return this.catalog.unknownWords(model);
    try {
      if (this.longLevel(model, a.effort)) {
        const problem = this.engines.program(model)!.long!.problem(role, a.mode, this.catalog.modesOf(model), a.speed);
        if (problem) return problem;
      } else if (a.effort) this.catalog.pickEffort(model, a.effort, "", placeOf(jobOf(role, a.mode)));
      if (a.speed) {
        const why = this.catalog.turnRefusal(model, { speed: a.speed }, role ?? "manual");
        if (why) return why;
      }
    } catch (e) {
      return (e as Error).message;
    }
    return this.catalog.launchProblem(model, role, a.mode, !!a.browser)
      ?? (a.resumes ? this.resumeProblem(model, a.resumes.tokens) : null)
      ?? this.mcpAsk(cwd, role, a.mcp, model)
      ?? this.documentProblem(model, a.attachments ?? [], role);
  }

  /** Почему на этой модели разговор из истории не продолжить: чужая программа или окно меньше разговора. null — можно. */
  private resumeProblem(model: string, tokens: number | null): string | null {
    if (this.engines.idOf(model) !== HISTORY_ENGINE)
      return `Разговор из истории Claude Code продолжает только модель Claude: ${this.catalog.modelLabel(model)} его не прочитает.`;
    const window = this.engines.windowOf(model);
    return window && tokens && tokens > window
      ? `Разговор (${countTokens(tokens)} токенов) больше окна модели ${this.catalog.modelLabel(model)} (${countTokens(window)}): выбери модель с большим окном или начни ветку от более ранней реплики.`
      : null;
  }

  /**
   * Что будет, если продолжить сессию из истории (страница сессии, до клика). Сессия живого или сохранённого запуска
   * панели целиком не копируется — панель ведёт в него; ветка от реплики — всегда копия.
   */
  async resumeView(sessionId: string, at?: string): Promise<ResumeView> {
    const runId = at ? null : this.runBySession(sessionId);
    if (runId) return { can: false, why: "Эта сессия принадлежит запуску панели: пиши прямо в него.", runId };
    const program = this.engines.on(HISTORY_ENGINE) ? this.engines.get(HISTORY_ENGINE) : undefined;
    if (!program) return { can: false, why: "Разговор продолжает Claude Code, а он выключен: включи его в Настройках → Подписки." };
    try {
      const s = await this.resumeFrom(sessionId, at);
      const k = this.getSettings().workerCompactK ?? DEFAULT_SETTINGS.workerCompactK;
      return { can: true, title: s.origin.title, cwd: s.cwd, tokens: s.tokens, program: program.title, compactAt: k > 0 ? k * 1000 : null, ...(s.moved ? { moved: s.moved } : {}) };
    } catch (e) {
      if (failCode(e) === null) throw e;
      return { can: false, why: (e as Error).message };
    }
  }

  /** Проверенная сессия для startWorker (from). Отказ — словами владельцу. */
  async resumeFrom(sessionId: string, at?: string): Promise<ResumeSource> {
    const r = this.d.sessionRecord?.(sessionId);
    if (!r) throw fail("Сессии нет в истории: обнови страницу.", 404);
    if (!at && this.runBySession(sessionId)) throw fail("Эта сессия принадлежит запуску панели: пиши прямо в него.", 409);
    return resumeSource(r, (id) => this.d.projects().find((p) => p.id === id)?.path ?? null, at);
  }

  /**
   * Предпросмотр использует те же правила, что и фактический запуск. Названная модель — явный выбор: опечатка и выключенная
   * программа — отказ. Модель роли на выключенной программе уступает резерву; резервы — роли, а не вкладки: на чём
   * говорит ведущий, исполнителей не касается. primary null — программа выбора выключена.
   */
  private workerRoute(a: WorkerRequest, cwd: string): { asked: string; primary: string | null; d: RouteDecision } {
    const named = a.model.trim();
    const job = jobOf(a.role, a.mode);
    const asked = named || this.roles.launch(job);
    if (!asked) throw fail(NO_ENGINE);
    const primary = named || !this.catalog.programOff(asked) ? this.catalog.resolveModel(asked, asked) : null;
    const problem = primary === null ? null : this.workerProblem(primary, a, cwd);
    if (primary !== null && !this.limitBlocked(primary)) return { asked, primary, d: problem ? { kind: "blocked", why: problem } : { kind: "start", model: primary, skipped: [], why: "" } };
    const refs = [primary ?? asked, ...(a.own ? [] : a.fallbacks ?? this.roles.pick(job).fallbacks)];
    const d = route({ refs, source: a.own ? "morning" : "lead" }, this.routeFacts((m) => m === primary ? problem : this.workerProblem(m, a, cwd)));
    return { asked, primary, d };
  }

  /**
   * Что будет с запуском из окна новой сессии (POST /api/runs/route): на какой модели он стартует и почему не на выбранной.
   * Модель открыта — выбор; закрыта квотой — резерв, ожидание сброса (запуск тогда откажет) или отказ. Модель не вызывается.
   */
  runRoute(a: { model: string; fallbacks?: string[]; mode: string; browser?: boolean; lead?: string; resumes?: WorkerRequest["resumes"] }): RouteView {
    try {
      const { asked, primary, d } = this.workerRoute(a, "");
      const route = this.routeWords(d, primary ?? asked);
      const version = route.model && this.catalog.version(route.model);
      return version ? { ...route, modelVersion: version } : route;
    } catch (e) {
      return { model: null, why: (e as Error).message };
    }
  }

  startWorker(a: {
    checksResult?: RunView["checksResult"];
    composed?: boolean;
    long?: unknown;
    continuation?: Continuation;
    writeFiles?: string[];
    ownerTask?: boolean;
    projectId: string;
    task: string;
    title?: string;
    model: string;
    /** Уровень мышления. Не назван — из настроек по роли; пустая строка — «по умолчанию»; неподходящий модели — отказ. */
    effort?: string | null;
    /** Переключатели (id режимов). Не названы — те, что владелец поставил роли; негодный модели или месту — отказ. */
    modes?: string[];
    /** Скорость первого хода; не названа — обычная. */
    speed?: "fast";
    /** Владелец снял Ultra Code, который включило бы слово в тексте. */
    word?: false;
    mode: string;
    parentRunId?: string | null;
    /** Ведущий, в чьей очереди и с чьими отчётами идёт запуск. Нет — Джарвис (ручная сессия владельца, утренний обход). */
    lead?: string;
    role?: WorkerRole | null;
    /** Планировщик от dispatch_worker: план принимается без клика, запуск остаётся в режиме plan. */
    planAuto?: boolean;
    /** Вложения, которые исполнитель должен увидеть; что блоком не встроить, уйдёт файлом. */
    attachments?: string[];
    /** Вложения, которые нужны исполнителю файлом в папке проекта. */
    files?: string[];
    /** Дать исполнителю браузер агентов (chrome-devtools). Только с правками и только при включённом браузере — иначе отказ. */
    browser?: boolean;
    /** Мини-ТЗ после опроса: ядро ставит его и ответы владельца дословно перед задачей, копия — первым элементом ленты. */
    spec?: SpecRef;
    /** MCP-серверы владельца, запрошенные явно (имена из его настроек): даются любой роли, неизвестное имя — отказ. */
    mcp?: string[];
    /** Свой запуск ядра (утренний обход, принятое предложение): идёт на Обычном при любом уровне вкладки ведущего. */
    own?: boolean;
    /** Резервы этого запуска (окно новой сессии, runFallbacksValue) вместо резервов вкладки; пустой список — без резерва. */
    fallbacks?: string[];
    /** Продолжение сессии из истории (resumeFrom): папка и проект — из неё, projectId запроса не читается. */
    from?: ResumeSource;
  }, selected?: WorkerDecision): Run {
    const from = a.from;
    const known = this.d.projects().find((x) => x.id === (from?.projectId ?? a.projectId));
    // Сессия идёт в своей папке — рабочей копии, временной, вне списка проектов: папка проекта ей не замена
    const p = from ? { id: from.projectId, name: known?.name ?? path.basename(from.cwd), path: from.cwd } : known;
    if (!p?.path || !fs.existsSync(p.path)) throw fail("Проект не найден или у него нет папки", 400);
    const decision = selected ?? this.workerDecision({ ...a, ...(from ? { resumes: { tokens: from.tokens } } : {}) }, p.path);
    a = { ...a, model: decision.model };
    if (!this.catalog.isKnownModel(a.model)) throw fail("Неизвестная модель", 400);
    if (!(MODES as readonly string[]).includes(a.mode)) throw fail("Недопустимый режим", 400);
    const effort = decision.effort;
    if (this.d.changes?.reserved(p.path)) throw fail("В папке идёт возврат файлов. Дождись итога.", 409);
    const long = this.longLevel(a.model, effort) ? initial(a.task.trim(), a.long) : undefined;
    if (long && (selected || from)) throw fail("Для долгой работы нужен отдельный запуск владельца", 409);
    const task = a.task.trim();
    if (!a.role || a.ownerTask) checkSlash(task);
    // Реплика в готовый разговор бывает и в одно «да»
    if (task.length < (from ? 1 : 3)) throw fail(from ? "Напиши реплику" : "Опиши задачу", 400);
    if (this.limitBlocked(a.model)) throw fail(`${this.limitWords(a.model)} — запуски на её моделях до сброса не стартуют. Модель другой подписки запустить можно.`, 400);
    const lead = a.lead ?? SENIOR;
    // Ждущих старта у закрытого помощника ядро не отпускает: запуск за него не стартовал бы никогда
    const owner = this.leads.byId(lead);
    if (!owner || owner.closed) throw fail(`${owner ? `Помощник «${owner.name}» закрыт` : "Помощник не найден или закрыт"}: запускать исполнителей за него некому.`, 409);
    const raw = (a.title?.trim() || (from ? resumeTitle(from.origin) : task.split("\n")[0]!)).replace(/\s+/g, " ");
    const title = raw.length > 72 ? raw.slice(0, 72).replace(/\s+\S*$/, "") + "…" : raw;
    const role = a.role ?? null;
    const parentRunId = a.parentRunId ?? null;
    let previous: TaskState | null = null;
    let prefix = "";
    if (a.continuation) {
      // Карточку могли одобрить после новой поправки или перевода исполнителя другому ведущему.
      const old = this.seek(a.continuation.runId);
      if (!old || old.kind !== "worker" || old.lead !== lead || old.projectId !== p.id || old.cwd !== p.path ||
          old.isActive || old.status === "queued" || old.status === "waiting" || this.newerTaskRun(old))
        throw fail("Продолжение устарело или недоступно. Проверь исполнителя и сформируй поручение заново.", 409);
      previous = taskOf(old);
      if (previous.incomplete) throw fail(MISSING_NOTE, 409);
      if (previous.version !== a.continuation.version) throw fail("Требования изменились после предложения. Подготовь продолжение заново.", 409);
      prefix = this.continuePack(old, previous, !a.spec);
    }
    if (a.browser) this.browserFor(role);
    const ask = a.mcp?.length ? [...new Set(a.mcp.map((n) => n.trim()))] : undefined;
    // Сервер ищется и в заголовке, и в мини-ТЗ: «через chrome-devtools-mcp» бывает только там
    const mcpText = [title, task, a.spec ? specText(a.spec, "") : ""].join("\n");
    const run: Run = new Run(
      {
        kind: "worker",
        title,
        cwd: p.path,
        projectId: p.id,
        parentRunId,
        lead,
        role,
        model: a.model as Model,
        effort,
        on: decision.on,
        mode: a.mode as Mode,
        planAuto: a.planAuto === true && role === "plan",
        ...(from ? { origin: from.origin } : {}),
        writeFiles: a.writeFiles,
        checksResult: a.checksResult,
        modelVersion: this.catalog.version(a.model),
        ...this.workerInit({ long: !!long, title, projectId: p.id, parentRunId, lead, role, browser: a.browser === true, model: a.model, self: () => run, cwd: p.path, task: mcpText, ...(ask ? { ask } : {}), ...(a.own ? { own: true } : {}) }),
      },
      this.deps(),
    );
    // До регистрации запуска: отказ по вложениям (лимит, разведке — файл) не должен оставлять пустой запуск в списке.
    const hand = this.handOver(p.path, run.id, role, this.checked(a.attachments), this.checked(a.files));
    if (long) this.watchLong(run, long);
    this.recordTask(run, startTask(previous, task, a.ownerTask || !role ? "owner" : "lead", a.attachments ?? [], a.files ?? [], a.spec && specText(a.spec, ""), a.spec?.done));
    this.runs.set(run.id, run);
    // Открытые карточки на ту же задачу больше не нужны: гасим их ссылкой на этот запуск.
    for (const { run: talk, item } of this.openProposals(lead, p.id, task, title)) talk.addItem({ ...item, state: "started", runId: run.id });
    const roleNote = role ? ` · ${roleLabel(role)}` : "";
    run.note(`Запуск в ${p.name}${roleNote} · ${this.catalog.modelLabel(a.model)}${effort ? ` · мышление ${effort}` : ""}${decision.on.map((x) => ` · ${switchTitle(x)}`).join("")} · режим «${modeLabel(a.mode as Mode)}»${a.browser ? " · с браузером владельца" : ""}`, "plain");
    if (decision.onLost) run.note(`Режим роли на этот запуск не включился — ${decision.onLost}.`, "amber");
    if (from) run.note(`${from.origin.at ? "Ветка от реплики в сессии" : "Продолжение сессии"} «${from.origin.title}»: агент помнит её разговор, сама она остаётся как была.`, "plain");
    if (from?.moved) run.note(from.moved, "amber");
    if (decision.why) run.note(`Запуск на ${a.fallbacks ? "своём резерве" : "резерве роли"}: ${decision.why}`, "amber");
    const swap = this.catalog.swapWords(decision.requested, decision.model);
    if (swap) run.note(`${swap}.`, "plain");
    const asked = [prefix, task, hand.note].filter(Boolean).join("\n\n");
    // Мини-ТЗ — только в тексте модели, после заголовка и гашения карточек: они считаются от задачи. В ленте — карточка ТЗ
    // и задача как есть; модели — ТЗ, ответы владельца дословно и задача, всё через маскировку значений хранилища.
    if (a.spec) {
      run.addItem({ ...a.spec, k: "spec", t: Date.now() });
      this.specLaunched(a.spec.id, run.id);
    }
    // Каждый запуск идёт через hold и очередь: задача уходит сразу, если её ничто не держит.
    this.guardInput(run, !selected, { reserve: !!selected?.why });
    // Слова владельца — только задача ручной сессии без приписок: в правленой карточке часть текста писал ведущий, мини-ТЗ
    // и пути файлов добавило ядро
    const by = !role && !a.spec && !a.composed && asked === task ? "owner" : a.ownerTask || !role ? "composed" : "lead";
    const word = role || a.spec || a.composed || a.word === false || long ? undefined : this.wordTurn(run, task);
    const turn = a.speed ? { speed: a.speed, ...word } : word;
    if (a.spec) run.hold(by, maskVault(leadWords(specText(a.spec, asked), owner)), hand.embed, hand.copied, asked, turn);
    else run.hold(by, asked, hand.embed, hand.copied, undefined, turn);
    // Сразу, а не микрозадачей: ответ ведущему ниже зависит от того, стартовал ли запуск
    this.pumpQueue();
    // Ждущему другого исполнителя причину пишет noteHolds; здесь — нехватка памяти (лимит до старта даёт отказ выше)
    if (run.status === "queued" && !this.holderOf(run)) {
      const why = this.waitWords(run, null);
      if (why) run.note(`Ещё не стартовал: ${why}`, "plain");
    }
    this.emitRuns();
    return run;
  }

  answerProposal(runId: string, itemId: string, accept: boolean, overrides: { long?: unknown; model?: string; mode?: string; effort?: string; modes?: string[]; task?: string; fast?: boolean } = {}): Run | null {
    const run = this.get(runId);
    const it = run.items.find((x) => x.id === itemId);
    if (!it || it.k !== "proposal") throw fail("Предложение не найдено", 400);
    // Карточка закрытого помощника: запуск встал бы в его очередь навсегда (при закрытии карточки истекают, это страховка)
    this.refuseOrphan(run);
    if (it.state !== "open") throw fail("Предложение уже обработано", 400);
    this.leadOf(run)?.ownerActed();
    // Исход карточки — в текущий разговор ведущего: после пересменки прошлый, где она лежит, ходов уже не получит
    const talk = this.leadOf(run)?.current() ?? run;
    if (!accept) {
      run.addItem({ ...it, state: "declined" });
      talk.carry.push(`Владелец отклонил предложение «${it.title}»`);
      return null;
    }
    const unchanged = !overrides.model || overrides.model === it.model;
    if (it.selected && unchanged && this.catalog.modelFor(it.model) !== it.selected)
      throw fail("Модель карточки изменилась. Выбери модель заново.", 409);
    if (it.selected && it.offer) {
      const access = it.own ? "normal" : this.accessOf(run.lead);
      const guard = this.launchCard(it.role, it.mode, it.selected, { effort: it.effort, speed: it.speed, on: it.modes });
      if (access !== it.offer.access || (unchanged && guard && guard !== it.offer.guard)) {
        const why = it.why.split(" · ").filter((part) => part !== it.offer?.guard);
        run.addItem({ ...it, offer: { guard, access }, why: [...why, guard].filter(Boolean).join(" · ") });
        throw fail("Условия запуска изменились. Проверь расход и доступ на обновлённой карточке.", 409);
      }
    }
    this.checked([...(it.attachments ?? []), ...(it.files ?? [])], run, it.continuation);
    const mode = overrides.mode ?? it.mode;
    // Разведка и приёмка лежат на карточке режимом «план» (только чтение); другой режим — владелец дал им правки
    const reads = it.role && rightsOf(it.role) === "inspect" && mode === it.mode ? it.role : null;
    const worker = this.startWorker({
      projectId: it.projectId,
      fallbacks: [],
      task: overrides.task ?? it.task,
      continuation: it.continuation,
      ownerTask: overrides.task !== undefined && overrides.task !== it.task,
      title: it.title,
      model: overrides.model ?? it.model,
      // Уровень с карточки: владелец мог сменить его или модель; карточка без уровня — «по умолчанию»
      effort: overrides.effort ?? it.effort ?? "",
      long: overrides.long,
      // Режимы с карточки; владелец мог их снять или сменить модель на ту, где их нет
      ...(it.modes ? { modes: (overrides.modes ?? it.modes).filter((x) => unchanged || !this.catalog.switchProblem(this.catalog.modelFor(overrides.model!), x, it.role ?? "work")) } : {}),
      ...((overrides.fast ?? (!!it.speed && (unchanged || !this.catalog.turnRefusal(this.catalog.modelFor(overrides.model!), { speed: it.speed }, it.role ?? "work")))) ? { speed: "fast" as const } : {}),
      mode: reads ? "default" : mode,
      parentRunId: run.kind === "jarvis" ? run.id : null,
      // запуск с карточки — в очереди того, чья карточка
      lead: run.lead,
      role: reads ?? (mode === "plan" ? "plan" : "work"),
      attachments: it.attachments,
      files: it.files,
      writeFiles: it.writeFiles,
      // владелец мог сменить режим карточки на «план»: такому запуску браузер не положен
      browser: it.browser === true && mode !== "plan",
      ...(it.spec ? { spec: it.spec } : {}),
      // и браузерный MCP-сервер тоже
      ...(it.mcp?.length ? { mcp: it.mcp.filter((n) => mode !== "plan" || !isBrowserMcp(n)) } : {}),
      // Карточки propose_session, propose_self_upgrade и утреннего обхода — запуск на Обычном при любом уровне вкладки
      ...(it.own ? { own: true } : {}),
    });
    const swap = it.requested ? this.catalog.swapWords(it.requested, worker.model) : null;
    if (swap) worker.note(`${swap}: так подтвердил владелец.`, "plain");
    run.addItem({ ...it, state: "started", runId: worker.id, selected: worker.model, effort: worker.effort ?? undefined, mode: worker.mode });
    if (run.kind === "jarvis") {
      run.addItem({
        k: "delegation",
        id: `del-${worker.id}`,
        t: Date.now(),
        runId: worker.id,
        projectId: it.projectId,
        project: it.project,
        title: worker.title,
        role: worker.role ?? "work",
        model: worker.model,
        ...(it.requested && it.requested !== worker.model ? { requested: it.requested } : {}),
        ...(worker.effort ? { effort: worker.effort } : {}),
        ...(worker.on.length ? { on: [...worker.on] } : {}),
        state: worker.status === "queued" ? "queued" : "running",
      });
    }
    talk.carry.push(`Владелец запустил сессию «${it.title}» по твоему предложению (запуск #/r/${worker.id})`);
    return worker;
  }

  decide(runId: string, itemId: string, d: Decision, from?: From) {
    const run = this.get(runId);
    run.decide(itemId, d, from);
    this.leadOf(run)?.ownerActed();
    if (run.kind === "worker" && run.parentRunId && run.status === "working") {
      this.updateDelegation(run, "running");
    }
  }

  /** Владелец отозвал разрешение «до конца запуска» на странице запуска. */
  revokeGrant(runId: string, tool: string) {
    const run = this.get(runId);
    run.revokeGrant(tool);
    this.leadOf(run)?.ownerActed();
  }

  /** Остановить запуск (кнопкой в панели или инструментом Джарвиса): карточка в чате перестаёт показывать его работающим или стоящим в очереди. */
  stopRun(runId: string) {
    const run = this.get(runId);
    run.job?.stop();
    // Остановка гасит всё дерево процессов запуска, вместе с отпущенным исполнителем (core/resources.ts)
    this.res?.stopping(run.id);
    run.halt();
    if (run.kind !== "worker") return void this.leadOf(run)?.stopped(run);
    // Остановленный не просыпается сам: его будильник снимается вместе с запуском
    this.alarms.dropRun(run.id, "запуск остановлен");
    // Ответы на лист остановленного исполнителя подняли бы его снова: лист закрывается вместе с запуском
    for (const it of run.items) if (it.k === "survey" && it.state === "open") this.closeSheet(run, it, "запуск остановлен");
    this.updateDelegation(run, "stopped");
  }

  /**
   * Сообщение исполнителю. Идущему ходу оно дописывается следующим; свободный или остановленный исполнитель идёт через
   * hold и pumpQueue: стартует сразу, если его не держит исчерпанный лимит подписки или исполнитель другого ведущего в
   * той же папке (waitWords). Так продолжение остановленного не обходит ни лимит, ни чужие правки.
   */
  sendWorker(w: Run, textInput: string, files: string[] = [], alsoShown: string[] = [], shown?: string, origin: "owner" | "lead" | "system" = "lead", instruction = textInput, turn?: TurnSettings) {
    this.refuseMessage(w);
    const was = w.status;
    if (origin === "lead") this.refuseTurn(w, w.model, turn);
    if (w.job && (turn?.speed || turn?.effort)) throw fail("В долгой работе уровень и скорость закреплены", 409);
    this.admitMessage(w, textInput, origin, turn?.speed);
    // Слово режима — только в том, что владелец набрал сам: у кнопок и ответов на лист текст пишет ядро (shown)
    // и пока он не снял режим с этого хода меткой у поля
    const word = origin === "owner" && shown === undefined && turn?.word !== false && !w.job ? this.wordTurn(w, instruction) : undefined;
    if (word) turn = { ...turn, ...word };
    // Чьи слова услышит модель: в ленте показано другое (shown), ядро приписало к словам владельца (instruction) пути
    // файлов или требования — текст набрал не владелец
    let by: Author = origin === "owner" && (shown !== undefined || instruction !== textInput) ? "composed" : origin;
    if (w.restartCut === "run" && w.taskState) {
      // Поправка могла сохраниться уже после последнего шага провайдера.
      // В отличие от held, следа у него в сессии тогда ещё нет.
      const prior = requirementsText(w.taskState, true);
      if (!prior) throw fail("Не восстановлены требования. Уточни задачу перед продолжением.", 409);
      shown ??= textInput;
      textInput = `${CONFLICT_NOTE}\n${prior}\n\n${textInput}`;
      if (by === "owner") by = "composed";
    }
    w.job?.message();
    if (origin !== "system") this.recordTask(w, amendTask(taskOf(w), instruction, origin, files, alsoShown));
    if (origin === "owner") w.meter.intervene();
    // Исполнителю написали — оборванный перезапуском ход продолжен этим сообщением, карточка его больше не предлагает
    w.restartCut = null;
    // Сообщение раньше его будильника будит сейчас: будильник снят, отложенный текст хода уйдёт в следующий отчёт
    if (this.alarms.dropRun(w.id, "исполнителю написали раньше срока")) w.doing = null;
    if (w.isActive && !w.retryPending) w.send(by, textInput, files, alsoShown, shown, undefined, turn);
    else {
      w.hold(by, textInput, files, alsoShown, shown, turn);
      this.pumpQueue();
    }
    // Ждущему другого исполнителя причину пишет noteHolds; здесь — ожидание сброса лимита, один раз при переходе
    if (was !== "queued" && w.status === "queued" && !this.holderOf(w)) {
      const why = this.waitWords(w, null);
      if (why) w.note(`Ещё не стартовал: ${why}`, "plain");
    }
    this.updateDelegation(w, w.status === "queued" ? "queued" : "running");
  }

  /** Только для панели владельца. Подтверждение после сверки не вызывает модель. */
  resolveReport(runId: string, reportId: string, attempt: string) {
    const run = this.get(runId);
    const lead = run.kind === "jarvis" && this.leadOf(run);
    if (!lead || !reportId || !attempt) throw fail("Не указан отчёт ведущего", 400);
    lead.resolveReport(run, reportId, attempt);
  }

  /** Сообщение владельца в рабочую сессию со страницы запуска. Что блоком не встроить, ядро кладёт копией в проект. */
  sendRun(runId: string, textInput: string, attachments?: string[], turn?: TurnSettings): Run {
    const run = this.get(runId);
    if (run.action.compacting) throw fail("Дождись конца сжатия", 409);
    checkSlash(textInput);
    const ids = this.checked(attachments);
    if (run.kind === "worker") {
      // До копии вложений в проект и сброса цепочки: отказ ничего не меняет
      this.refuseMessage(run);
      this.refuseTurn(run, run.model, turn);
      const problem = this.documentProblem(run.model, ids, run.role);
      if (problem) throw fail(problem, 400);
      const hand = this.handOver(run.cwd, run.id, run.role, ids, []);
      this.leadOf(run)?.ownerActed();
      // Обычная реплика владельца кончает задачу опроса исполнителя: следующий лист — новая задача, «Остальное реши сам» снято
      const last = surveyChain(run.items)?.last;
      if (last?.state === "answered" && !last.ownerSpoke) run.addItem({ ...last, ownerSpoke: true });
      this.sendWorker(run, [textInput, hand.note].filter(Boolean).join("\n\n"), hand.embed, hand.copied, undefined, "owner", textInput, turn);
    } else {
      turn = dialOf(turn);
      // Разговор закрытого помощника не поднимается: 404, как у /api/leads/:id/send
      const lead = this.ownerOf(run);
      this.refuseLost();
      // В текущий разговор ведущего — через шлюз автопересменки; прошлый разговор владелец будит сам (панель переспросит).
      // Прошлый запуск с той же сессией, что у текущего (после «Вернуть прошлый разговор»), не поднимается вторым
      // процессом на одной сессии: реплика уходит в текущий.
      const cur = lead.current();
      const here = run.id === lead.runId;
      const same = !here && !!run.sessionId && cur?.sessionId === run.sessionId;
      const viaLead = (here || same) && (lead.waitingReports > 0 || lead.handingOff);
      // Вложение меряется программой того, кто его получит. По маршруту вкладки идёт только реплика через ведущего и та,
      // что начнёт новый разговор; остальное остаётся в самом разговоре, куда бы маршрут ни вёл
      const model = viaLead || (here && lead.handoffNext) ? this.nextModel(lead) : (same ? cur! : run).model;
      this.refuseFiles(model, ids);
      this.refuseTurn(same ? cur! : run, model, turn);
      lead.ownerActed();
      if (viaLead) return lead.toOwner(textInput, ids, undefined, false, turn);
      const to = same ? cur! : ((here ? lead.handoffIfDue() : null) ?? run);
      lead.readLetters(to);
      to.send("owner", textInput, ids, [], undefined, undefined, turn);
      return to;
    }
    return run;
  }

  /** Клик владельца по кнопке быстрого действия (k: "actions"), предложенной Джарвисом. */
  pickAction(runId: string, itemId: string, index: number): SuggestedAction {
    const run = this.get(runId);
    const it = run.items.find((x) => x.id === itemId);
    if (!it || it.k !== "actions") throw fail("Блок действий не найден", 400);
    const act = it.items[index];
    if (!act) throw fail("Действие не найдено", 400);
    // Кнопка в ленте помощника отвечает помощнику: «Продолжить» под его заметкой не будит Джарвиса
    const lead = act.reply ? this.ownerOf(run) : this.leadOf(run);
    if (act.reply) this.refuseLost(); // отказ — до отметки: кнопку нажмут ещё раз, когда папка вернётся
    run.addItem({ ...it, picked: index });
    lead?.ownerActed();
    // Реплику кнопки писала модель: видна она как есть, но словами владельца не помечается
    if (act.reply && lead) this.sendLead(lead.id, act.reply, undefined, act.reply);
    return act;
  }

  /** Джарвис занят: идёт ход или висит карточка решения. */
  jarvisBusy(): boolean {
    return this.leads.senior.busy();
  }

  /**
   * Модель утреннего обхода: роль обхода, но не старшая, а у порога лимита её программы — лёгкая той же программы
   * (RoleDesk.launch). main.ts смотрит исчерпанный лимит по этой же модели.
   */
  morningModel(): string {
    // В сохранённых настройках может остаться отключённая программа. morningWait покажет причину ожидания.
    return this.catalog.modelFor(this.roles.launch("morning") ?? "");
  }

  /**
   * Утренний обход — отдельный короткий процесс, который НЕ убивает текущий разговор Джарвиса:
   * перечитывать вчерашний длинный диалог каждое утро дорого, но сводка аккуратно вставляется
   * прямо в главный разговор владельца. При высоком лимите идёт на лёгкой модели.
   */
  /**
   * Обход по расписанию со свежим индексом: страницы пересобирает код до старта, модель на это шаг не тратит. Ядро
   * собирает страницы по изменениям в проектах, а «зависло» в индексе считается от сегодняшней даты — к утру без событий
   * он устаревает. Сборка упала — обход идёт с тем индексом, что есть.
   */
  async morningStart(prompt: string, onDone: (ok: boolean) => void): Promise<void> {
    try {
      await this.d.buildPages();
    } catch (e) {
      console.error("[morning] страницы не пересобраны:", (e as Error).message);
    }
    this.morningPass(prompt, onDone);
  }

  morningPass(prompt: string, onDone: (ok: boolean) => void) {
    const model = this.morningModel();
    if (this.morningWait() || this.limitBlocked(model)) return onDone(false);
    const label = `Утренний обход ${new Date().toLocaleDateString("ru-RU", { day: "numeric", month: "long" })}`;
    let finished = false;
    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      morningRun.stop();
      onDone(ok);
    };
    const parts = this.leadParts(this.leads.senior, model, true, () => morningRun);
    const morningRun: Run = new Run(
      {
        kind: "jarvis",
        title: label,
        cwd: paths.memory,
        projectId: projectIdFor(paths.code),
        model,
        effort: this.roles.effort("morning", model),
        mode: "default",
        maxTurns: MORNING_TURNS,
        toolPolicy: parts.policy,
        options: {
          settingSources: ["project"],
          settings: { claudeMdExcludes: LEAD_MD_EXCLUDES },
          skills: [],
          strictMcpConfig: true,
          persistSession: false,
          mcpServers: { jarvis: parts.server },
          tools: ["Read", "Write", "Edit", "Glob", "Grep", "WebSearch", "WebFetch"],
          systemPrompt: { type: "preset", preset: "claude_code", append: parts.note, snapshot: false },
        },
      },
      {
        query: this.engines.query,
        emit: () => undefined, // не светим временный процесс в списке запусков
        onQuota: (signal, model) => this.onQuota(signal, model),
        guardPct: (model) => this.guardPctOf(this.engines.idOf(model)),
        program: (model) => this.engines.of(model)?.engine.title ?? null,
        onError: () => finish(false),
      },
    );
    morningRun.admissionCheck = (pct) => this.autonomousProblem(morningRun, pct);
    morningRun.afterTurn = () => {
      // Оборванный ход (лимит ходов, сбой запроса к модели) — не обход: он не засчитывается, ядро попробует позже.
      // Ход без сводки — тоже: показать владельцу нечего
      const summary = morningRun.lastReplyText(2500);
      const ok = morningRun.status !== "error" && !morningRun.turnCut && !!summary;
      if (ok) {
        const main = this.jarvis();
        main.note(label, "lime");
        main.addItem({ k: "text", id: randomUUID(), t: Date.now(), text: summary, streaming: false, inserted: true });
        main.carry.push(`${label} уже выполнен и показан владельцу. Краткая сводка:\n${summary.slice(0, 700)}`);
        this.emitRuns();
      }
      finish(ok);
    };
    // Утренний обход — обычно первый ход дня: уборка памяти кодом, просьба о «Сейчас» — в его же сообщении
    const ask = this.tidy.dailyTidy(this.leads.senior);
    morningRun.sendSystem(ask ? `${prompt}\n\n${ask}` : prompt);
  }

  // ---------- хранение ----------

  /** Восстановить прошлые запуски для просмотра; Джарвис продолжит разговор через resume. */
  load() {
    if (this.d.persist === false) return;
    // Журналы — во всех папках раскладки (journalDirs в core/paths.ts): разговоры помощников лежат отдельно. Выжимки — рядом с
    // папкой, а не в ней: ядро прежней версии приняло бы их за журнал
    const { saved, bad } = readDigests(journalDirs(), path.join(paths.data, "runs-digest.json"));
    this.badJournals.push(...bad);
    this.restoreAll(saved);
    if (this.badJournals.length) this.d.onProblems?.();
  }

  /** Что владельцу нужно знать о журналах запусков, словами: битые пропущены при старте, новые не пишутся. */
  problems(): string[] {
    const out: string[] = [];
    const bad = this.badJournals;
    if (bad.length)
      out.push(`Не прочитан журнал запуска: ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? ` и ещё ${bad.length - 3}` : ""}. Файл повреждён и оставлен на месте, этого запуска в списке нет; сам разговор — в истории сессий`);
    const stuck = [...this.runs.values()].filter((r) => r.saveTrouble);
    if (stuck.length)
      out.push(`Журналы запусков не пишутся (${[...new Set(stuck.map((r) => r.saveTrouble))].join(", ")}): ${stuck.slice(0, 3).map((r) => `«${r.title}»`).join(", ")}${stuck.length > 3 ? ` и ещё ${stuck.length - 3}` : ""}. Освободи место на диске или проверь права на папку данных Jarvis: после перезапуска ядра свежее в этих лентах пропадёт`);
    return out;
  }

  /**
   * Выгрузить из памяти давно законченных исполнителей: ленты копятся, пока ядро живёт. Журнал остаётся на диске, и get
   * поднимает его по первому обращению. Остаются свежие (сутки или KEEP_RUNS последних) и все, кого ещё ждут.
   */
  unload(now = Date.now()): number {
    if (this.d.persist === false || this.closing) return 0;
    const done = [...this.runs.values()].filter((r) => r.kind === "worker" && !this.reopened.has(r.id)).sort((a, b) => b.updatedAt - a.updatedAt).slice(KEEP_RUNS);
    let n = 0;
    // Свежие последними: сессию, которую вели несколько запусков, awaySessions отдаёт последнему
    for (const r of done.reverse()) {
      if ((r.job && r.job.data.phase !== "finished") || now - r.updatedAt < KEEP_MS || r.isAlive || r.isActive || r.status === "queued" || r.waitsSomething || this.alarms.ofRun(r.id) || this.leadOf(r)?.hasPendingReport(r.id)) continue;
      r.save();
      if (r.saveTrouble) continue;
      const v = r.view();
      this.archivedStats.push({ runId: r.id, taskId: v.taskId, requirementVersion: v.requirementVersion, workStats: v.workStats });
      clearTimeout(this.saves.get(r)?.timer);
      this.saves.delete(r);
      this.runs.delete(r.id);
      this.rememberDir({ ...v, cleanupReady: r.cleanupReady });
      this.reportedRev.delete(r.id);
      this.away(v);
      n++;
    }
    return n;
  }

  /** Прошлый разговор открытого ведущего, которого в памяти нет: журнал с диска. Текущим он от этого не становится. */
  private talkFromDisk(id: string): Run | null {
    if (this.d.persist === false || !/^[\w-]{1,64}$/.test(id)) return null;
    for (const dir of journalDirs()) {
      const saved = readJournal(path.join(dir, `${id}.json`));
      if (saved?.view.kind !== "jarvis" || saved.view.id !== id) continue;
      const run = this.restore(saved, true);
      if (run) this.emitRuns();
      return run;
    }
    return null;
  }

  /** Законченный исполнитель, которого в памяти уже нет: журнал с диска. */
  private fromDisk(id: string): Run | null {
    if (this.d.persist === false || !/^[\w-]{1,64}$/.test(id)) return null;
    const saved = readJournal(path.join(journalDir(false), `${id}.json`));
    if (!saved || saved.view.kind !== "worker" || saved.view.id !== id) return null;
    const run = this.restore(saved);
    if (run && saved.view.long && this.longLevel(run.model, saved.view.effort)) this.watchLong(run, saved.view.long, true);
    if (!run) return null;
    this.archivedStats = this.archivedStats.filter((x) => x.runId !== id);
    this.awayTasks.delete(id);
    this.reopened.add(id);
    this.emitRuns();
    return run;
  }

  /**
   * Вернуть в память 30 самых свежих журналов и последний разговор каждого открытого ведущего, даже если он старше. Сверх
   * того — исполнителей, которых ещё ждут: со взведённым будильником, с открытым листом опроса, оборванных перезапуском.
   * Текущим у ведущего становится его разговор, начатый или возвращённый последним, а не обновлённый последним: прошлый после
   * пересменки ещё обновляют карточки его исполнителей. Разговоры закрытых помощников остаются в истории сессий.
   * Процессы не запускаются. Завершённые ходы сохраняют итог, прерванные ждут решения владельца. saved — выжимки: целиком читаются только выбранные.
   */
  restoreAll(saved: (SavedRun | Digest)[]) {
    for (const s of saved) this.rememberDir(s.view);
    const leadOf = (s: SavedRun | Digest) => s.view.lead ?? SENIOR;
    const pick = new Set([...saved].sort((a, b) => b.view.updatedAt - a.view.updatedAt).slice(0, 30));
    for (const s of saved) if (s.view.long && s.view.long.phase !== "finished") pick.add(s);
    for (const lead of this.leads.list()) {
      const latest = saved.filter((s) => s.view.kind === "jarvis" && leadOf(s) === lead.id).sort((a, b) => talkAt(b.view) - talkAt(a.view))[0];
      if (latest) pick.add(latest);
    }
    const now = Date.now();
    const cut = ({ view, restartCut }: SavedRun | Digest) =>
      now - view.updatedAt < RESUME_FRESH_MS && (restartCut === "run" || restartCut === "wait" || ["working", "waiting", "queued"].includes(view.status));
    for (const s of saved)
      if (s.view.kind === "worker" && s.view.parentRunId && (this.alarms.ofRun(s.view.id) || cut(s) || s.items.some((x) => x.k === "survey" && x.state === "open"))) pick.add(s);
    const recent: SavedRun[] = [];
    for (const s of pick) {
      const full = whole(s);
      if (full) recent.push(full);
      // Выжимка свежая, а сам журнал уже не читается: без строки владельцу запуск пропал бы молча
      else if ("file" in s) this.badJournals.push(path.basename(s.file));
    }
    // В памяти остаются только нужные числовые итоги старых запусков этих задач, без лент и подсказок.
    const activeTasks = new Set(recent.map(s => s.view.taskId).filter(Boolean));
    const knownRuns = new Set(recent.map(s => s.view.id));
    this.archivedStats = [];
    for (const { view, meter } of saved) {
      if (view.role === "review" && view.checksResult) {
        const key = view.checksResult.runId + "/" + view.checksResult.resultId;
        if ((this.priorChecks.get(key)?.createdAt ?? -1) < view.createdAt)
          this.priorChecks.set(key, { id: view.id, createdAt: view.createdAt });
      }
      if (!view.taskId || !activeTasks.has(view.taskId) || knownRuns.has(view.id) || view.kind !== "worker") continue;
      knownRuns.add(view.id);
      const old = new TaskMeter();
      old.restore(meter);
      this.archivedStats.push({ runId: view.id, taskId: view.taskId, requirementVersion: view.requirementVersion, workStats: old.view() });
    }
    const isJarvis = (s: SavedRun) => Number(s.view.kind === "jarvis");
    const back: Run[] = [];
    for (const s of recent.sort((a, b) => isJarvis(a) - isJarvis(b) || talkAt(a.view) - talkAt(b.view))) {
      const r = this.restore(s);
      if (r) back.push(r);
    }
    for (const { view } of [...saved].sort((a, b) => a.view.updatedAt - b.view.updatedAt))
      if (this.runs.has(view.id)) continue;
      else if (view.kind === "worker") this.away(view);
      // Прошлый разговор ведущего: страница его сессии ведёт в запуск, откуда разговор можно вернуть
      else if (view.sessionId && this.leads.byId(view.lead ?? SENIOR)?.closed === false) this.awaySessions.set(view.sessionId, view.id);
    this.offerResume(back);
    // Очередь перезапуск не переживает: без владельца ядро модель не зовёт. Ведущий узнаёт об этом с первой репликой.
    const lost = recent.filter((s) => !s.view.long && s.view.kind === "worker" && s.view.parentRunId && s.view.status === "queued" && typeof s.held === "string");
    // Начатый ход (в том числе ждавший в очереди после паузы) — оборван, а не «не стартовал». При штатном выключении
    // признак уже в журнале, и строку ведущему положил Lead.shutdown; здесь — после падения ядра
    const marked = new Set(saved.filter((s) => s.restartCut).map((s) => s.view.id));
    const longIds = new Set(recent.filter(s => s.view.long).map(s => s.view.id));
    const cutOff = back.filter((r) => !longIds.has(r.id) && r.restartCut === "run" && !marked.has(r.id));
    for (const lead of this.leads.list()) {
      lead.lostWork(cutOff.filter((r) => r.lead === lead.id));
      lead.lostQueue(lost.filter((s) => leadOf(s) === lead.id).map((s) => ({ id: s.view.id, title: s.view.title })));
    }
    // Отчёты из ящика (core/outbox.ts) — их ведущим: хода не начинают, уходят с первым сообщением владельца. Отчёт закрытого
    // или пропавшего помощника снимается
    // Журнал мог сохраниться до последней квитанции. Сверяем ID отчёта, попытку, разговор и элемент.
    for (const receipt of this.outbox.recent()) {
      const run = this.runs.get(receipt.run);
      const item = run?.items.find((it) => it.id === receipt.item);
      if (run && item?.k === "report" && item.attempt === receipt.attempt && item.reportId === receipt.id && item.delivery !== receipt.state)
        run.addItem({ ...item, delivery: receipt.state });
    }
    const boxed = this.outbox.all();
    for (const lead of this.leads.list()) lead.restoreReports(boxed.filter((b) => b.lead === lead.id).map((b) => ({ ...b.report })));
    // Исполнители поднимаются до ведущих. Теперь на месте и карточка, и ящик отчётов.
    for (const { view } of recent) {
      const r = this.runs.get(view.id);
      if (r && view.long && view.kind === "worker" && this.longLevel(view.model, view.effort))
        this.watchLong(r, view.long, true);
    }
    const known = new Set(this.leads.list().map((l) => l.id));
    this.outbox.drop(boxed.filter((b) => !known.has(b.lead)).map((b) => b.report.id));
    // Ход, который разбирал отправленные пункты, перезапуск оборвал: пункты не разобраны, а не «ждут» вечно
    const file = this.tasksFile();
    if (file) tasks.settleSent(file, null, true);
    // Файл помощников повреждён (Leads.problem): владелец видит это в разговоре Джарвиса, а не по пропавшим вкладкам
    if (this.leads.problem) this.leads.senior.current()?.note(this.leads.problem, "coral");
    if (this.outbox.problem) this.leads.senior.conversation().note(this.outbox.problem, "coral");
    if (this.alarms.problem) this.leads.senior.current()?.note(this.alarms.problem, "coral");
    // Будильники переживают перезапуск и срабатывают сами (решение владельца 13.12): истёкшие закрываются, просроченные
    // по времени ложатся ведущему без хода — уйдут с первой репликой владельца
    this.alarms.start();
  }

  /**
   * Один сохранённый запуск: статус завершённого хода сохраняется независимо от жизни процесса. Разговор закрытого помощника
   * не поднимается. aside — прошлый разговор ведущего рядом с нынешним: текущий остаётся прежним.
   */
  private restore({ attachmentIds, taskState, meter, review, view, items, carry, held, heldFiles, heldTurnSet, deep, media, turnCut, restartCut, softStop, unread, rev, init }: SavedRun, aside = false): Run | null {
    const role = view.role ?? null;
    const parentRunId = view.parentRunId ?? null;
    const lead = this.leads.byId(view.lead ?? SENIOR);
    if (view.kind === "jarvis" && (!lead || lead.closed)) return null;
    // Сессию выдала другая программа, чем у вкладки сейчас: разговор поднимается своей моделью, перенос — перед ходом
    const own = view.kind === "jarvis" && this.programMove(this.leadModel(lead!), view.model) ? view.model : undefined;
    const run: Run =
      view.kind === "jarvis"
        ? aside
          ? this.openLead(lead!, view.sessionId ?? undefined, view.id, own)
          : lead!.newRun(view.sessionId ?? undefined, view.id, own)
        : new Run(
            {
              kind: "worker",
              title: view.title,
              cwd: view.cwd,
              projectId: view.projectId,
              parentRunId,
              // в журналах до 2026-11-30 поля lead нет: такой запуск — Джарвиса
              lead: view.lead ?? SENIOR,
              role,
              model: view.model as Model,
              writeFiles: view.writeFiles,
              checksResult: view.checksResult,
              modelVersion: view.modelVersion,
              // в журналах до 2026-11-22 уровня нет; годен ли он модели сейчас, сверяет подъём процесса (Run.start)
              effort: validEffort(view.effort) ? view.effort : null,
              on: cleanSwitches(view.on),
              mode: view.mode,
              // план по поручению ведущего возвращается ему отчётом и после перезапуска, а не карточкой владельцу
              planAuto: role === "plan" && (init as { planAuto?: unknown } | null | undefined)?.planAuto === true,
              resume: view.sessionId ?? undefined,
              // нет своей сессии (ядро остановили до первого хода) — следующий подъём снова начнёт с копии исходной
              origin: validOrigin(view.origin),
              // в журналах до 2026-11-23 поля browser нет
              ...this.workerInit({ long: !!view.long, title: view.title, projectId: view.projectId, parentRunId, lead: view.lead ?? SENIOR, role, browser: view.browser === true, model: view.model, self: () => run, cwd: view.cwd, ...(view.own === true ? { own: true } : {}), ...(Array.isArray(view.mcp) ? { named: view.mcp.filter((x) => typeof x === "string") } : {}) }),
            },
            this.deps(),
            view.id,
          );
    // Отчёты, которые ведущий не получил (ждали остальных или занятого ведущего), возвращает ящик (restoreAll); пометку
    // ожидания в ленте снимает expire
    run.taskState = view.kind === "worker" ? restoreTaskState(taskState, view) : null;
    if (Array.isArray(attachmentIds))
      for (const id of attachmentIds) if (typeof id === "string" && /^[a-f0-9]{16}$/.test(id)) run.attachmentIds.add(id);
    for (const item of items) {
      if (item.k === "user" && Array.isArray(item.files)) for (const f of item.files) if (f?.id) run.attachmentIds.add(f.id);
      if (item.k === "draft" && item.patch?.id) run.attachmentIds.add(item.patch.id);
    }
    run.meter.restore(meter);
    run.review.restore(review);
    if (view.status === "error" && view.kind === "worker" && typeof view.error === "string") run.error = view.error;
    run.revive({
      items: expire(items),
      carry: Array.isArray(carry) ? carry : [],
      held: typeof held === "string" ? held : null,
      heldFiles: Array.isArray(heldFiles) ? heldFiles.filter((x) => typeof x === "string") : [],
      media: typeof media === "number" ? media : 0,
      status: view.kind === "jarvis" ? "idle" : view.status === "idle" || view.status === "error" ? view.status : "stopped",
      createdAt: view.createdAt,
      returnedAt: typeof view.returnedAt === "number" ? view.returnedAt : null,
      updatedAt: view.updatedAt,
      ctx: view.ctx,
      window: typeof view.ctxWindow === "number" ? view.ctxWindow : null,
      output: view.output,
      // в журналах до 2026-12-03 признака нет; форма проверяется — журнал читается с диска
      turnCut: turnCut && typeof turnCut === "object" && typeof (turnCut as { why?: unknown }).why === "string" ? (turnCut as TurnCut) : null,
      // счёт консультаций старшей модели переживает перезапуск ядра (в журналах до 2026-12-06 поля нет)
      consults: view.consults,
      appliedEffort: view.appliedEffort,
      // мягкая остановка переживает перезапуск: по ней будильник держит отчёт и ядро не продолжает исполнителя само
      softStop,
      unread,
      rev,
      heldTurnSet,
      deep,
      // Штатное выключение пишет признак само; после падения ядра его нет — оборван тот, кто в журнале ещё шёл или ждал старта
      restartCut:
        view.kind !== "worker" || !parentRunId || run.taskState?.incomplete
          ? null
          : restartCut === "run" || restartCut === "wait"
            ? restartCut
            : view.status === "working" || view.status === "waiting"
              ? "run"
              : view.status === "queued"
                ? typeof held === "string" ? "wait" : "run"
                : null,
    });
    if (run.taskState?.incomplete && !run.items.some((x) => x.k === "note" && x.text === MISSING_NOTE)) run.note(MISSING_NOTE, "amber");
    this.runs.set(view.id, run);
    return run;
  }

  /**
   * Пункт после перезапуска: исполнители, чей ход оборвал перезапуск ядра (restartCut), — одной карточкой «Продолжить
   * оборванные (N)» в текущем разговоре Джарвиса. Ядро само ничего не запускает: продолжение — по клику владельца
   * (resumeCut). Старше RESUME_FRESH_MS не предлагаются: такой ход давно не ждёт продолжения. Прошлая открытая карточка
   * истекает — новая собирает всех заново.
   */
  private offerResume(back: Run[]) {
    const now = Date.now();
    const cut = back.filter((r) => r.restartCut && now - r.updatedAt < RESUME_FRESH_MS && !this.leads.byId(r.lead)?.closed);
    const cur = this.leads.senior.current();
    if (!cur) return;
    for (const it of cur.items) if (it.k === "resume" && it.state === "open") cur.addItem({ ...it, state: "expired" });
    if (!cut.length) return;
    cur.addItem({
      k: "resume",
      id: randomUUID(),
      t: now,
      runs: cut.map((r) => ({ id: r.id, title: r.title, lead: this.leads.byId(r.lead)?.name ?? r.lead, ...(r.restartCut === "wait" ? { wait: true } : {}) })),
      state: "open",
    });
  }

  /**
   * Клик «Продолжить оборванные»: каждому — записка о перезапуске через sendWorker (hold и pumpQueue). Старт идёт волнами:
   * pumpQueue бронирует память под каждого стартовавшего (core/resources.ts), остальные ждут следующего тика. Исполнитель,
   * которого уже продолжили сообщением или новым запуском или чей помощник закрыт, пропускается. Кому ядро отказало
   * (программа выключена), остаётся на открытой карточке с причиной в ленте: после её устранения клик повторяют.
   */
  resumeCut(itemId: string): { started: number; skipped: number } {
    const cur = this.leads.senior.current();
    const it = cur?.items.find((x) => x.id === itemId);
    if (!cur || !it || it.k !== "resume") throw fail("Карточка продолжения не найдена: обнови страницу", 404);
    if (it.state !== "open") throw fail("Карточка уже закрыта", 409);
    this.leads.senior.ownerActed();
    let started = 0;
    let skipped = 0;
    const left: typeof it.runs = [];
    for (const x of it.runs) {
      const w = this.seek(x.id);
      const cut = w?.restartCut;
      const lead = w && this.leadOf(w);
      if (!w || !cut || w.isActive || !lead || lead.closed || this.newerTaskRun(w)) {
        skipped++;
        continue;
      }
      try {
        this.leadOf(w)?.ownerActed();
        if (w.job) w.job.resume(); else this.sendWorker(w, cut === "wait" ? RESUME_WAIT : RESUME_RUN, [], [], undefined, "system");
        started++;
      } catch (e) {
        left.push(x);
        cur.note(`Не продолжен «${x.title}» (#/r/${x.id}): ${(e as Error).message}`, "amber");
      }
    }
    cur.addItem({ ...it, ...(left.length ? { runs: left } : { state: "done" as const }), started: (it.started ?? 0) + started });
    return { started, skipped: skipped + left.length };
  }

  /**
   * Штатное выключение. Сначала закрываем ожидание старта и отчёты: остановка запусков будит pumpQueue, и без этого
   * ядро на выходе поднимало бы ждущих старта. Что прервано и какие отчёты Джарвис ещё не видел, кладём
   * ему в carry — он сохраняется в журнале и придёт с первой репликой после перезапуска.
   */
  shutdown() {
    this.closing = true;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    // Каждому ведущему — его прерванные исполнители и неразобранные отчёты
    for (const lead of this.leads.all()) lead.shutdown();
    for (const r of this.runs.values()) {
      r.job?.close();
      // Оборванный ход исполнителя — в журнал: после перезапуска его предложит продолжить карточка (offerResume)
      if (r.kind === "worker" && r.parentRunId) r.restartCut = r.isActive || r.turnHeld ? "run" : r.status === "queued" ? "wait" : r.restartCut;
      if (r.isActive) r.halt();
      // Ожидание старта кончается здесь: время, набежавшее с постановки в очередь, — в счётчик журнала
      r.meter.transition(r.status);
      if (this.d.persist !== false) r.save();
    }
    // Деревья процессов в файл учёта: их хвосты добьёт следующая жизнь ядра (тик сюда уже не дойдёт)
    this.res?.save();
  }
}

type SurveyItem = Extract<RunItem, { k: "survey" }>;
type SpecItem = Extract<RunItem, { k: "spec" }>;

/** Задача называет проект: его имя или имя папки — отдельным словом, без учёта регистра. */
function namesProject(task: string, p: Project): boolean {
  const low = task.toLowerCase();
  return [p.name, p.path ? path.basename(p.path) : ""].filter((n) => n.length >= 2).some((n) => {
    const i = low.indexOf(n.toLowerCase());
    return i !== -1 && !/[\p{L}\p{N}_]/u.test(low[i - 1] ?? "") && !/[\p{L}\p{N}_]/u.test(low[i + n.length] ?? "");
  });
}

/**
 * Свободные опросы разговора: цепочки с отвеченными листами, по которым ТЗ ещё не собрано и листы которых не приехали
 * пересменкой. К ТЗ приложатся ответы только такой цепочки.
 */
function freeChains(items: RunItem[]): { chain: string; sheets: SurveyItem[] }[] {
  const byChain = new Map<string, SurveyItem[]>();
  for (const x of items) if (x.k === "survey") byChain.set(x.chain ?? x.id, [...(byChain.get(x.chain ?? x.id) ?? []), x]);
  const specced = new Set(items.flatMap((x) => (x.k === "spec" && x.chain ? [x.chain] : [])));
  return [...byChain].filter(([chain, sheets]) => !specced.has(chain) && !sheets.some((s) => s.carried) && sheets.some((s) => s.state === "answered")).map(([chain, sheets]) => ({ chain, sheets }));
}

/**
 * Задача опроса: последний лист разговора и листы той же цепочки (chain — id первого листа; у старых листов цепочки нет,
 * каждый — своя задача). specced — по задаче уже собрано мини-ТЗ. null — листов в разговоре нет.
 */
export function surveyChain(items: RunItem[]): { chain: string; last: SurveyItem; sheets: SurveyItem[]; specced: boolean } | null {
  const last = items.findLast((x): x is SurveyItem => x.k === "survey");
  if (!last) return null;
  const chain = last.chain ?? last.id;
  return {
    chain,
    last,
    sheets: items.filter((x): x is SurveyItem => x.k === "survey" && (x.chain ?? x.id) === chain),
    specced: items.some((x) => x.k === "spec" && x.chain === chain),
  };
}

/** Начало письма Джарвису о тревоге памяти: по нему ядро находит непрочитанное письмо и заменяет его. */
const ALARM_LETTER = "Тревога ядра: на машине владельца мало памяти";
/** Убрать из carry непрочитанные письма о тревоге памяти. Вернёт, было ли что убирать. */
function dropAlarmLetters(carry: string[]): boolean {
  let n = 0;
  for (let i = carry.length - 1; i >= 0; i--) if (carry[i]!.startsWith(ALARM_LETTER)) (carry.splice(i, 1), n++);
  return n > 0;
}
/** Время замера словами «14:41» — по часам машины владельца. */
const clock = (t = Date.now()) => new Date(t).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });

const normTask = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.!…]+$/, "");

/** С какого времени разговор ведущего текущий: начат или возвращён владельцем. */
const talkAt = (v: RunView) => v.returnedAt ?? v.createdAt;

function expire(items: RunItem[]): RunItem[] {
  return items.map((it) => {
    if ((it.k === "permission" || it.k === "ask" || it.k === "plan") && it.state === "open") return { ...it, state: "expired" } as RunItem;
    // Утверждённый план, который ждал свободной папки: процесса после перезапуска нет, ответа на ExitPlanMode он не получит
    if (it.k === "plan" && it.held) {
      const { held: _gone, ...rest } = it;
      return { ...rest, state: "expired" };
    }
    if (it.k === "delegation" && (it.state === "queued" || it.state === "running" || it.state === "waiting")) return { ...it, state: "stopped" } as RunItem;
    // Готовый черновик перезапуск переживает: он лежит на диске. Оборван только тот, что ещё готовился
    if (it.k === "draft" && it.state === "running") return { ...it, state: "failed", error: "Ядро перезапускалось, пока черновик готовился: вызов оборван. Попроси Джарвиса запросить его заново." } as RunItem;
    // Пачки отчётов после перезапуска нет: отчёт с пометкой «ждёт остальных» уже лежит в carry разговора (restore)
    if (it.k === "report" && it.wait) {
      const { wait: _gone, ...rest } = it;
      return rest;
    }
    return it;
  });
}

/** Изменения запуска копятся до записи журнала столько. */
const SAVE_MS = 1500;
/** Журнал идущего хода пишется не чаще: это потолок того, что из ленты теряет жёсткое падение ядра. */
const LIVE_SAVE_MS = 15_000;
/** Законченные исполнители в памяти ядра: столько последних и все за KEEP_MS; остальные — с диска по обращению. */
const KEEP_RUNS = 60;
const KEEP_MS = 24 * 3600_000;
const UNLOAD_EVERY_MS = 10 * 60e3;

/** Оборванный перезапуском ход предлагается продолжить, если журнал запуска обновлялся не раньше этого. */
const RESUME_FRESH_MS = 24 * 3600_000;
/** Записки исполнителю при продолжении после перезапуска ядра (resumeCut). */
export const RESUME_RUN =
  "Твой ход оборвался перезапуском ядра Jarvis: процесс и его дочерние программы остановлены, незаконченные команды не доработали. Начни с `git status` и проверь, что из начатого записано, потом продолжай задачу.";
export const RESUME_WAIT = "Ядро Jarvis перезапускалось, пока ты ждал старта. Задача — выше: начни её с `git status`.";

/** Предел текста одного сообщения владельца. Длиннее — вложением: панель сама превращает длинную вставку в файл. */
export const MESSAGE_MAX = 20000;

/** Текст сообщения владельца из запроса. Длиннее предела — отказ со словами: раньше хвост молча отрезался. */
export function messageText(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length > MESSAGE_MAX)
    throw fail(`Сообщение ${s.length} знаков, а в поле помещается до ${MESSAGE_MAX}. Вставь длинный текст отдельно — он станет вложением — или приложи его файлом.`, 413);
  return s;
}

export function modeLabel(m: Mode): string {
  return { plan: "сначала план", default: "с подтверждением", acceptEdits: "правки без спроса", auto: "авто" }[m];
}

