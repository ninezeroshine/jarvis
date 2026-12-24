// Расчёты поверх снимка. Один источник для острова, мостика и списков: «один счётчик везде».
import { readingFresh } from "../../../core/quota.ts";
import type { EngineInfo, EngineLimits, LeadView, Limits, Live, Reading, RunView, Snapshot } from "./types.ts";
import { dayKey } from "./format.ts";

// ---------- ведущие: Джарвис и помощники ----------

/** Id старшего ведущего — Джарвиса. */
export const SENIOR = "jarvis";
/** Чей запуск: у журнала без поля — Джарвиса. */
export const leadOf = (r: Pick<RunView, "lead">) => r.lead || SENIOR;
/** Вкладка ведущего: Джарвис — #/, помощник — #/a/<id>; at — шаг разговора. */
export const leadHref = (id: string, at?: string) => (id === SENIOR ? "#/" : `#/a/${encodeURIComponent(id)}`) + (at ? `?at=${encodeURIComponent(at)}` : "");
/**
 * Имя ведущего для подписей. Закрытого помощника в снимке нет, а его запуски и карточки ещё могут быть в списке:
 * тогда «закрытый помощник» — честнее, чем приписать их Джарвису. leads null — снимка ещё нет: закрыт ли он, неизвестно.
 */
export function leadName(id: string, leads: readonly LeadView[] | null): string {
  return leads?.find((l) => l.id === id)?.name ?? (id === SENIOR ? "Джарвис" : leads ? "закрытый помощник" : "Помощник");
}

const WEEK = 7 * 24 * 3600e3;
/** Сессия «ждёт тебя», если её ход завершился не раньше этого срока. Старше — просто открытая вкладка. */
export const FRESH_TURN = 12 * 3600e3;

/** Запуск ждёт владельца: открыта карточка решения или лист опроса (лист ход не держит и в pending не входит). */
export const waitsOwner = (r: RunView | null | undefined) => !!r && (r.pending > 0 || !!r.survey);

export function liveGroups(live: Live[] | undefined, now: number, runs: RunView[] = []) {
  const all = live ?? [];
  const working = all.filter((l) => l.state === "working");
  // Запуск из панели в простое не «ждёт ответа»: если ему нужно решение, он попадёт в decisions.
  const waiting = all.filter((l) => l.state === "turn" && !l.runId && now - (l.lastAt ?? l.since) < FRESH_TURN);
  const resting = all.filter((l) => l.state === "turn" && now - (l.lastAt ?? l.since) >= FRESH_TURN);
  // Запуски из панели, которые стоят на карточке решения или на листе опроса: это тоже «ждут тебя».
  const decisions = runs.filter(waitsOwner);
  return { working, waiting, resting, decisions };
}

/** Строка блока «Агенты»: запуск панели или работающая сессия десктопа и CLI. */
export interface AgentRow {
  key: string;
  state: "working" | "waiting" | "queued";
  run: RunView | null;
  live: Live | null;
}

/**
 * Блок «Агенты»: список и счётчики в его шапке — из одних и тех же строк. Состояние запуска панели даёт его статус
 * в ядре; реестр живых сессий добавляет только сессии вне панели, иначе на один запуск было бы два ответа.
 */
export function agentRows(live: Live[] | undefined, runs: RunView[] = []) {
  const rows: AgentRow[] = [];
  for (const r of runs) {
    if (r.kind !== "worker") continue;
    // Исполнитель с открытым листом опроса стоит без хода (а после перезапуска ядра — «остановлен»), но ждёт владельца
    const state = r.status === "working" || r.status === "waiting" || r.status === "queued" ? r.status : r.survey ? "waiting" : null;
    if (state) rows.push({ key: r.id, state, run: r, live: null });
  }
  for (const l of live ?? []) if (l.state === "working" && !l.runId) rows.push({ key: l.sessionId, state: "working", run: null, live: l });
  const count = (s: AgentRow["state"]) => rows.filter((x) => x.state === s).length;
  return { rows, working: count("working"), waiting: count("waiting"), queued: count("queued") };
}

/** Событие для системного уведомления, когда вкладка панели не на переднем плане. */
export interface AwayNews {
  /** На метку — одно уведомление: card — ждёт клика владельца, done — кто-то закончил. */
  tag: "card" | "done";
  /** Проект или «Джарвис». */
  who: string;
  title: string;
  body: string;
  /** Место панели, которое откроет клик по уведомлению. */
  href: string;
}

/**
 * Что случилось между двумя снимками запусков и стоит уведомления: появилась карточка или вопрос, открылся лист опроса,
 * закончила пачка исполнителей ведущего, закончила ход ручная сессия, ведущий (Джарвис или помощник) ответил. В тексте — проект
 * или имя ведущего и суть в нескольких словах: заголовок карточки (waitingFor) без текста команды, вопроса и плана; у листа — его
 * название и число вопросов, без самих вопросов и вариантов; текста отчёта и ответа здесь нет. Ход, который кончился при открытом
 * листе, — не «закончил»: лист появляется, пока запуск ещё работает, а конец хода приходит следующим снимком.
 * Пачка считается у каждого ведущего своя: исполнители Джарвиса не держат молчащей пачку помощника.
 */
export function awayNews(prev: RunView[], next: RunView[], projectName: (id: string | null) => string, leads: readonly LeadView[] = []): AwayNews[] {
  const before = new Map(prev.map((r) => [r.id, r]));
  const out: AwayNews[] = [];
  // пачку держат работающие и ждущие старта исполнители ведущего, ожидание клика — нет
  const inBatch = (lead: string) => (r: RunView) => r.kind === "worker" && !!r.parentRunId && leadOf(r) === lead && (r.status === "working" || r.status === "queued");
  const finished = new Map<string, string[]>();
  for (const r of next) {
    const b = before.get(r.id);
    if (!b) continue;
    const lead = leadOf(r);
    const who = r.kind === "jarvis" ? leadName(lead, leads) : projectName(r.projectId);
    const href = r.kind === "jarvis" ? leadHref(lead) : `#/r/${r.id}`;
    // карточка исполнителя помощника подписана и его именем: чья это работа, видно из уведомления
    const whose = r.kind === "worker" && lead !== SENIOR ? `${who} · ${leadName(lead, leads)}` : who;
    const ended = b.status === "working" && (r.status === "idle" || r.status === "error") && !r.survey;
    if (r.pending > b.pending) out.push({ tag: "card", who, title: `Нужно твоё решение · ${whose}`, body: r.waitingFor || "открой карточку в панели", href });
    else if (r.survey && r.survey.id !== b.survey?.id) out.push({ tag: "card", who, title: `Опрос ждёт твоих ответов · ${whose}`, body: `«${r.survey.title}» · ${r.survey.count} вопр.`, href });
    else if (r.kind === "jarvis" && ended && r.status === "idle")
      // имя помощника не склоняем и род не угадываем: «<имя>: есть ответ», а не «<имя> ответил»
      out.push(lead === SENIOR ? { tag: "done", who, title: "Джарвис ответил", body: "Ответ — в разговоре с Джарвисом", href } : { tag: "done", who, title: `${who}: есть ответ`, body: `Ответ — в разговоре с помощником ${who}`, href });
    else if (r.kind === "worker" && r.parentRunId && ended) finished.set(lead, [...(finished.get(lead) ?? []), who]);
    else if (r.kind === "worker" && ended) out.push({ tag: "done", who, title: `Сессия закончила ход · ${who}`, body: r.title, href });
  }
  for (const [lead, list] of finished) {
    if (!prev.some(inBatch(lead)) || next.some(inBatch(lead))) continue;
    const names = [...new Set(list)].join(", ");
    out.push({ tag: "done", who: names, title: "Исполнители закончили", body: `${names} — отчёт у ${lead === SENIOR ? "Джарвиса" : `помощника ${leadName(lead, leads)}`}`, href: leadHref(lead) });
  }
  return out;
}

// ---------- объявления острова ----------

/** Что очереди острова нужно знать об объявлении. brief — составлено панелью по снимку, и ядро о том же событии скажет само. */
interface Ann {
  tone: "lime" | "amber" | "coral" | "plain";
  href?: string;
  action?: string;
  brief?: boolean;
}
const ANN_MAX = 5;

/**
 * Объявления острова по двум снимкам запусков: нужно решение, открыт опрос, ход закончен, ошибка. brief ставится только там,
 * где ядро объявляет то же самое (handleWaiting и handleWorkerFailure в core/control.ts): о карточке порученного исполнителя
 * и о падении любого. О карточке ведущего и запуска владельца ядро молчит, а на вкладку помощника шлёт другое — будильник,
 * ждущий отчёт: с пометкой такое объявление вытеснило бы карточку.
 */
export function diffRuns(prev: RunView[], next: RunView[], leads: readonly LeadView[]): (Omit<Ann, "action"> & { title: string; detail: string })[] {
  const before = new Map(prev.map((r) => [r.id, r]));
  const out: ReturnType<typeof diffRuns> = [];
  for (const r of next) {
    const b = before.get(r.id);
    if (!b) continue;
    // Разговор ведущего — его вкладка; у Джарвиса объявление без ссылки
    const href = r.kind === "jarvis" ? (leadOf(r) === SENIOR ? undefined : leadHref(leadOf(r))) : `#/r/${r.id}`;
    const name = r.kind === "jarvis" ? leadName(leadOf(r), leads) : r.title;
    const worker = r.kind === "worker";
    if (r.pending > b.pending) out.push({ tone: "amber", title: "Нужно твоё решение", detail: name, href, brief: worker && !!r.parentRunId });
    // Лист ход не держит: ход, кончившийся после листа, — ожидание ответов, а не «закончила ход»
    else if (r.survey && r.survey.id !== b.survey?.id) out.push({ tone: "amber", title: "Опрос ждёт твоих ответов", detail: `${name} · «${r.survey.title}»`, href });
    else if (b.status === "working" && r.status === "idle" && worker && !r.survey) out.push({ tone: "lime", title: "Сессия закончила ход", detail: name, href });
    else if (b.status !== "error" && r.status === "error") out.push({ tone: "coral", title: "Запуск упал", detail: r.error ?? name, href, brief: worker });
  }
  return out;
}

/**
 * Новое объявление в очередь. Об упавшем или ждущем исполнителе говорят двое: ядро — с проектом и причиной, панель — коротко
 * по снимку; порядок прихода любой, поэтому из пары с одним адресом и тоном остаётся сказанное ядром. Места нет — уходит
 * самое старое из обычных: ошибку действия может вытеснить только другая ошибка.
 */
export function queueAnn<T extends Ann>(list: readonly T[], a: T): T[] {
  const same = (x: T) => !!a.href && x.href === a.href && x.tone === a.tone;
  if (a.brief && list.some((x) => same(x) && !x.brief)) return [...list];
  const out = [...(a.brief ? list : list.filter((x) => !(same(x) && x.brief))), a];
  if (out.length > ANN_MAX) out.splice(Math.max(0, out.findIndex((x) => x.tone !== "coral")), 1);
  return out;
}

/**
 * Какое объявление видно: пока жива ошибка — она, иначе последнее событие. Тревога памяти (с кнопкой, держится полминуты)
 * ошибкой не считается: она закрыла бы собой ответы на действия владельца, а после них возвращается сама.
 */
export const shownAnn = <T extends Ann>(list: readonly T[]): T | undefined => list.findLast((a) => a.tone === "coral" && a.action !== "pause-heavy") ?? list.at(-1);

// ---------- окно контекста ----------

/**
 * Окно контекста запуска: у каждой модели своё, его присылает ядро. Пока ядро его не знает — общее из снимка; нет и его —
 * null: доля от выдуманного числа хуже, чем её отсутствие.
 */
export const ctxWindowOf = (run: Pick<RunView, "ctxWindow"> | null | undefined, snap: Pick<Snapshot, "contextWindow"> | null | undefined): number | null => run?.ctxWindow ?? snap?.contextWindow ?? null;

/** Окно контекста сессии из списка: у идущей из панели — её запуска, у остальных — общее. */
export const sessionWindow = (sessionId: string, snap: Pick<Snapshot, "contextWindow" | "runs">): number | null => ctxWindowOf(snap.runs.find((r) => r.sessionId === sessionId), snap);

/** Порог тяжёлого разговора — настройка владельца, та же, что у подсказки о пересменке; 0 — не подсвечивать. */
export function heavyTalk(ctx: number | null | undefined, snap: Pick<Snapshot, "settings"> | null | undefined): boolean {
  const from = snap?.settings?.autoHandoff?.heavyCtx ?? 0;
  return from > 0 && (ctx ?? 0) >= from;
}

/** Ссылка, открывающая сессию прямо в десктопе Claude. */
export const desktopLink = (hostSessionId: string) => `claude://claude.ai/epitaxy/${hostSessionId}`;

export const SOURCE_LABEL: Record<Reading["source"], string> = { desktop: "десктоп", statusline: "статус-бар", probe: "проба", run: "запуск", usage: "ответ программы" };

export interface Fuel {
  pct: number;
  at: number;
  source: Reading["source"];
  stale: boolean;
  resetsAt: number | null;
  pace: number | null; // где был бы процент при ровном расходе
  runsOutAt: number | null; // когда кончится при нынешнем темпе, если раньше сброса
  atReset: number | null; // сколько будет к сбросу при нынешнем темпе
  /** Последний замер сделан до начала текущего окна: неделя уже сброшена, процент неизвестен. */
  beforeReset: boolean;
  periodStart: number | null;
}

export function fuel(l: Limits | null | undefined, now: number): Fuel | null {
  return l?.weekly ? gauge(l.weekly, l.resetsAt, now) : null;
}

/** Недельные лимиты отдельных моделей (свой у старшей) тем же прибором, что общий: процент, возраст замера, темп, сброс. */
export function modelFuel(l: Limits | null | undefined, now: number): (Fuel & { name: string })[] {
  return (l?.models ?? []).map((m) => ({ name: m.name, ...gauge(m, m.resetsAt, now) }));
}

/** Окно лимита программы тем же прибором: процент, возраст замера, темп и прогноз — по длине окна, которую знает ядро. */
export interface WindowFuel {
  window: string;
  label: string;
  pct: number;
  at: number;
  resetsAt: number | null;
  /** Замер из прошлого окна: срок сброса прошёл, либо срока нет и с замера прошло больше длины окна. Нынешний процент неизвестен. */
  expired: boolean;
  stale: boolean;
  pace: number | null;
  runsOutAt: number | null;
  /** Сколько будет к сбросу при нынешнем темпе. */
  atReset: number | null;
}

export type EngineFuel = Omit<EngineLimits, "groups"> & { groups: (Omit<EngineLimits["groups"][number], "windows"> & { windows: WindowFuel[] })[] };

/** Лимиты программ из списка engines. Имена программ, групп и окон — из ответа ядра. */
export function engineFuel(l: Limits | null | undefined, now: number): EngineFuel[] {
  return (l?.engines ?? []).map((e) => ({ ...e, groups: e.groups.map((g) => ({ ...g, windows: g.windows.map((w) => windowFuel(w, now)) })) }));
}

/**
 * Прогноз строится, когда к замеру прошла заметная часть окна: темп первых минут, растянутый на всю неделю, поднимал
 * тревогу «кончится до сброса» после одного процента.
 */
const FORECAST_FROM = 0.1;

/** Ровный темп и прогноз окна — одни для всех подписок. fresh — замер из нынешнего окна: по чужому прогноза нет. */
function forecast(w: { pct: number; at: number; resetsAt: number | null }, len: number | null, fresh: boolean, now: number): Pick<WindowFuel, "pace" | "runsOutAt" | "atReset"> {
  if (!len || !w.resetsAt) return { pace: null, runsOutAt: null, atReset: null };
  const start = w.resetsAt - len;
  const pace = Math.min(100, Math.max(0, ((now - start) / len) * 100));
  const spent = w.at - start;
  if (!fresh || w.pct <= 0 || spent < len * FORECAST_FROM) return { pace, runsOutAt: null, atReset: null };
  const rate = w.pct / spent;
  const hit = w.at + (100 - w.pct) / rate;
  return { pace, runsOutAt: hit < w.resetsAt ? hit : null, atReset: Math.round(rate * len) };
}

function windowFuel(w: EngineLimits["groups"][number]["windows"][number], now: number): WindowFuel {
  const len = w.ms;
  // Свежесть — та же функция, что у порогов ядра (core/quota.ts)
  const expired = !readingFresh(w, now);
  const { pace, runsOutAt, atReset } = forecast(w, len, !expired, now);
  // Замер старше пятой части окна (у недели — шести часов) помечается: у пятичасового окна час — уже давно
  const staleAfter = Math.min(6 * 3600e3, (len ?? 30 * 3600e3) / 5);
  return { window: w.window, label: w.label, pct: w.pct, at: w.at, resetsAt: w.resetsAt, expired, stale: now - w.at > staleAfter, pace: expired ? null : pace, runsOutAt, atReset };
}

// ---------- лимиты по подпискам ----------

/** Тревога окна: over — не ниже порога, near — до порога меньше NEAR пунктов, fast — при нынешнем темпе кончится до сброса. */
export type FuelAlarm = "over" | "near" | "fast" | null;
const NEAR = 10;

/** Одно окно лимита подписки для «Лимитов подписок»: неделя, пять часов, свой лимит старшей модели. */
export interface FuelWindow {
  key: string;
  /** Окно словами: «неделя», «5 часов» или имя модели со своим лимитом. */
  label: string;
  /** Группа моделей у программы, когда групп больше одной; иначе null. */
  group: string | null;
  /** Что это за лимит, одной фразой для подсказки. */
  hint: string;
  /** live — нынешний процент известен; expired — замер из прошлого окна; missing — замера не было. */
  state: "live" | "expired" | "missing";
  pct: number;
  at: number | null;
  /** Откуда замер, словами: «десктоп» или название программы. */
  source: string;
  resetsAt: number | null;
  /** Длина окна (мс); null — ядро её не знает. */
  ms: number | null;
  stale: boolean;
  pace: number | null;
  runsOutAt: number | null;
  atReset: number | null;
  /** Порог (%); null — порога у окна нет или не передан. */
  guard: number | null;
  /** Что ядро делает выше порога, словами: у общей недели и у остальных окон это разное. */
  above: string;
  /** Модели группы полными id; пусто — ядро их ещё не знает; null — окно не делится по моделям. */
  models: string[] | null;
  history: { t: number; pct: number }[];
  alarm: FuelAlarm;
  /** Чем больше, тем ближе окно к краю: доля порога плюс надбавка за прогноз «кончится до сброса»; без замера — −1. */
  score: number;
}

/** Подписка с её окнами. Имена — из ответа ядра. */
export interface Subscription {
  id: string;
  /** Как подписку зовёт человек. */
  name: string;
  /** Программа, которая на ней работает; совпала с именем подписки — второй раз не пишется. */
  program: string;
  windows: FuelWindow[];
  probe: { running: boolean; lastError: string | null };
  /** Последний замер любого окна; null — замеров нет. */
  at: number | null;
}

/** Программа, лимиты которой ядро отдаёт полями самого снимка (weekly, models, guards), а не строкой в engines. */
const PLAIN = "claude";

function alarmOf(w: Pick<FuelWindow, "state" | "pct" | "guard" | "runsOutAt">): { alarm: FuelAlarm; score: number } {
  if (w.state !== "live") return { alarm: null, score: -1 };
  const lim = w.guard ?? 100;
  const alarm: FuelAlarm = w.pct >= lim ? "over" : w.pct >= lim - NEAR ? "near" : w.runsOutAt ? "fast" : null;
  return { alarm, score: w.pct / lim + (w.runsOutAt ? 0.15 : 0) };
}

/**
 * Что будет выше порога — одни слова у «Монитора» и у настроек. Общую неделю программы PLAIN карточка не держит (workerGuard
 * в core/control.ts смотрит только свой лимит модели и лимиты остальных программ): там ждёт лишь то, что ядро начинает само.
 */
export const ABOVE_WEEKLY = "фоновые сводки встают на паузу, исполнители не продолжаются сами, а новые, кому модель не назвали, идут на лёгкой";
export const aboveAsks = (on: string) => `запуск на ${on}, который начинает сам Джарвис, ждёт твоего клика`;

type WindowBase = Omit<FuelWindow, "alarm" | "score">;
const finish = (w: WindowBase): FuelWindow => ({ ...w, ...alarmOf(w) });
const missing = (key: string, label: string, hint: string, guard: number | null, above: string): FuelWindow =>
  finish({ key, label, group: null, hint, state: "missing", pct: 0, at: null, source: "", resetsAt: null, ms: null, stale: false, pace: null, runsOutAt: null, atReset: null, guard, above, models: null, history: [] });

/** Лимиты программы PLAIN: общая неделя и свой недельный лимит старшей модели. ownName — его имя до первого замера. */
function plainSub(l: Limits | null | undefined, now: number, name: string, title: string, ownName: string): Subscription {
  const guards = l?.guards ?? null;
  const row = (key: string, label: string, hint: string, f: Fuel | null, guard: number | null, above: string, history: FuelWindow["history"] = []): FuelWindow =>
    f
      ? finish({
          key: `${PLAIN}\n${key}`, label, group: null, hint, state: f.beforeReset ? "expired" : "live", pct: f.pct, at: f.at, source: SOURCE_LABEL[f.source],
          resetsAt: f.resetsAt, ms: WEEK, stale: f.stale, pace: f.pace, runsOutAt: f.runsOutAt, atReset: f.atReset, guard, above, models: null, history,
        })
      : missing(`${PLAIN}\n${key}`, label, hint, guard, above);
  const own = modelFuel(l, now);
  const ownHint = (name: string) => `Свой недельный лимит ${name}: считается отдельно от общего и обычно кончается раньше`;
  const windows = [
    row("weekly", "неделя", `Общий недельный лимит подписки ${name}: его тратят все модели`, fuel(l, now), guards?.weekly ?? null, ABOVE_WEEKLY, l?.history ?? []),
    ...(own.length ? own.map((m) => row(m.name, m.name, ownHint(m.name), m, guards?.model ?? null, aboveAsks(m.name))) : [row(ownName, ownName, ownHint(ownName), null, guards?.model ?? null, aboveAsks(ownName))]),
  ];
  return { id: PLAIN, name, program: title, windows, probe: l?.probe ?? { running: false, lastError: null }, at: Math.max(0, ...windows.map((w) => w.at ?? 0)) || null };
}

/** Лимиты программы из списка engines: её группы и окна. */
function engineSub(e: EngineLimits, now: number): Subscription {
  const name = e.name ?? e.account;
  const many = e.groups.length > 1;
  const windows = e.groups.flatMap((g) =>
    g.windows.map((raw) => {
      const w = windowFuel(raw, now);
      return finish({
        key: `${e.engine}\n${g.group}\n${w.window}`, label: w.label, group: many ? g.group : null,
        hint: g.models.length
          ? `Подписка ${name} у ${e.title}: один лимит на модели группы «${g.group}» (${g.models.length})`
          : `Группа «${g.group}». Список моделей неизвестен. Порог запуска к этой группе пока не применяется.`,
        state: w.expired ? "expired" : "live", pct: w.pct, at: w.at, source: e.title, resetsAt: w.resetsAt, ms: raw.ms, stale: w.stale, pace: w.pace,
        runsOutAt: w.runsOutAt, atReset: w.atReset, guard: g.models.length ? (e.guardPct ?? null) : null, above: aboveAsks(name), models: g.models, history: raw.history ?? [],
      });
    }),
  );
  return { id: e.engine, name, program: e.title, windows, probe: e.probe, at: e.probe.lastAt ?? (Math.max(0, ...windows.map((w) => w.at ?? 0)) || null) };
}

/**
 * Лимиты включённых подписок одним списком, в порядке программ ядра. Программы без лимита и выключенные сюда не попадают:
 * запуски на них не идут, и беречь в Jarvis нечего. Новая программа с лимитом встаёт сама.
 */
export function subscriptions(l: Limits | null | undefined, now: number, ownName: string, programs: readonly Pick<EngineInfo, "id" | "title" | "name" | "on">[]): Subscription[] {
  return programs.flatMap((p) => {
    if (!p.on) return [];
    if (p.id === PLAIN) return [plainSub(l, now, p.name ?? p.title, p.title, ownName)];
    const e = l?.engines?.find((x) => x.engine === p.id);
    return e ? [engineSub(e, now)] : [];
  });
}

/**
 * Чем кончилось «Уточнить», словами для острова. Судим по каждой включённой подписке отдельно: ответ ядра говорит только
 * о программе PLAIN, и пока она выключена, он всегда «не вышло», хотя остальные лимиты уже свежие.
 */
export function probeNews(l: Limits, now: number, ownName: string, programs: readonly Pick<EngineInfo, "id" | "title" | "name" | "on">[], plainError: string | null): { tone: "lime" | "amber" | "coral"; title: string; detail: string } {
  const said = subscriptions(l, now, ownName, programs).map((s) => {
    const why = s.id === PLAIN ? (plainError ?? (l.weekly ? null : "процента в ответе нет")) : s.probe.lastError;
    const w = worstWindow([s])?.win;
    return { bad: !!why, text: why ? `${s.name}: ${why}` : w ? `${s.name} ${Math.round(w.pct)}% (${w.label})` : `${s.name}: процента пока нет` };
  });
  const bad = said.filter((x) => x.bad).length;
  const detail = [...said].sort((a, b) => Number(b.bad) - Number(a.bad)).map((x) => x.text).join(" · ");
  if (!bad) return { tone: "lime", title: "Лимиты уточнены", detail };
  return bad < said.length ? { tone: "amber", title: "Уточнены не все лимиты", detail } : { tone: "coral", title: "Не удалось уточнить лимиты", detail };
}

/** Окно ближе всех к краю среди измеренных (наибольший score); null — ни одного нынешнего замера. */
export function worstWindow(subs: readonly Subscription[]): { sub: Subscription; win: FuelWindow } | null {
  let best: { sub: Subscription; win: FuelWindow } | null = null;
  for (const sub of subs) for (const win of sub.windows) {
    if (win.models && !win.models.length) continue;
    if (win.state === "live" && (!best || win.score > best.win.score)) best = { sub, win };
  }
  return best;
}

function gauge(w: Reading, resetsAt: number | null, now: number): Fuel {
  // Замер из прошлой недели — процент неизвестен; та же функция, что у порогов ядра (weeklyPct в core/limits.ts)
  const beforeReset = !readingFresh({ window: "weekly", at: w.at, resetsAt }, now);
  return { pct: w.pct, at: w.at, source: w.source, stale: now - w.at > 6 * 3600e3, resetsAt, ...forecast({ ...w, resetsAt }, WEEK, !beforeReset, now), beforeReset, periodStart: resetsAt ? resetsAt - WEEK : null };
}

export interface DayCell {
  key: string;
  t: number;
  replies: number;
  sessions: number;
  level: 0 | 1 | 2 | 3 | 4;
  future: boolean;
}

/** Сетка активности: weeks колонок по 7 дней (пн–вс), последняя колонка — текущая неделя. */
export function activityGrid(days: Record<string, { replies: number; sessions: number }>, weeks: number, now: number) {
  const today = new Date(now);
  today.setHours(12, 0, 0, 0);
  const dow = (today.getDay() + 6) % 7; // пн = 0
  const start = new Date(today);
  start.setDate(today.getDate() - dow - (weeks - 1) * 7);
  const values = Object.values(days).map((d) => d.replies).filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p: number) => values[Math.floor(p * (values.length - 1))] ?? 1;
  const [q1, q2, q3] = [q(0.25), q(0.5), q(0.8)];
  const cols: DayCell[][] = [];
  let total = 0, activeDays = 0, best: DayCell | null = null;
  for (let w = 0; w < weeks; w++) {
    const col: DayCell[] = [];
    for (let d = 0; d < 7; d++) {
      const dt = new Date(start);
      dt.setDate(start.getDate() + w * 7 + d);
      const key = dayKey(dt.getTime());
      const v = days[key] ?? { replies: 0, sessions: 0 };
      const future = dt.getTime() > today.getTime();
      const level = (v.replies === 0 ? 0 : v.replies <= q1 ? 1 : v.replies <= q2 ? 2 : v.replies <= q3 ? 3 : 4) as DayCell["level"];
      const cell = { key, t: dt.getTime(), replies: v.replies, sessions: v.sessions, level, future };
      if (!future) {
        total += v.replies;
        if (v.replies) activeDays++;
        if (!best || v.replies > best.replies) best = cell;
      }
      col.push(cell);
    }
    cols.push(col);
  }
  return { cols, total, activeDays, best, ...streaks(days, today) };
}

/** Текущая серия (если сегодня пусто — считается со вчера) и самая длинная за всю историю. */
export function streaks(days: Record<string, { replies: number }>, today: Date): { streak: number; longest: number } {
  const active = (d: Date) => (days[dayKey(d.getTime())]?.replies ?? 0) > 0;
  const cur = new Date(today);
  if (!active(cur)) cur.setDate(cur.getDate() - 1);
  let streak = 0;
  while (active(cur)) {
    streak++;
    cur.setDate(cur.getDate() - 1);
  }
  const keys = Object.keys(days).filter((k) => days[k]!.replies > 0).sort();
  let longest = 0, run = 0, prev = 0;
  for (const k of keys) {
    const t = Date.parse(k + "T12:00:00");
    run = prev && Math.round((t - prev) / 86400e3) === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = t;
  }
  return { streak, longest };
}
