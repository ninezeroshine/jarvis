// Что ядро показывает: сводки сессий и проектов для панели, машина для монитора, состояние для инструмента Джарвиса
// live_state. Функции над данными, которые держит core/main.ts: своего состояния и чтения с диска здесь нет.
import type { Control } from "./control.ts";
import { dayKey, sessionTitle, type SessionRecord } from "./history.ts";
import { readingFresh, weekFresh, type Limits } from "./limits.ts";
import type { LiveSession } from "./live.ts";
import { GB, type Machine } from "./machine.ts";
import { projectIdFor, type Project } from "./projects.ts";
import type { Resources } from "./resources.ts";
import type { Settings } from "./schedule.ts";

/** Живая сессия вместе с тем, что о ней знает история. */
export type LiveView = LiveSession & { project: string; context: number | null; model: string | null; title: string | null; runId: string | null };

type Records = ReadonlyMap<string, SessionRecord>;

const newestFirst = (a: SessionRecord, b: SessionRecord) => (b.lastAt ?? 0) - (a.lastAt ?? 0);

/**
 * Строка списка сессий — в снимке и в событии. Только то, что видно в списках: их тысячи, и текст промптов делал снимок
 * вдесятеро тяжелее. Полная запись — sessionDetail, поиск по промптам — findSessions.
 */
export function sessionSummary(r: SessionRecord) {
  return {
    id: r.id,
    ...(r.program ? { program: r.program, window: r.window, turn: r.turn?.state, messagesOnly: r.messagesOnly } : {}),
    project: projectIdFor(r.cwd),
    title: sessionTitle(r).title,
    lastAt: r.lastAt,
    prompts: r.prompts,
    replies: r.replies,
    model: r.model,
    context: r.context,
    subagents: r.subagents,
  };
}

export function sessionDetail(r: SessionRecord) {
  return {
    ...sessionSummary(r),
    titleSource: sessionTitle(r).source,
    firstPrompt: r.firstPrompt,
    lastPrompt: r.lastPrompt,
    startedAt: r.startedAt,
    contextPeak: r.contextPeak,
    outputTokens: r.tokens.output,
    compactions: r.compactions,
    entrypoint: r.entrypoint,
    sizeMB: Math.round(r.size / 1e5) / 10,
    cwd: r.cwd,
    gitBranch: r.gitBranch,
    version: r.version,
    tokens: r.tokens,
    models: r.models,
    tools: r.tools,
    curve: r.curve,
    days: r.days,
    costUSD: r.costUSD,
    lastReply: r.lastReply,
    // Копия другой сессии: сколько ответов пришло вместе с ней. В replies, tokens и days их нет
    copied: r.copied?.replies ?? 0,
  };
}

/** Сессии проекта, свежие первыми. */
export function projectSessions(p: Project, records: Records): SessionRecord[] {
  return p.sessionIds.map((id) => records.get(id)).filter((r): r is SessionRecord => !!r).sort(newestFirst);
}

export function projectSummary(p: Project) {
  const { sessionIds, ...rest } = p;
  return { ...rest, sessions: sessionIds.length };
}

/** Вся история для снимка: сводки, свежие первыми, и что из неё складывается по дням и часам. */
export function historyView(records: Records) {
  const all = [...records.values()].sort(newestFirst);
  let replies = 0, output = 0;
  for (const r of all) {
    replies += r.replies;
    output += r.tokens.output;
  }
  return { sessions: all.map(sessionSummary), activity: activity(all), rhythm: rhythm(all), replies, output };
}

function activity(records: readonly SessionRecord[]) {
  const days: Record<string, { replies: number; sessions: number }> = {};
  for (const r of records) {
    for (const [d, n] of Object.entries(r.days)) {
      const a = (days[d] ??= { replies: 0, sessions: 0 });
      a.replies += n;
      a.sessions++;
    }
  }
  return days;
}

/** Ритм дня: ответы модели по часам сегодня и вчера, по всем сессиям. */
function rhythm(records: readonly SessionRecord[]) {
  const today = new Array(24).fill(0) as number[], yesterday = new Array(24).fill(0) as number[];
  const tk = dayKey(Date.now()), yk = dayKey(Date.now() - 86400e3);
  for (const r of records) {
    for (const [k, n] of Object.entries(r.hours)) {
      const [d, h] = k.split("T");
      const arr = d === tk ? today : d === yk ? yesterday : null;
      if (arr) arr[Number(h)] = (arr[Number(h)] ?? 0) + n;
    }
  }
  return { today, yesterday };
}

/** Поиск по заголовкам, промптам и итогам истории — для инструмента Джарвиса. */
export function searchSessions(records: Records, projects: readonly Project[], q: string, limit: number): string {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = [...records.values()]
    .filter((r) => {
      const hay = `${sessionTitle(r).title} ${r.firstPrompt ?? ""} ${r.lastPrompt ?? ""} ${r.lastReply ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    })
    .sort(newestFirst)
    .slice(0, limit);
  if (!hits.length) return "Ничего не нашлось.";
  return hits
    .map((r) => `- ${r.lastAt ? dayKey(r.lastAt) : "—"} · ${projects.find((p) => p.id === projectIdFor(r.cwd))?.name ?? "—"} · ${sessionTitle(r).title} · ${r.prompts} промпт. · #/s/${r.id}`)
    .join("\n");
}

/**
 * Поиск панели (Ctrl K, страница сессий): id сессий, у которых все слова запроса есть в названии, первом или последнем
 * промпте или имени проекта. Свежие первыми.
 */
export function findSessions(records: Records, projects: readonly Project[], q: string): string[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const names = new Map(projects.map((p) => [p.id, p.name]));
  return [...records.values()]
    .filter((r) => {
      const hay = `${sessionTitle(r).title} ${r.firstPrompt ?? ""} ${r.lastPrompt ?? ""} ${names.get(projectIdFor(r.cwd)) ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    })
    .sort(newestFirst)
    .map((r) => r.id);
}

export interface MachineFacts {
  machine: Pick<Machine, "mem" | "cpuPct" | "top">;
  resources: Pick<Resources, "alarmActive" | "reserved">;
  control: Pick<Control, "machineRuns">;
  settings: Settings;
}

const gbN = (b: number) => Math.round((b / GB) * 10) / 10;

/** Машина в снимке панели: без списка процессов (он стоит секунды), только дешёвое и деревья по последнему тику. */
export function machineView({ machine, resources, control, settings }: MachineFacts) {
  const mem = machine.mem();
  return {
    // null — замер памяти не удался (validMem в core/machine.ts): данных нет, а не 0 ГБ
    freeGb: mem ? gbN(mem.free) : null, totalGb: mem ? gbN(mem.total) : null, floorGb: settings.memFloorGb, cpuPct: machine.cpuPct(), alarm: resources.alarmActive, reservedGb: gbN(resources.reserved()),
    runs: control.machineRuns().map((r) => ({ runId: r.runId, lead: r.lead, title: r.title, gb: gbN(r.bytes), procs: r.procs, cpu: r.cpu, top: r.top, braked: r.braked })),
  };
}

/** Процент недельного замера для live_state: из прошлой недели — неизвестен (null) с последним замером рядом. */
function weekPct(r: { pct: number; at: number }, resetsAt: number | null): { pct: number | null; lastPct?: number; afterReset?: true } {
  return weekFresh(r, resetsAt) ? { pct: r.pct } : { pct: null, lastPct: r.pct, afterReset: true };
}

export interface LiveFacts extends MachineFacts {
  control: Pick<Control, "machineRuns" | "tiersView" | "list" | "otherModels" | "meterWait" | "roles">;
  projects: readonly Project[];
  live: readonly LiveView[];
  limits: Limits | null;
  keysExpiring: unknown;
}

/** Что видит Джарвис инструментом live_state: коротко, без транскриптов. */
export async function liveState({ machine, resources, control, settings, projects, live, limits, keysExpiring }: LiveFacts) {
  const pname = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  const mem = machine.mem();
  // Недельный лимит меряет само ядро у одной программы. Она выключена — её старых процентов и моделей ведущему не видно
  const own = control.meterWait() === null ? limits : null;
  // Список процессов — снимок с кэшем на 15 секунд (TOP_TTL_MS в core/machine.ts): частые вызовы live_state PowerShell не множат
  const top = await machine.top();
  return {
    now: new Date().toISOString(),
    // Машина владельца: память в ГБ (null — замер не удался), загрузка процессора (null — замера ещё нет), самые тяжёлые процессы. Ниже
    // memFloorGb новые исполнители ждут старта; manyCopies — программы, запущенные во многих копиях
    // runs — деревья процессов запусков панели: чей запуск и ведущий, ГБ, процессов, процессор (% машины), самая тяжёлая
    // программа, держит ли его тормоз; alarm — идёт тревога (тормоз включён, pause_worker доступен); reservedGb — бронь
    // под недавно стартовавших
    machine: {
      freeGb: mem ? gbN(mem.free) : null, totalGb: mem ? gbN(mem.total) : null, memFloorGb: settings.memFloorGb, cpuPct: machine.cpuPct(),
      alarm: resources.alarmActive, reservedGb: gbN(resources.reserved()),
      runs: control.machineRuns().map((r) => ({ run: `#/r/${r.runId}`, lead: r.lead, title: r.title, gb: gbN(r.bytes), procs: r.procs, cpuPct: r.cpu, top: r.top, ...(r.braked ? { braked: true } : {}) })),
      topProcesses: top.list.map((p) => ({ name: p.name, pid: p.pid, mb: p.mb, cmd: p.cmd })),
      ...(top.groups ? { manyCopies: top.groups } : {}),
    },
    // Общий недельный лимит подписки, который меряет ядро, и отдельные недельные лимиты моделей; пусто — ещё не измерен. Замер из прошлой
    // недели: pct null (нынешний процент неизвестен), lastPct — последний замер до сброса, afterReset: true
    weeklyLimit: own?.weekly ? { ...weekPct(own.weekly, own.resetsAt), measuredAt: new Date(own.weekly.at).toISOString(), source: own.weekly.source, resetsAt: own.resetsAt ? new Date(own.resetsAt).toISOString() : null } : null,
    modelLimits: (own?.models ?? []).map((m) => ({
      model: m.name, ...weekPct(m, m.resetsAt), measuredAt: new Date(m.at).toISOString(), source: m.source, resetsAt: m.resetsAt ? new Date(m.resetsAt).toISOString() : null,
    })),
    // Лимиты подписок, которые отдают сами включённые программы: строка на окно группы, pct —
    // израсходовано. models — модели группы полными id. stale — замер из прошлого окна, нынешний процент неизвестен.
    // Программы нет в списке — она выключена или лимит не отдаёт; groups пуст — ещё не измерен.
    engineLimits: (limits?.engines ?? []).map((e) => ({
      program: e.title,
      groups: e.groups.map((g) => ({
        group: g.group, models: g.models,
        windows: g.windows.map((w) => ({ window: w.label, pct: w.pct, measuredAt: new Date(w.at).toISOString(), resetsAt: w.resetsAt ? new Date(w.resetsAt).toISOString() : null, ...(readingFresh(w) ? {} : { stale: true }) })),
      })),
      ...(e.probe.lastError ? { error: e.probe.lastError } : {}),
    })),
    engineGuardPct: settings.engineGuardPct,
    // Роли запусков: на какой программе и модели сейчас пойдёт исполнитель без параметра model
    roles: control.roles.brief(),
    // Уровни моделей основной программы: какая модель сейчас стоит на каждом уровне, свой лимит старшей, порог и счётчик консультаций
    modelTiers: control.tiersView(),
    liveSessions: live.map((l) => ({
      name: l.name ?? l.title, project: pname(l.project), state: l.state === "working" ? "работает" : l.state === "waiting" ? "ждёт ответа владельца" : "ход завершён",
      lastActivity: l.lastAt ? new Date(l.lastAt).toISOString() : null, doing: l.doing, contextTokens: l.context, page: `#/s/${l.sessionId}`,
    })),
    panelRuns: control.list().filter((r) => r.kind === "worker").slice(0, 10).map((r) => ({
      title: r.title, project: r.projectId ? pname(r.projectId) : null, status: r.status, waitingDecisions: r.pending, doing: r.doing, page: `#/r/${r.id}`,
    })),
    // Модели остальных включённых программ (core/engines). Пусто — включена одна
    workerModels: control.otherModels,
    // Только имя и дата окончания: срок ключа — то, что владельцу пора перевыпустить
    keysExpiring,
  };
}
