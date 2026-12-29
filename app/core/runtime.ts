// Сборка и запуск ядра Jarvis: создать части, держать снимок свежим (история, живые сессии, лимиты, проекты), поднять
// локальный HTTP-сервер на 127.0.0.1. Допуск запросов — core/http.ts, маршруты — core/routes/, что видит панель —
// core/views.ts. Модель не вызывает (кроме ручной пробы лимита).
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { HOST, OWN_PORT, PORT, insideDir, isSelf, memoryNote, paths, placeKey } from "./paths.ts";
import { choices } from "./capabilities.ts";
import { HistoryIndex, sessionTitle, type SessionRecord } from "./history.ts";
import { foldersView, missingPlaces, openProjectFolder, projectDirAt, projectPlaces, setPlaces } from "./folders.ts";
import { sweep } from "./cleanup.ts";
import { buildProjects, projectByKey, projectIdFor, type FolderCache, type Project } from "./projects.ts";
import { every, keepWatch, quietly } from "./background.ts";
import type { HistorySource } from "./history-sources.ts";
import { sweepGeminiCopies } from "./history-gemini.ts";
import { EngineLimitProbe, modelPct, probeLimits, readLimits, recordReadings, refreshUsage, weeklyPct, type Limits } from "./limits.ts";
import { readArsenal, type Arsenal } from "./arsenal.ts";
import { BUILTIN_BROWSER } from "./browser.ts";
import { JARVIS_MCP } from "./mcp.ts";
import { Hub } from "./sse.ts";
import { Control, LEAD_MD_EXCLUDES, type SettingsPatch } from "./control.ts";
import { ALARM_TICK_MS } from "./alarms.ts";
import { claudeTierRef } from "./engines/claude.ts";
import { buildPages } from "./pages.ts";
import { takeNextPanel } from "./panel-build.ts";
import { foreignIndex, seedMemory, standingNotes } from "./memory.ts";
import * as tasks from "./tasks.ts";
import { Briefs } from "./briefs.ts";
import { Vault, claimLock, releaseLock } from "./vault.ts";
import { Attachments, attachmentKey } from "./attachments.ts";
import { Consultants } from "./consult.ts";
import { Drafts } from "./drafts.ts";
import { Changes } from "./changes.ts";
import { ChangesDesk } from "./changes-desk.ts";
import { CONSULTANTS } from "./consultants/index.ts";
import { applySettings, storeSettings } from "./settings-patch.ts";
import { MEM_FLOOR_DEFAULT, Machine, TICK_MS } from "./machine.ts";
import { Actions } from "./actions/index.ts";
import { ContextFiles } from "./context-files.ts";
import { Resources } from "./resources.ts";
import { Updates } from "./updates.ts";
import { MORNING_PROMPT, cleanDomains, loadSettings, localDate, morningDue, type ProjectStatus } from "./schedule.ts";
import { historyView, liveState, machineView, projectSummary, searchSessions, sessionSummary, type LiveView } from "./views.ts";
import { server, type Route } from "./http.ts";
import { Thumbs } from "./thumbs.ts";
import { Viewer } from "./viewer.ts";
import { actionRoutes } from "./routes/actions.ts";
import { attachmentRoutes, voiceRoutes } from "./routes/attachments.ts";
import { keyRoutes } from "./routes/keys.ts";
import { alarmRoutes, leadRoutes } from "./routes/leads.ts";
import { fileRoutes } from "./routes/files.ts";
import { findRoutes } from "./routes/find.ts";
import { Remote } from "./remote/index.ts";
import { remoteRoutes } from "./routes/remote.ts";
import { NewsDesk } from "./news.ts";
import type { RunView } from "./run-types.ts";
import { Push } from "./push.ts";
import { pushRoutes } from "./routes/push.ts";
import { projectRoutes } from "./routes/projects.ts";
import { draftRoutes, runRoutes } from "./routes/runs.ts";
import { changesRoutes } from "./routes/changes.ts";
import { decisionRoutes } from "./routes/decisions.ts";
import { liveRoutes } from "./routes/live.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { systemRoutes } from "./routes/system.ts";
import { taskRoutes } from "./routes/tasks.ts";

/** Окно контекста, пока программа своего не назвала (RunView.ctxWindow): столько вернула проба моделей Claude 2026-11-19. */
const CONTEXT_WINDOW = 1_000_000;
const CORE_DIR = import.meta.dirname;
const BOOT_AT = Date.now();
const MANAGED = process.env.JARVIS_MANAGED === "1";

function latestCoreMtime(): number {
  let max = 0;
  try {
    // вместе с подпапками: консультанты лежат в core/consultants
    for (const f of fs.readdirSync(CORE_DIR, { recursive: true, encoding: "utf8" })) {
      if (!f.endsWith(".ts")) continue;
      const m = fs.statSync(path.join(CORE_DIR, f)).mtimeMs;
      if (m > max) max = m;
    }
  } catch {
    // ignore
  }
  return max;
}
const BOOT_CORE_MTIME = latestCoreMtime();
let coreOutdated = false;
/** Почему ядро поднялось не с настройками владельца; держится до перезапуска: сброшенное владельцу надо проверить. */
let settingsProblem: string | null = null;
let dependencyProblem: string | null = null;
/** Почему папка памяти не та, что в настройках, или не заведена; держится до перезапуска. */
let memoryProblem: string | null = memoryNote;
let missingFolders = "";
/** Журналы запусков, которые не читаются или не пишутся (Control.problems). */
let journalProblems: string[] = [];
function systemInfo() {
  // problems — что владельцу нужно знать о самом ядре, словами: панель показывает их как есть
  const problems = [settingsProblem, dependencyProblem, panelProblem, memoryProblem, foreignIndex() ? `В папке памяти ${paths.memory} лежит INDEX.md, который собрало не ядро. Ядро его не трогает, и Джарвис остаётся без индекса проектов: перенеси или переименуй этот файл` : null, remote.problem, missingFolders ? `Папки проектов нет: ${missingFolders}. Проекты оттуда в списке не показаны, ядро подхватит папку, когда она появится` : null];
  return { pid: process.pid, startedAt: BOOT_AT, managed: MANAGED, coreOutdated, problems: [...problems.filter((x): x is string => !!x), ...journalProblems] };
}
/** Папку проектов могли перенести или отключить: ядро живёт с проектами из остальных и говорит об этом. */
function checkFolders() {
  const gone = missingPlaces().join(", ");
  if (gone === missingFolders) return;
  missingFolders = gone;
  hub.send("system", systemInfo());
  walkedAt = 0; // список папок устарел целиком
  scheduleProjects(0);
}
function checkCoreOutdated() {
  if (coreOutdated) return;
  if (latestCoreMtime() > BOOT_CORE_MTIME + 500) {
    coreOutdated = true;
    hub.send("system", systemInfo());
  }
}
function gracefulExit(code: number) {
  if (code === 42) {
    try {
      fs.mkdirSync(paths.data, { recursive: true });
      fs.writeFileSync(path.join(paths.data, "restart.flag"), String(Date.now()));
    } catch {
      // хватит кода выхода 42
    }
  }
  setTimeout(() => void leave(code), 120);
}
/** Остановить запуски и выйти. Сбой остановки не меняет код выхода: по 42 лаунчер поднимает ядро заново. */
async function leave(code: number) {
  remote.close();
  await Promise.all([quietly("остановка запусков", () => control.shutdown()), quietly("остановка команд", () => actions.shutdown())]);
  await quietly("index", () => index.save());
  process.exit(code);
}

/** Сколько занял каждый шаг старта: одна строка в журнале, чтобы «долго запускается» не угадывать. */
const steps: string[] = [];
let stepAt = 0;
function step(name: string) {
  const now = performance.now(); // от начала процесса
  steps.push(`${name} ${Math.round(now - stepAt)}`);
  stepAt = now;
}
step("порт, зависимости и код");

// Ядро на другом порту (проверка, стенд) подменило бы панель под работающим ядром владельца
const panelProblem = MANAGED || PORT === OWN_PORT ? takeNextPanel(paths.webDist) : null;

const index = new HistoryIndex();
const hub = new Hub();
// Разовый переезд настроек на уровни моделей: прежняя модель Джарвиса — для заметки в его ленте
let tiersMoved: { jarvisFrom: string } | null = null;
const settings = loadSettings({
  migrate: claudeTierRef,
  onMigrated: (m) => (tiersMoved = m),
  onBroken: (why) => (settingsProblem = `${why}. Ядро работает со строгими настройками: допуск Обычный без автоодобрения, без автоцепочки, утреннего обхода, проверки обновлений и серверов MCP каждому исполнителю. Автоодобрение Обычного в панели не включается, а первая же правка настроек запишет строгие значения в новый файл. Чтобы вернуть прежние, нажми «Выключить Jarvis», исправь прежний файл, положи его на место ${path.join(paths.data, "settings.json")} и запусти Jarvis`),
});
setPlaces(settings);
let limits: Limits | null = null;
let arsenal: Arsenal | null = null;
let projects: Project[] = [];
let live: LiveView[] = [];

// Хранилище ключей владельца. Файл появляется только при первом добавленном ключе; событие keys — только сигнал «перечитай».
const vault = new Vault(path.join(paths.data, "vault.json"));
const VAULT_LOCK = path.join(paths.data, "vault.lock");
vault.onChange = () => hub.send("keys", {}, true);

const viewer = new Viewer();
const thumbs = new Thumbs(path.join(paths.data, "thumbs"));
/** Доступ издалека: свой слушатель с теми же маршрутами. Выключен — слушателя нет. */
const remote: Remote = new Remote({
  data: paths.data, webDist: paths.webDist, holder: (ticket) => viewer.awayHolder(ticket),
  ended: (ids) => viewer.endSessions(ids),
  lapsed: (subs) => push.bye(subs),
  changed: () => {
    hub.send("remote", {}, true);
    news.onDevices(remote.login.devices(null));
    if (remote.problem === remoteProblem) return;
    remoteProblem = remote.problem;
    hub.send("system", systemInfo());
  },
});
let remoteProblem = remote.problem;

// Новости владельцу, когда панели нет перед глазами: страница дома показывает событие news, телефоны получают то же через push
const push = new Push({ login: remote.login });
/** Папка данных занята другим ядром: подписки те же, и телефон получил бы каждую новость дважды. */
let ownData = false;
const news = new NewsDesk({
  projectName: (id) => (id && projects.find((p) => p.id === id)?.name) || "без проекта",
  leads: () => control.leadsView(),
  tell(n) {
    hub.send("news", n);
    if (ownData) push.send(n);
  },
});

// Вложения владельца: байты лежат в папке данных, модели получают их только через ядро.
const attachments = new Attachments(paths.attachments, (id) => thumbs.forget(attachmentKey(id)));

// Консультанты: внешние модели для второго мнения. Готовность каждого проверяется при вызове, а не здесь:
// отсутствие программы или сервиса на старт ядра не влияет.
const consultants = new Consultants({
  list: CONSULTANTS,
  prefs: () => settings.consultants,
  vaultProblem: () => (vault.state === "locked" ? (vault.lockReason ?? "Хранилище ключей закрыто.") : vault.state === "loading" ? "Хранилище ключей ещё открывается: повтори через несколько секунд." : null),
  file: path.join(paths.data, "consultants.json"),
  copies: paths.copies,
  onChange: () => hub.send("settings", settingsPayload()),
});
// Свои разговоры с консультантами ядро убирает с диска через сутки после последнего вопроса: при старте и раз в час.
// Там же уходят копии проектов, оставшиеся от оборванного вызова.
void quietly("consultants", () => consultants.sweep());
every(3600e3, "consultants", () => consultants.sweep());

// Черновики правок от консультантов: тексты «до» и «после» лежат в папке данных, в проект их пишет только клик владельца.
const drafts = new Drafts(path.join(paths.data, "drafts"));
void quietly("drafts", () => drafts.sweep());
every(24 * 3600e3, "drafts", () => drafts.sweep());

// Журнал правок исполнителей: прежние виды файлов для разбора изменений и возврата
const changes = new Changes(path.join(paths.data, "changes"));
const changesDesk = new ChangesDesk({ changes, get: (id) => control.get(id), runs: () => control.runs.values() });
// Уборка и подсчёт места обходят все снимки — после старта, чтобы не держать панель
setTimeout(() => void quietly("changes", () => changes.sweep()), 30e3).unref();
every(24 * 3600e3, "changes", () => changes.sweep());

// Память и процессор машины владельца: порог старта исполнителей, тревога и поле machine в live_state
const machine = new Machine();
// Ресурсы запусков (core/resources.ts): деревья процессов, брони, тормоз, снятие хвостов. Файл учёта — деревья (их
// добивает следующая жизнь ядра) и пики памяти проектов; хвосты прошлой жизни снимаются на первом тике
const resources = new Resources({ machine, file: path.join(paths.data, "resources.json") });

// Команды проекта, которые владелец запускает кнопкой (core/actions/), и список правил и памяти нового разговора
const actions = new Actions({
  resources,
  projects: () => projects,
  memFloorGb: () => settings.memFloorGb ?? MEM_FLOOR_DEFAULT,
  file: path.join(paths.data, "actions.json"),
  changed: (runs) => hub.send("actions", runs),
  notice: (n) => hub.send("notice", n),
});
const context = new ContextFiles({ projects: () => projects, leadExcludes: LEAD_MD_EXCLUDES });

const control = new Control({
  machine,
  resources,
  // MCP владельца для набора исполнителя (core/mcp.ts): ~/.claude.json только читается
  mcpConfig: paths.claudeJson,
  mcpOwn: JARVIS_MCP,
  builtinBrowser: BUILTIN_BROWSER,
  skillsHome: paths.home,
  vault,
  attachments,
  viewer,
  thumbs,
  consultants,
  drafts,
  changes,
  agentDir: paths.memory,
  leadsFile: path.join(paths.data, "leads.json"),
  outboxFile: path.join(paths.data, "outbox.json"),
  alarmsFile: path.join(paths.data, "alarms.json"),
  geminiModelsFile: path.join(paths.data, "gemini-models.json"),
  // Будильник у порога просит замер чаще обычного (до раза в 90 с): служебный вызов программы, модель не зовётся. У
  // программы, чей лимит ведёт само ядро, это запрос использования; выключенная не зовётся
  measureLimits: (id, gap) => {
    if (!control.engines.metered(id)) return void refreshEngineLimits({ id, minGapMs: gap }).catch(() => undefined);
    if (control.meterWait()) return;
    void refreshUsage({ minGapMs: gap }).then((got) => (got ? refreshLimits() : undefined)).catch(() => undefined);
  },
  emit(type, payload, transient) {
    hub.send(type, payload, transient);
    if (type === "runs") news.onRuns(payload as RunView[]);
  },
  projects: () => projects,
  liveState: () => liveState({ machine, resources, control, settings, projects, live, limits, keysExpiring: vault.expiring() }),
  searchSessions: (q, limit) => searchSessions(index.records, projects, q, limit),
  sessionRecord: (id) => index.records.get(id),
  // Инструмент Джарвиса просит свежее: перед страницами — полный обход папок, а не факты до минуты давности
  buildPages: async () => {
    await rebuildProjects(true);
    return buildPages(projects, index.records);
  },
  settings: () => settings,
  applySettings: (patch) => patchSettings(patch),
  applyProjectStatuses: (updates) => applyProjectStatuses(updates),
  allowDomain: (host) => {
    try {
      storeSettings(settings, { webDomains: cleanDomains([...settings.webDomains, host]) });
      hub.send("settings", settingsPayload());
    } catch (e) {
      // страница уже открывается по клику владельца — не записалось только «больше не спрашивать»
      hub.send("notice", { tone: "coral", title: `Сайт ${host} не запомнен`, detail: (e as Error).message });
    }
  },
  weeklyLimitPct: () => weeklyPct(limits),
  modelLimitPct: (name) => modelPct(limits?.models ?? [], name),
  engineLimits: () => limits?.engines ?? [],
  claudeLimits: () => limits,
  onEngineTurn: (id) => void refreshEngineLimits({ id, minGapMs: USAGE_GAP }).catch(() => undefined),
  onEngineLimits: (id, list) => void engineProbe.noted(id, list).then(refreshLimits).catch(() => undefined),
  onNotice: (n) => hub.send("notice", n),
  onProblems: () => {
    journalProblems = control.problems();
    hub.send("system", systemInfo());
  },
  onRateLimit: (m) => {
    recordReadings(m, "run").then(refreshLimits).catch(() => undefined);
    // Событие запуска несёт не все окна (лимит Fable — только когда его прислал сервер): полную картину даёт запрос
    // использования у Claude Code. Модель он не вызывает; идёт вслед за событиями запусков, не чаще раза в десять минут.
    // Выключенная программа (ход дошёл до итога после выключателя) не зовётся и для этого.
    if (control.meterWait()) return;
    void refreshUsage({ minGapMs: USAGE_GAP }).then((got) => (got ? refreshLimits() : undefined)).catch(() => undefined);
  },
});

// Вышедшие версии программ (core/updates.ts): ядро только сверяет и говорит, ставит владелец
const updates = new Updates({
  capabilities: {
    engines: control.engines,
    choices: () => choices(control.roles, control.leadsView(), control.engines),
    project: () => projects.find(p => p.path && isSelf(p.path))?.id ?? null,
  },
  enabled: () => settings.updateCheck,
  engineOn: (id) => control.engineList().some((e) => e.id === id && e.on),
  changed: (v) => hub.send("updates", v),
});

/** Пересобрать «Арсенал»: после правки его выключателей и раз в пять минут. Проекты — общий список ядра, своего обхода нет. */
async function refreshArsenal(): Promise<Arsenal> {
  arsenal = await readArsenal({
    projects: projects.flatMap((p) => (p.kind === "documents" && p.path ? [{ name: p.name, path: p.path }] : [])),
    engines: control.workerEngines(), prefs: settings.arsenal, mcpOwn: JARVIS_MCP, desktopConfig: paths.desktopConfig, builtinBrowser: BUILTIN_BROWSER,
  });
  return arsenal;
}

const USAGE_GAP = 10 * 60e3;

const engineProbe = new EngineLimitProbe();

/**
 * Уточнить лимит включённых движков, которые отдают его сами (Google у Antigravity): служебная команда программы, модель не
 * вызывается. id — только этот движок. minGapMs — фоновый запрос (включение движка, ход его исполнителя) не чаще
 * USAGE_GAP; кнопка владельца — без промежутка. После перезапуска ядра само не спрашивает. Сбой движка лимит Claude не трогает.
 */
async function refreshEngineLimits(o: { id?: string; minGapMs?: number } = {}): Promise<void> {
  const list = control.limitEngines().filter((e) => !o.id || e.id === o.id);
  await Promise.all(list.map((e) => engineProbe.refresh(e.id, () => control.engineLimits(e.id), { minGapMs: o.minGapMs, onStart: () => void quietly("limits", refreshLimits) })));
  await refreshLimits();
}

/** Правка настроек — из панели и из инструмента Джарвиса self_config. */
const patchSettings = (b: SettingsPatch) =>
  applySettings({
    settings, control, consultants, arsenal: refreshArsenal,
    // Программу, включённую владельцем, ядро спрашивает о лимите не чаще USAGE_GAP
    limits: (engine) => (engine ? refreshEngineLimits({ id: engine, minGapMs: USAGE_GAP }) : refreshLimits()),
    folders: async () => {
      setPlaces(settings);
      checkFolders();
      await rebuildProjects(true);
      hub.send("reset", {});
    },
    changed: () => {
      hub.send("settings", settingsPayload());
      // Строки о версиях зависят от включённых подписок и от выключателя проверки
      hub.send("updates", updates.view());
    },
  }, b);

/** Массовое обновление статусов проектов — общее для Пикера в UI и инструмента Джарвиса manage_projects. */
async function applyProjectStatuses(updates: { id: string; status: ProjectStatus }[]): Promise<void> {
  const projectStatus = { ...settings.projectStatus };
  for (const { id, status } of updates) {
    if (!projects.some((x) => x.id === id)) continue;
    if (status === "active") delete projectStatus[id];
    else projectStatus[id] = status;
  }
  storeSettings(settings, { projectStatus });
  await rebuildProjects();
  hub.send("settings", settingsPayload());
}

// «Коротко» от Джарвиса — только для проектов без своего блока и только при изменениях.
const briefs = new Briefs({
  projects: () => projects,
  sessionsOf: (p) => p.sessionIds.map((id) => index.records.get(id)).filter((r): r is SessionRecord => !!r),
  titleOf: (r) => sessionTitle(r).title,
  decisionsOf: (p) => projectDecisions(p),
  // Предохранитель фона: лимит программы роли «Сводки» исчерпан или у порога — очередь ждёт, кнопка владельца — нет
  canSpend: () => control.roleFree("service"),
  waits: () => control.serviceWait(),
  // Рабочая папка вызова — пустая служебная, а не проект: программе в ней нечего прочитать
  ask: (o) => {
    const cwd = path.join(paths.data, "probe");
    fs.mkdirSync(cwd, { recursive: true });
    return control.roles.ask({ ...o, cwd });
  },
  onChange: () => scheduleProjects(500),
});

/** Открытые задачи проекта из TASKS.md и «Заметки Джарвиса» с его страницы — решения владельца. */
function projectDecisions(p: Project): string {
  const open = openTasks(p);
  let notes = "";
  try {
    notes = standingNotes(fs.readFileSync(path.join(paths.memory, "projects", `${p.slug}.md`), "utf8"));
  } catch {
    // страницы ещё нет
  }
  return [open.length ? `Открытые задачи: ${open.map((t) => `${t.section}: ${t.title}`).join("; ")}` : "", notes ? `Заметки:\n${notes}` : ""].filter(Boolean).join("\n");
}

/** Открытые задачи проекта из TASKS.md. */
function openTasks(p: Project): tasks.TaskLine[] {
  return tasks.list().filter((t) => !t.done && t.project && projectByKey(projects, t.project) === p);
}

/** Как часто обходить все папки проектов: правка карты или коммит без сессии Claude Code видны только обходу. */
const WALK_MS = 60e3;
const folders: FolderCache = { dirs: [], roots: [], single: [], facts: new Map(), pins: new Map() };
/** Проекты, у которых с прошлой сборки менялась история: их папки перечитываются, остальные — по кэшу. */
const touched = new Set<string>();
let walkedAt = 0;
let walkDue = false;
let projectsJson = "";

/**
 * Пересобрать проекты: факты кодом, «Коротко» из PROJECT.md или от Джарвиса; дальше — очередь подсказок и страницы
 * агента. Все папки обходятся не чаще раза в WALK_MS (walk — сейчас же): живая сессия дописывает историю каждые
 * секунды, а меняет один проект. Событие уходит панели, только когда список изменился.
 */
async function rebuildProjects(walk = false) {
  walk ||= Date.now() - walkedAt >= WALK_MS;
  const only = walk ? undefined : new Set(touched);
  touched.clear();
  walkDue = !walk;
  if (walk) walkedAt = Date.now();
  projects = await buildProjects(index.records.values(), briefs.store, settings.projectStatus, { cache: folders, only });
  briefs.plan();
  schedulePages();
  const list = projects.map(projectSummary);
  const json = JSON.stringify(list);
  if (json === projectsJson) return;
  projectsJson = json;
  hub.send("projects", list);
}

let pagesTimer: NodeJS.Timeout | null = null;
function schedulePages() {
  if (pagesTimer) return;
  pagesTimer = setTimeout(() => {
    pagesTimer = null;
    void quietly("pages", () => buildPages(projects, index.records));
  }, 30e3);
}

// Обход засчитывается только после успеха; занятого Джарвиса или исчерпанную квоту программы обхода не трогаем; не больше трёх попыток в день.
let morningInFlight = false;
const morningTries = { day: "", n: 0 };
function morningTick() {
  // Исчерпанный лимит — по модели самого обхода (не выше рабочего уровня), а не по подписке вообще
  // Программа обхода выключена — обход ждёт её, попытка дня не тратится
  if (morningInFlight || !morningDue(settings) || control.jarvisBusy() || control.morningWait() || control.limitBlocked(control.morningModel())) return;
  const today = localDate();
  if (morningTries.day !== today) Object.assign(morningTries, { day: today, n: 0 });
  if (morningTries.n >= 3) return;
  morningTries.n++;
  morningInFlight = true;
  const done = (ok: boolean) => {
    morningInFlight = false;
    if (!ok) return;
    try {
      storeSettings(settings, { lastMorning: today });
    } catch (e) {
      // обход состоялся: до перезапуска ядро помнит это и без диска, иначе повторило бы его за счёт лимита
      settings.lastMorning = today;
      console.error("[morning]", (e as Error).message);
    }
    hub.send("settings", settingsPayload());
    hub.send("notice", { tone: "lime", title: "Утренний обход готов", detail: "Сводка — в разговоре с Джарвисом", action: "drawer" });
  };
  void quietly("morning", async () => {
    try {
      await control.morningStart(MORNING_PROMPT, done);
    } catch (e) {
      morningInFlight = false;
      throw e;
    }
  });
}
/** building — что досчитывает первый проход (HistoryIndex.building): панель называет это словами; null — обычный проход. */
const indexing: { running: boolean; done: number; total: number; lastScanMs: number; firstRun: boolean; building: HistoryIndex["building"] } = { running: false, done: 0, total: 0, lastScanMs: 0, firstRun: true, building: null };

let cleanupSummary: string | undefined;
let nextCleanup = 0;
async function cleanupTick() {
  const enabled = () => settings.autoCleanup && settings.setupDone && !settingsProblem && !journalProblems.length;
  if (!enabled() || Date.now() < nextCleanup) return;
  nextCleanup = Date.now() + 6 * 3600_000;
  try {
    cleanupSummary = (await sweep({
      enabled,
      known: repo => projectDirAt(repo) === repo,
      finished: (id, createdAt, before) => control.finishedBefore(id, createdAt, before),
      busy: (dir, repo) => [paths.code, paths.memory, paths.data, ...projectPlaces(), ...(settings.memoryDir ? [settings.memoryDir] : [])]
        .some(p => insideDir(p, dir) || insideDir(placeKey(p), dir)) || control.folderBusy(dir, repo) ||
        // Разговор из десктопа или терминала: ядро им не управляет, но видит его в истории
        [...index.records.values()].some(r => !!r.cwd && r.mtimeMs > Date.now() - 2 * 86400_000 && insideDir(placeKey(r.cwd), placeKey(dir))),
    }, false)).summary;
  } catch {
    cleanupSummary = "Уборка прервалась. Повторю через шесть часов.";
  }
  hub.send("settings", settingsPayload());
}

function settingsPayload() {
  // waiting у сводок и morningWait — почему они ждут (программа роли выключена); считает ядро, панель только показывает
  return {
    ...settings, cleanupSummary,
    briefs: { pending: briefs.pending, lastError: briefs.lastError, waiting: control.serviceWait() },
    morningWait: settings.morning.enabled ? control.morningWait() : null,
    consultantList: consultants.status(),
    engineList: control.engineList(),
  };
}

/** Снимок панели; дальше она живёт событиями. */
function snapshot() {
  const { sessions, activity, rhythm, replies, output } = historyView(index.records);
  return {
    seq: hub.last,
    generatedAt: Date.now(),
    contextWindow: CONTEXT_WINDOW,
    limits,
    live,
    projects: projects.map(projectSummary),
    sessions,
    activity,
    rhythm,
    totals: { sessions: sessions.length, replies, outputTokens: output, projects: projects.length, withMap: projects.filter((p) => p.hasProjectMd).length },
    arsenal: arsenal ? { skills: arsenal.skills.length, agents: arsenal.agents.length, mcp: arsenal.mcp.length, plugins: arsenal.plugins.length } : null,
    indexing,
    runs: control.list(),
    // Команды проектов: последние запуски, без вывода (core/actions/); событие «actions» — при смене
    actions: actions.all(),
    // Машина для монитора: память, процессор, тревога и деревья запусков (у запуска в runs — поле res)
    machine: machineNow(),
    leads: control.leadsView(),
    // Кто на чём работает и что ему мешает (core/role-desk.ts); событие «roles» — при смене
    roles: control.roles.view(),
    // Будильники ведущих (core/alarms.ts): условие словами, фаза, нынешний замер окна; событие «alarms» — при смене
    alarms: control.alarms.view(),
    tasks: tasks.list(),
    settings: settingsPayload(),
    folders: foldersView(folders, memoryProblem, settings.memoryDir),
    updates: updates.view(),
    system: systemInfo(),
  };
}

const machineNow = () => machineView({ machine, resources, control, settings });

// ---------- Обновление состояния ----------

function fileFor(sessionId: string, cwd?: string): string | null {
  const r = index.records.get(sessionId);
  if (r) return r.file;
  if (cwd) {
    const f = path.join(paths.projects, cwd.replace(/[^a-zA-Z0-9]/g, "-"), sessionId + ".jsonl");
    if (fs.existsSync(f)) return f;
  }
  return null;
}

let liveJson = "";
async function refreshLive() {
  // Служебные процессы ядра (подсказки, список моделей) работают из папки данных — это не сессии владельца.
  const raw = (await Promise.all(index.sources.map((s) => s.live(index.records, fileFor)))).flat().filter((l) => !insideDir(l.cwd, paths.data));
  const next = raw.map((l) => {
    const r = index.records.get(l.sessionId);
    return { ...l, project: projectIdFor(l.cwd), context: r?.context ?? null, model: r?.model ?? null, title: r ? sessionTitle(r).title : null, runId: control.runBySession(l.sessionId) };
  });
  const json = JSON.stringify(next);
  if (json !== liveJson) {
    liveJson = json;
    live = next;
    hub.send("live", live);
  }
}

let limitsJson = "";
/** Пороги Claude для шкал «Топлива»: общий недельный и свой лимит старшей модели (нет своего — общий). */
const claudeGuards = () => ({ weekly: settings.limitGuardPct, model: settings.topGuardPct ?? settings.limitGuardPct });

async function refreshLimits() {
  const next = await readLimits(undefined, control.limitEngines(), engineProbe, claudeGuards());
  const json = JSON.stringify(next);
  if (json !== limitsJson) {
    limitsJson = json;
    limits = next;
    hub.send("limits", limits);
    // Новый замер — сразу на будильники: порог и сброс не ждут тика
    control.alarms.tick();
  }
  // Порог перешагнули, срок сброса прошёл, программа вошла или вышла — роли узнают об этом с каждым перечитыванием лимитов
  void control.rolesChanged();
}

let projectsTimer: NodeJS.Timeout | null = null;
function scheduleProjects(delay = 4000) {
  if (projectsTimer) return;
  projectsTimer = setTimeout(() => {
    projectsTimer = null;
    void quietly("projects", rebuildProjects);
  }, delay);
}

/** Сессия изменилась: папку её проекта перечитает ближайшая сборка. */
function sessionChanged(r: SessionRecord) {
  touched.add(projectIdFor(r.cwd));
  hub.send("session", sessionSummary(r));
}

let resetTimer: NodeJS.Timeout | null = null;
/** Сессии удалены: событие session удаление не выражает, панель перечитывает снимок. Чистка истории стирает файлы пачкой. */
function sessionsRemoved() {
  index.saveLater();
  if (resetTimer) return;
  resetTimer = setTimeout(() => {
    resetTimer = null;
    void quietly("projects", async () => {
      // Наблюдатель мог заметить только исчезновение старого файла при переносе в архив.
      if (settings.pinnedSessions.some((id) => !index.records.has(id))) await fullScan();
      await rebuildProjects();
      hub.send("reset", {});
    });
  }, 1000);
}

async function fullScan() {
  checkFolders();
  watchAll();
  if (indexing.running) return;
  indexing.running = true;
  try {
    const res = await index.scan((done, total) => {
      indexing.done = done;
      indexing.total = total;
      if (indexing.firstRun || indexing.building) hub.send("index", indexing);
    });
    indexing.lastScanMs = res.ms;
    const present = res.present;
    if (present && settings.pinnedSessions.length) {
      // Не теряем закрепление при занятом журнале или появлении новой сессии посреди прохода.
      const pinnedSessions = settings.pinnedSessions.filter((id) => present.has(id) || index.records.has(id));
      if (pinnedSessions.length !== settings.pinnedSessions.length) {
        await quietly("pins", () => {
          storeSettings(settings, { pinnedSessions });
          hub.send("settings", settingsPayload());
        });
      }
    }
    if (res.changed.length || res.removed.length) index.saveLater();
    if (res.changed.length && (indexing.firstRun || indexing.building || res.changed.length > 20)) {
      await rebuildProjects(true);
      hub.send("reset", {});
    } else {
      for (const r of res.changed) sessionChanged(r);
      if (res.removed.length) sessionsRemoved();
      // walkDue: после прошлого обхода папок проекты собирались только по кэшу — догнать остальные папки
      if (res.changed.length || walkDue) scheduleProjects();
    }
  } catch (e) {
    console.error("[index] scan:", (e as Error).message);
  } finally {
    indexing.running = false;
    if (indexing.firstRun || indexing.building) {
      indexing.firstRun = false;
      // Проход сорвался — пересборку продолжит следующий, и панель снова её покажет
      indexing.building = index.building;
      hub.send("index", indexing);
    }
  }
}

// Наблюдатели — только подсказка «проверь этот файл сейчас»; правду даёт периодический полный проход. Он же раз в минуту
// зовёт watchAll: папка, которой при старте не было или которую пересоздали, снова под наблюдением.
const pending = new Map<string, NodeJS.Timeout>();
function historyEvent(source: HistorySource, name: string | null, retry = false) {
  if (!name) return;
  const id = source.id(name);
  if (!id) return;
  const file = path.join(source.root, name);
  if (pending.has(file)) return;
  pending.set(file, setTimeout(() => {
    pending.delete(file);
    void quietly("history", async () => {
      const known = index.records.has(id);
      // Первый журнал может появиться раньше COMMIT сводки. Одна повторная сверка до минутного обхода.
      const r = await index.updateFile(file, source).finally(() => {
        if (source.catalog && !known && !retry && !index.records.has(id)) historyEvent(source, name, true);
      });
      if (r) {
        sessionChanged(r);
        index.saveLater();
        scheduleProjects();
      } else if (known && !index.records.has(id)) sessionsRemoved();
    });
  }, retry ? 1500 : 400));
}

let limitsKick: NodeJS.Timeout | null = null;
function limitsEvent() {
  limitsKick ??= setTimeout(() => {
    limitsKick = null;
    void quietly("limits", refreshLimits);
  }, 500);
}

let tasksKick: NodeJS.Timeout | null = null;
/** TASKS.md правит и десктопный Джарвис — панель узнаёт об этом сразу. */
function tasksEvent(name: string | null) {
  if (name !== "TASKS.md") return;
  tasksKick ??= setTimeout(() => {
    tasksKick = null;
    void quietly("tasks", () => hub.send("tasks", tasks.list()));
  }, 300);
}

const watchers = [
  ...index.sources.map((s) => keepWatch("история", s.root, true, (name) => historyEvent(s, name))),
  keepWatch("лимиты", path.dirname(paths.planUsage), false, limitsEvent),
  keepWatch("лимиты", paths.statusline, false, limitsEvent),
  keepWatch("задачи", path.dirname(tasks.TASKS_FILE), false, tasksEvent),
  keepWatch("код ядра", CORE_DIR, true, () => checkCoreOutdated()),
];
function watchAll() {
  for (const check of watchers) check();
}

// ---------- HTTP ----------

const routes: Route[] = [
  ...systemRoutes({ hub, snapshot, updates, managed: MANAGED, exit: gracefulExit }),
  ...projectRoutes({
    records: index.records, projects: () => projects, openTasks, setStatuses: applyProjectStatuses, control, briefs,
    // Из разных окон приходят изменения одной сессии, а не устаревшие копии всего списка.
    setPin(id, pinned) {
      const ids = new Set(settings.pinnedSessions);
      if (ids.has(id) === pinned) return;
      if (pinned) ids.add(id);
      else ids.delete(id);
      storeSettings(settings, { pinnedSessions: [...ids] });
      hub.send("settings", settingsPayload());
    },
    openFolder: (id) => openProjectFolder(projects, id),
  }),
  ...runRoutes({ control, fileFor, changesDesk, record: id => index.records.get(id) }),
  ...decisionRoutes({ control }),
  ...liveRoutes({ control }),
  ...changesRoutes(changesDesk),
  ...draftRoutes({ view: (id) => drafts.view(id), decide: (id, action) => control.decideDraft(id, action) }),
  ...leadRoutes({ control, applySettings: patchSettings }),
  ...alarmRoutes(control.alarms),
  ...taskRoutes({ control, tasks, changed: (list) => hub.send("tasks", list) }),
  ...settingsRoutes({
    control, consultants, view: settingsPayload, apply: patchSettings, arsenal: () => arsenal ?? refreshArsenal(), limits: () => limits,
    probe: { claude: probeLimits, engines: (id) => refreshEngineLimits({ id }), reread: refreshLimits },
  }),
  ...keyRoutes({ vault, projects: () => projects, exportDir: path.join(paths.home, "Downloads") }),
  ...attachmentRoutes(attachments, thumbs),
  ...fileRoutes({ viewer, thumbs, control, records: index.records, projects: () => projects }),
  ...findRoutes({ control, records: index.records, projects: () => projects, skillsOff: () => settings.arsenal.skillsOff }),
  ...voiceRoutes({ vault }),
  ...actionRoutes({ actions, context }),
  ...remoteRoutes({ remote }),
  ...pushRoutes(push),
];
const answer = server(routes, paths.webDist);

export async function main(serve: (answer: ReturnType<typeof server>) => void, problem: string | null) {
  dependencyProblem = problem;
  step("части ядра");
  await fsp.mkdir(paths.data, { recursive: true });
  await quietly("история Gemini", sweepGeminiCopies);
  try {
    const made = seedMemory();
    if (made.length) console.log(`[memory] ${paths.memory}: заведены ${made.join(", ")}`);
  } catch (e) {
    memoryProblem = `Папка памяти ${paths.memory} не заведена (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}): Джарвису негде вести заметки. Проверь папку и перезапусти Jarvis`;
  }
  // Хранилище открывает только одно ядро; второе (другой порт, dev) его не трогает и отвечает отказом.
  // Открываем до первого ответа: пока значения не в памяти, маскировать ответы нечем. Без файла DPAPI не вызывается.
  // Ключ разворачивает PowerShell, до секунды и дольше: тем временем читаются история и проекты, им хранилище не нужно
  let opened: Promise<void> | undefined;
  const lock = claimLock(VAULT_LOCK);
  ownData = lock.ok;
  if (lock.ok) {
    process.on("exit", () => releaseLock(VAULT_LOCK));
    opened = vault.open();
  } else
    vault.block(`Хранилище ключей уже открыто другим ядром Jarvis (процесс ${lock.pid}). Это ядро его не трогает, чтобы не затереть записи: работай с ключами в панели того ядра.`);
  step("память");
  briefs.load();
  await index.load();
  indexing.building = index.building;
  step("индекс с диска");
  checkFolders();
  await rebuildProjects(true);
  step("проекты");
  await opened;
  step("ключи");
  control.load();
  await quietly("changes", () => changesDesk.resumeAll()); // чем кончился возврат, который оборвало выключение; в файлы проекта не пишет
  step("запуски");
  // Модель разговоров ведущих — из сохранённых настроек и профилей, а не из журнала (в том числе после сбоя записи переезда)
  await control.syncLeadModels().catch(() => undefined);
  if (tiersMoved) await control.tiersMoved(tiersMoved.jarvisFrom).catch(() => undefined);
  step("модели ведущих");
  // Точка отсчёта новостей: о том, что было до старта, уже сказано
  news.onRuns(control.list());
  news.onDevices(remote.login.devices(null));
  limits = await readLimits(undefined, control.limitEngines(), engineProbe, claudeGuards());
  limitsJson = JSON.stringify(limits);
  step("лимиты");
  serve(answer);
  // Папка данных у другого ядра — его и доступ: два слушателя с одним списком сессий разошлись бы
  await remote.open(routes, lock.ok ? null : `Доступом издалека управляет другое ядро Jarvis (процесс ${lock.pid})`);
  const openAt = performance.now();
  console.log(`[jarvis] ядро на http://${HOST}:${PORT} — ${index.records.size} сессий в кэше`);
  // Каталоги всех включённых программ — в фоне, без вызова модели: до них ссылки «codex/tier:…» не разбираются, и
  // исполнители с резервом на такой программе не работали бы, пока панель не попросит список сама
  // Не сразу: запуск программы замораживает ядро больше чем на секунду (замер 2026-12-25), и панель ждала бы его первым же запросом
  setTimeout(() => void control.models().catch((e) => console.error("[models]", (e as Error).message)), 3000);
  // «Арсенал» обходит скиллы всех проектов; откроют страницу раньше — маршрут соберёт его сам
  setTimeout(() => void quietly("arsenal", refreshArsenal), 6000);
  await quietly("live", refreshLive);
  every(2000, "live", refreshLive);
  every(60e3, "limits", refreshLimits);
  every(ALARM_TICK_MS, "alarms", () => control.alarms.tick());
  every(60e3, "index", fullScan);
  every(5 * 60e3, "arsenal", refreshArsenal);
  every(90e3, "briefs", () => briefs.tick());
  every(60e3, "morning", morningTick);
  // Отдельное ядро на проверку никогда не прибирает папки владельца.
  if (process.platform === "win32" && PORT === OWN_PORT && !process.env.JARVIS_MEMORY)
    every(5 * 60e3, "cleanup", cleanupTick);
  // Первая проверка — через минуту после старта, а до конца первого запуска (setupDone: false) в сеть за версиями не ходим
  every(60e3, "updates", () => (settings as { setupDone?: boolean }).setupDone !== false && updates.tick());
  every(15e3, "code", checkCoreOutdated);
  // Машина: ждущие старта по памяти и процессору, тревога, деревья запусков (core/resources.ts). После тика — свежая
  // машина в панель (монитор)
  const machineTick = async () => {
    await control.machineTick();
    await actions.tick();
    hub.send("machine", machineNow());
  };
  void quietly("machine", machineTick);
  every(TICK_MS, "machine", machineTick);
  // Уборка вложений: при старте незаконченных загрузок быть не может, поэтому все .part — мусор; дальше раз в сутки.
  sweepAttachments(0);
  every(86400e3, "attachments", () => sweepAttachments());
  // Папку снимков строки состояния заводит ядро: программа пишет в неё, только когда она есть
  fs.mkdirSync(paths.statusline, { recursive: true });
  stepAt = performance.now();
  const rebuilt = indexing.building !== null;
  await fullScan();
  step("проход истории");
  // Собранное с нуля — сразу на диск, пара дописанных сессий подождёт общей записи
  if (rebuilt) await quietly("index", () => index.save());
  else index.saveLater();
  step("запись индекса");
  console.log(`[start] панель открылась через ${(openAt / 1000).toFixed(1)} с. Шаги, мс: ${steps.join(", ")}`);
}

function sweepAttachments(partMs?: number) {
  try {
    const removed = attachments.sweep(partMs === undefined ? {} : { partMs });
    if (removed) console.log(`[attachments] убрано по сроку: ${removed}`);
  } catch (e) {
    console.error("[attachments] sweep:", (e as Error).message);
  }
}

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void leave(0));
