// Лимит подписки из официальных источников, у каждого показания — время замера:
// 1) история процентов, которую сам пишет десктоп Claude (plan-usage-history.json, бывает несвежей);
// 2) снимки статус-бара терминальных сессий (их пишет обёртка в ~/.claude/statusline.js);
// 3) rate_limit_event запусков панели: приходит сам, вместе с ответами модели;
// 4) запрос использования у самого Claude Code (get_usage в Agent SDK — те же данные, что в его окне /usage):
//    без вызова модели, с отдельной строкой на модель, у которой свой недельный лимит (Fable);
// 5) запасная проба: один минимальный запрос к самой лёгкой модели реестра без контекста, в ответ — rate_limit_event.
import fsp from "node:fs/promises";
import path from "node:path";
import type { Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { fail } from "./errors.ts";
import { paths } from "./paths.ts";
import { cleanEnv } from "./env.ts";
import { DamagedFile, keepBroken, readJson as readData, writeAtomic } from "./files.ts";
import { PROBE_MODEL, claudeQuota, sdk, serviceProcess, type SdkQuery } from "./engines/claude.ts";
import type { EngineLimit } from "./engines/types.ts";
import { QUOTA_WINDOWS, readingFresh, type QuotaSignal } from "./quota.ts";

// Окна и свежесть замера живут в core/quota.ts (их считает и панель); прежние имена — для вызывающих из limits.ts
export { readingFresh };
export const ENGINE_WINDOWS = QUOTA_WINDOWS;

export interface Reading {
  pct: number; // 0..100
  at: number;
  source: "desktop" | "statusline" | "probe" | "run" | "usage";
}

/** Недельный лимит отдельной модели: считается рядом с общим недельным, сбрасывается по своему времени. */
export interface ModelLimit extends Reading {
  /** Имя модели, как его называет Claude Code («Fable»). */
  name: string;
  resetsAt: number | null;
}

/** Замер одного окна группы лимита у движка не по умолчанию. pct — израсходовано (100 − остаток), как у лимитов Claude. */
export interface EngineReading {
  engine: string;
  group: string;
  /** Модели группы — полные id («antigravity/gemini-4-neon»), как их отдал движок в этом замере. */
  models: string[];
  window: string;
  pct: number;
  at: number;
  resetsAt: number | null;
}

/** Включённый движок с лимитом подписки (Engines.limited) и его порог (guardPctOf в core/control.ts). */
export interface LimitEngine {
  id: string;
  title: string;
  account: string;
  /** Подписка, как её зовёт человек: «Gemini». */
  name?: string;
  guardPct?: number;
}

/** Строки лимита одного движка для панели и Джарвиса. groups пуст — ещё не измерен. */
export interface EngineLimitsView {
  engine: string;
  title: string;
  account: string;
  /** Подписка словами человека («Gemini», «ChatGPT»); title — программа. */
  name: string;
  /** Порог лимита программы (%): не ниже него исполнители на её моделях не запускаются без карточки. null — не передан. */
  guardPct: number | null;
  groups: {
    group: string;
    models: string[];
    /** history — процент окна во времени за три недели (точка на каждое изменение), для графика «Монитора». */
    windows: { window: string; label: string; ms: number | null; pct: number; at: number; resetsAt: number | null; fresh: boolean; history: { t: number; pct: number }[] }[];
  }[];
  probe: { running: boolean; lastError: string | null; lastAt: number | null };
}

/** Сколько хранится история окон движков: три недели графика и день запаса. */
const ENGINE_HISTORY_MS = 22 * 24 * 3600e3;
/** Точек на окно не больше этого: на пятичасовом окне замер бывает после каждого хода исполнителя. */
const ENGINE_HISTORY_MAX = 400;

/**
 * Процент лимита группы, к которой относится модель запуска: большее из свежих окон. null — модель ни в одной группе,
 * замера нет или все окна старые: неизвестное не блокирует.
 */
export function groupPct(views: readonly EngineLimitsView[], model: string, now = Date.now()): { pct: number; group: string; account: string } | null {
  let max: { pct: number; group: string; account: string } | null = null;
  for (const v of views) {
    for (const g of v.groups) {
      if (!g.models.includes(model)) continue;
      for (const w of g.windows)
        if (readingFresh(w, now) && (!max || w.pct > max.pct)) max = { pct: w.pct, group: g.group, account: v.account };
    }
  }
  return max;
}

/**
 * Окно лимита одной строкой: программа, группа, окно и последний замер. Будильники (core/alarms.ts) ищут окно по модели
 * и id окна на каждом тике: имена групп и окон — строки самих программ. fresh — замер из нынешнего окна (readingFresh).
 */
export interface LimitWindow {
  engine: string;
  group: string;
  window: string;
  label: string;
  /** Модели группы полными id, как их отдала программа. Пусто при whole — состав окна задаёт программа модели. */
  models: string[];
  /**
   * Окно всей подписки программы (у Claude Code — списка моделей в замере нет): в него входит любая модель программы
   * engine, а при own — только модели с этим своим лимитом (ownLimit реестра, совпадение по вхождению, как у modelPct).
   */
  whole?: true;
  own?: string;
  pct: number;
  at: number;
  resetsAt: number | null;
  fresh: boolean;
}

/** Входит ли модель (программа engine, свой лимит own) в окно. */
export function windowHas(w: LimitWindow, model: string, engine: string, own: string | null): boolean {
  if (w.models.includes(model)) return true;
  if (!w.whole || w.engine !== engine) return false;
  return w.own ? !!own && w.own.toLowerCase().includes(own.trim().toLowerCase()) : true;
}

/** Лимит программы по умолчанию (Claude Code) для будильников: id программы, подпись группы и последние замеры. */
export interface WholeLimits {
  engine: string;
  /** Подпись группы — название подписки из реестра движка, не из кода ядра. */
  title: string;
  limits: Pick<Limits, "weekly" | "fiveHour" | "resetsAt" | "models">;
}

/**
 * Плоский список окон лимита: строки движков, которые отдают лимит сами, и окна программы по умолчанию — свои лимиты
 * моделей (первыми: у модели со своим лимитом недельное окно ищется сначала среди них), «5 часов» и общая неделя.
 */
export function limitWindows(views: readonly EngineLimitsView[], whole: WholeLimits | null = null, now = Date.now()): LimitWindow[] {
  const own: LimitWindow[] = [];
  const shared: LimitWindow[] = [];
  if (whole) {
    const { engine, title, limits: l } = whole;
    const one = (window: string, group: string, r: { pct: number; at: number }, resetsAt: number | null, extra: { own?: string } = {}): LimitWindow => ({
      engine, group, window, label: ENGINE_WINDOWS[window]?.label ?? window, models: [], whole: true, ...extra, pct: r.pct, at: r.at, resetsAt, fresh: readingFresh({ window, at: r.at, resetsAt }, now),
    });
    for (const m of l.models) own.push(one("weekly", m.name, m, m.resetsAt, { own: m.name }));
    if (l.fiveHour) shared.push(one("5h", title, l.fiveHour, l.fiveHour.resetsAt));
    if (l.weekly) shared.push(one("weekly", title, l.weekly, l.resetsAt));
  }
  const engines = views.flatMap((v) =>
    v.groups.flatMap((g) =>
      g.windows.map((w) => ({ engine: v.engine, group: g.group, window: w.window, label: w.label, models: g.models, pct: w.pct, at: w.at, resetsAt: w.resetsAt, fresh: readingFresh({ window: w.window, at: w.at, resetsAt: w.resetsAt }, now) })),
    ),
  );
  return [...own, ...shared, ...engines];
}

/** Пятичасовое окно Claude: срок сброса знают rate_limit_event, запрос использования и статус-бар; история десктопа — нет. */
export type FiveHour = Reading & { resetsAt: number | null };

export interface Limits {
  weekly: Reading | null;
  fiveHour: FiveHour | null;
  resetsAt: number | null; // ближайший сброс недельного окна, мс
  /** Последний замер по каждой модели со своим недельным лимитом. Пусто — ещё не измерен. */
  models: ModelLimit[];
  /** Лимиты включённых движков не по умолчанию, которые их отдают. Выключенного движка здесь нет. */
  engines: EngineLimitsView[];
  /** Пороги Claude (%): общий недельный (limitGuardPct) и своего лимита старшей модели (topGuardPct, нет — общий). null — не переданы. */
  guards: { weekly: number; model: number } | null;
  history: { t: number; pct: number }[]; // недельный процент во времени, для графика
  probe: { running: boolean; lastError: string | null; lastAt: number | null };
}


const WEEK = QUOTA_WINDOWS.weekly!.ms;

/** Замер недельного окна (общего или своего лимита модели) из нынешней недели. resetsAt — ближайший сброс (readLimits). */
export const weekFresh = (r: { at: number }, resetsAt: number | null, now = Date.now()) => readingFresh({ window: "weekly", at: r.at, resetsAt }, now);

/**
 * Нынешний общий недельный процент Claude или null: не измерен либо замер из прошлой недели (97 % до сброса после
 * сброса — «неизвестно»). Один источник для порогов ядра, live_state и очереди.
 */
export function weeklyPct(l: Pick<Limits, "weekly" | "resetsAt"> | null | undefined, now = Date.now()): number | null {
  return l?.weekly && weekFresh(l.weekly, l.resetsAt, now) ? l.weekly.pct : null;
}

/**
 * Нынешний процент своего недельного лимита модели по имени лимита из реестра движка или null: не измерен либо замер
 * старше окна. Неизвестное нулём не подменяется. Имя в ответе на запрос использования приходит с сервера и может быть
 * длиннее имени реестра («Fable 5.2 weekly»): совпадение — по вхождению, без регистра, как было до реестра.
 */
export function modelPct(models: readonly ModelLimit[], name: string, now = Date.now()): number | null {
  const want = name.trim().toLowerCase();
  const m = want ? models.find((x) => x.name.toLowerCase().includes(want)) : undefined;
  return m && weekFresh(m, m.resetsAt, now) ? m.pct : null;
}
const probeFile = path.join(paths.data, "limits-probe.json");

type Source = "probe" | "run" | "usage";
type Window = { pct: number; resetsAt: number | null };
type ModelWindow = Window & { name: string };

interface ProbeLog {
  readings: { at: number; pct: number; resetsAt: number | null; source?: Source }[];
  /** Последний замер по каждой модели; ключ — имя в нижнем регистре. */
  models?: Record<string, { name: string; at: number; pct: number; resetsAt: number | null; source: Source }>;
  /** Последний замер пятичасового окна Claude: процент и срок сброса из событий запусков и запроса использования. */
  fiveHour?: { at: number; pct: number; resetsAt: number | null; source: Source };
  /** Последний замер каждого окна каждой группы лимита у движков не по умолчанию; ключ — движок, группа и окно. */
  engines?: Record<string, EngineReading>;
  /** История процента тех же окон: точка [мс, %] на каждое изменение, за ENGINE_HISTORY_MS; ключ — как у engines. */
  engineHistory?: Record<string, [number, number][]>;
}

/** Показания одного замера. Нет поля — источник про это окно ничего не сказал. */
export interface Measured {
  weekly?: Window | null;
  fiveHour?: Window | null;
  models?: ModelWindow[];
}

// Запись идёт по очереди: событие лимита шлёт каждый запуск, и две записи «прочитал — дописал — сохранил» разом теряли бы одну.
let writing: Promise<void> = Promise.resolve();

/** Журнал перед дозаписью. Повреждённый откладывается копией; занятый — исключение: запись поверх стёрла бы историю. */
function openLog(file: string): ProbeLog {
  let log: ProbeLog | null = null;
  try {
    log = readData(file) as ProbeLog | null;
  } catch (e) {
    if (!(e instanceof DamagedFile)) throw e;
    console.warn(`[limits] ${e.message}; копия рядом — ${keepBroken(file)}, замеры начинаются заново`);
  }
  return { ...log, readings: Array.isArray(log?.readings) ? log.readings : [] };
}

/** Записать показания: из запроса использования, из пробы или из rate_limit_event запуска в панели (бесплатно, приходит само). */
export function recordReadings(m: Measured, source: Source, file = probeFile): Promise<void> {
  const next = writing.then(async () => {
    const log = openLog(file);
    const now = Date.now();
    let changed = false;
    const last = log.readings.at(-1);
    // Запуски шлют событие на каждый запрос: одинаковые показания чаще раза в минуту не копим.
    if (m.weekly && !(last && last.pct === m.weekly.pct && now - last.at < 60e3)) {
      log.readings.push({ at: now, pct: m.weekly.pct, resetsAt: m.weekly.resetsAt, source });
      log.readings = log.readings.slice(-500);
      changed = true;
    }
    for (const w of m.models ?? []) {
      const key = w.name.toLowerCase();
      const prev = log.models?.[key];
      if (prev && prev.pct === w.pct && now - prev.at < 60e3) continue;
      log.models = { ...log.models, [key]: { name: w.name, at: now, pct: w.pct, resetsAt: w.resetsAt ?? prev?.resetsAt ?? null, source } };
      changed = true;
    }
    const fh = m.fiveHour;
    const prevFh = log.fiveHour;
    if (fh && !(prevFh && prevFh.pct === fh.pct && prevFh.resetsAt === (fh.resetsAt ?? prevFh.resetsAt) && now - prevFh.at < 60e3)) {
      // Срок держится от прежнего замера того же окна, если новый его не прислал
      const keep = prevFh?.resetsAt && prevFh.resetsAt > now ? prevFh.resetsAt : null;
      log.fiveHour = { at: now, pct: fh.pct, resetsAt: fh.resetsAt ?? keep, source };
      changed = true;
    }
    if (changed) writeAtomic(file, JSON.stringify(log));
  });
  writing = next.catch(() => undefined);
  return next;
}

/**
 * Записать замер движка: строка на окно группы, остаток становится израсходованным процентом. Окно, которого в ответе
 * нет, остаётся прежним замером со своим временем — нулём не подменяется и по возрасту помечается старым. Список моделей
 * группы приходит не с каждым ответом: пустой прежнего не стирает, иначе порог группы перестал бы находить свои модели.
 */
export function recordEngineReadings(engine: string, list: readonly EngineLimit[], file = probeFile, now = Date.now()): Promise<void> {
  const next = writing.then(async () => {
    const log = openLog(file);
    const engines = { ...log.engines };
    const history = { ...log.engineHistory };
    for (const l of list) {
      if (typeof l.remainingPct !== "number" || !Number.isFinite(l.remainingPct) || !l.group || !l.window) continue;
      const pct = Math.round((100 - Math.max(0, Math.min(100, l.remainingPct))) * 10) / 10;
      const group = l.group.slice(0, 80), window = l.window.slice(0, 20);
      const key = `${engine}\n${group}\n${window}`;
      engines[key] = { engine, group, models: l.models.length ? l.models.slice(0, 40) : (engines[key]?.models ?? []), window, pct, at: now, resetsAt: l.resetsAt };
      // Ступенька держится до следующей точки: тот же процент новой точки не требует
      const pts = (Array.isArray(history[key]) ? history[key] : []).filter((p) => Array.isArray(p) && now - p[0] < ENGINE_HISTORY_MS);
      if (pts.at(-1)?.[1] !== pct) pts.push([now, pct]);
      history[key] = pts.slice(-ENGINE_HISTORY_MAX);
    }
    log.engines = engines;
    log.engineHistory = history;
    writeAtomic(file, JSON.stringify(log));
  });
  writing = next.catch(() => undefined);
  return next;
}

/**
 * Когда и как ядро спрашивало лимит каждого движка: идёт ли запрос, последняя ошибка словами. Живёт в памяти ядра:
 * после перезапуска само ничего не спрашивается. now — подмена часов в проверках.
 */
export class EngineLimitProbe {
  private state = new Map<string, { askedAt: number; running: Promise<boolean> | null; lastError: string | null }>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  status(id: string): { running: boolean; lastError: string | null } {
    const s = this.state.get(id);
    return { running: !!s?.running, lastError: s?.lastError ?? null };
  }

  /**
   * Лимит, который программа отдала по чужому запросу (консультант той же подписки): тот же замер, что свой.
   * Свой запрос, который сейчас идёт, запишет его сам — второй записи нет.
   */
  async noted(id: string, list: readonly EngineLimit[], file?: string): Promise<void> {
    const s = this.state.get(id);
    if (s?.running || !list.length) return;
    await recordEngineReadings(id, list, file, this.now());
    if (s) s.lastError = null;
  }

  /**
   * Спросить лимит у движка и записать. minGapMs — не чаще: фоновые запросы (включение движка, ход его исполнителя)
   * идут с промежутком, кнопка владельца — без. Идущий запрос не дублируется. onStart — панели показать «идёт замер».
   * Возвращает true, если замер записан.
   */
  refresh(id: string, ask: () => Promise<EngineLimit[] | null>, opts: { minGapMs?: number; file?: string; onStart?: () => void } = {}): Promise<boolean> {
    const s = this.state.get(id) ?? { askedAt: 0, running: null, lastError: null };
    if (s.running) return s.running;
    if (opts.minGapMs && s.askedAt && this.now() - s.askedAt < opts.minGapMs) return Promise.resolve(false);
    this.state.set(id, s);
    s.askedAt = this.now();
    s.running = (async () => {
      try {
        const list = await ask();
        if (!list?.length) throw fail("Программа не отдала остаток лимита: не ответила вовремя или ответ незнаком. Прежний замер остаётся со своим временем.", 502);
        await recordEngineReadings(id, list, opts.file, this.now());
        s.lastError = null;
        return true;
      } catch (e) {
        s.lastError = ((e as Error).message || "сбой программы").slice(0, 300);
        return false;
      } finally {
        s.running = null;
      }
    })();
    opts.onStart?.();
    return s.running;
  }
}

/** Строки лимита включённых движков из записанных замеров: только перечисленные движки, выключенного нет. */
function engineViews(stored: ProbeLog | null, engines: readonly LimitEngine[], probe: EngineLimitProbe | undefined, now: number): EngineLimitsView[] {
  const all = Object.values(stored?.engines ?? {}).filter((r) => r && typeof r.engine === "string" && typeof r.pct === "number" && typeof r.at === "number" && Array.isArray(r.models));
  const history = (r: EngineReading) =>
    (stored?.engineHistory?.[`${r.engine}\n${r.group}\n${r.window}`] ?? [])
      .filter((p) => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number" && now - p[0] < ENGINE_HISTORY_MS)
      .map(([t, pct]) => ({ t, pct }));
  return engines.map((e) => {
    const mine = all.filter((r) => r.engine === e.id);
    const groups = new Map<string, EngineLimitsView["groups"][number]>();
    for (const r of mine.sort((a, b) => a.at - b.at)) {
      const g = groups.get(r.group) ?? { group: r.group, models: [], windows: [] };
      g.models = r.models; // состав группы — по последнему замеру
      g.windows.push({ window: r.window, label: ENGINE_WINDOWS[r.window]?.label ?? r.window, ms: ENGINE_WINDOWS[r.window]?.ms ?? null, pct: r.pct, at: r.at, resetsAt: r.resetsAt, fresh: readingFresh(r, now), history: history(r) });
      groups.set(r.group, g);
    }
    for (const g of groups.values()) g.windows.sort((a, b) => (a.ms ?? Infinity) - (b.ms ?? Infinity));
    const lastAt = mine.length ? Math.max(...mine.map((r) => r.at)) : null;
    return {
      engine: e.id, title: e.title, account: e.account, name: e.name ?? e.account, guardPct: e.guardPct ?? null,
      groups: [...groups.values()], probe: { ...(probe?.status(e.id) ?? { running: false, lastError: null }), lastAt },
    };
  });
}

let probeState: Limits["probe"] = { running: false, lastError: null, lastAt: null };

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function freshest(...rs: (Reading | null)[]): Reading | null {
  return rs.reduce<Reading | null>((best, r) => (r && (!best || r.at > best.at) ? r : best), null);
}

/**
 * Пятичасовое окно из всех источников: процент — самого свежего замера; срок — его же, а если он без срока (история
 * десктопа) — будущий срок другого источника, в окно которого этот замер попадает. Иначе срок неизвестен.
 */
export function fiveHourOf(rs: readonly (FiveHour | null)[]): FiveHour | null {
  const best = rs.reduce<FiveHour | null>((b, r) => (r && (!b || r.at > b.at) ? r : b), null);
  if (!best || best.resetsAt) return best;
  const len = ENGINE_WINDOWS["5h"]!.ms;
  const other = rs.find((r) => r?.resetsAt && r.resetsAt > best.at && r.resetsAt - len <= best.at);
  return { ...best, resetsAt: other?.resetsAt ?? null };
}

/** Время сброса прошло — окно недельное, сдвигаем на 7 дней: показание при этом остаётся прежним и помечается в панели. */
function nextReset(at: number | null, now: number): number | null {
  let r = at;
  while (r && r < now) r += WEEK;
  return r;
}

/**
 * engines — включённые движки не по умолчанию с лимитом и порогом (limitEngines в core/control.ts), probe — состояние их
 * запросов, guards — пороги Claude из настроек: панель рисует их на шкалах.
 */
export async function readLimits(file = probeFile, engines: readonly LimitEngine[] = [], probe?: EngineLimitProbe, guards: Limits["guards"] = null): Promise<Limits> {
  const desk = await readJson<{ samples?: { t: number; u?: { sd?: number; fh?: number } }[] }>(paths.planUsage);
  const samples = desk?.samples ?? [];
  const lastSd = samples.findLast((s) => typeof s.u?.sd === "number");
  const lastFh = samples.findLast((s) => typeof s.u?.fh === "number");

  // Статус-бар: лимиты относятся к аккаунту, берём самый свежий снимок любой сессии.
  let slWeek: Reading | null = null, slFive: FiveHour | null = null, slReset: number | null = null;
  try {
    for (const f of await fsp.readdir(paths.statusline)) {
      if (!f.endsWith(".json")) continue;
      const s = await readJson<{ receivedAt: number; data?: { rate_limits?: Record<string, { used_percentage?: number; resets_at?: number }> } }>(path.join(paths.statusline, f));
      const rl = s?.data?.rate_limits;
      if (!s || !rl) continue;
      if (typeof rl.seven_day?.used_percentage === "number" && (!slWeek || s.receivedAt > slWeek.at)) {
        slWeek = { pct: rl.seven_day.used_percentage, at: s.receivedAt, source: "statusline" };
        if (rl.seven_day.resets_at) slReset = rl.seven_day.resets_at * 1000;
      }
      if (typeof rl.five_hour?.used_percentage === "number" && (!slFive || s.receivedAt > slFive.at)) {
        slFive = { pct: rl.five_hour.used_percentage, at: s.receivedAt, source: "statusline", resetsAt: rl.five_hour.resets_at ? rl.five_hour.resets_at * 1000 : null };
      }
    }
  } catch {
    // папки ещё нет: терминальных сессий со статус-баром не было
  }

  const stored = await readJson<ProbeLog>(file);
  const log = stored?.readings ?? [];
  const lastProbe = log.at(-1);
  const now = Date.now();

  const weekly = freshest(
    lastSd ? { pct: lastSd.u!.sd!, at: lastSd.t, source: "desktop" } : null,
    slWeek,
    lastProbe ? { pct: lastProbe.pct, at: lastProbe.at, source: lastProbe.source ?? "probe" } : null,
  );
  const fiveHour = fiveHourOf([lastFh ? { pct: lastFh.u!.fh!, at: lastFh.t, source: "desktop", resetsAt: null } : null, slFive, stored?.fiveHour && typeof stored.fiveHour.pct === "number" ? stored.fiveHour : null]);

  // Время сброса знают статус-бар, проба, запрос использования и события запусков.
  const resetsAt = nextReset([slReset, lastProbe?.resetsAt ?? null].filter((x): x is number => !!x).sort((a, b) => b - a)[0] ?? null, now);

  const models = Object.values(stored?.models ?? {})
    .filter((m) => m && typeof m.name === "string" && typeof m.pct === "number" && typeof m.at === "number")
    .map((m): ModelLimit => ({ name: m.name, pct: m.pct, at: m.at, source: m.source, resetsAt: nextReset(m.resetsAt, now) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const history = [
    ...samples.filter((s) => typeof s.u?.sd === "number").map((s) => ({ t: s.t, pct: s.u!.sd! })),
    ...log.map((r) => ({ t: r.at, pct: r.pct })),
  ].sort((a, b) => a.t - b.t);

  return { weekly, fiveHour, resetsAt, models, engines: engineViews(stored, engines, probe, now), guards, history, probe: { ...probeState, lastAt: lastProbe?.at ?? null } };
}

// ---------- сигнал квоты запуска ----------

/**
 * Показания из сигнала квоты движка Claude: общее недельное окно и окна своих лимитов моделей (имя лимита дал адаптер
 * по реестру). Окно без процента в показания не идёт: неизвестное нулём не подменяется.
 */
export function quotaReadings(s: QuotaSignal): Measured {
  const read = (w: QuotaSignal["windows"][number] | undefined): Window | null => (w && w.usedPct !== null ? { pct: w.usedPct, resetsAt: w.resetsAtMs } : null);
  const models: ModelWindow[] = s.windows.flatMap((w) => (w.own && read(w) ? [{ name: w.own, ...read(w)! }] : []));
  const fiveHour = read(s.windows.find((w) => w.id === "5h" && !w.own));
  return { weekly: read(s.windows.find((w) => w.id === "weekly" && !w.own)), ...(fiveHour ? { fiveHour } : {}), models };
}

// ---------- запрос использования ----------

type QueryFn = (p: { prompt: AsyncIterable<SDKUserMessage>; options: Record<string, unknown> }) => Query;

const pctOf = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v * 10) / 10 : null);
const timeOf = (v: unknown): number | null => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};

/**
 * Показания из ответа Claude Code на запрос использования (SDKControlGetUsageResponse). Форма ответа объявлена
 * экспериментальной: всё, чего в ней не оказалось, остаётся неизвестным, а не нулём.
 */
export function usageReadings(reply: unknown): Measured {
  const rl = (reply as { rate_limits?: Record<string, any> | null } | null)?.rate_limits;
  if (!rl || typeof rl !== "object") return {};
  const week = pctOf(rl.seven_day?.utilization);
  const out: Measured = {};
  if (week !== null) out.weekly = { pct: week, resetsAt: timeOf(rl.seven_day?.resets_at) };
  const five = pctOf(rl.five_hour?.utilization);
  if (five !== null) out.fiveHour = { pct: five, resetsAt: timeOf(rl.five_hour?.resets_at) };
  if (Array.isArray(rl.model_scoped)) {
    out.models = [];
    for (const m of rl.model_scoped) {
      const pct = pctOf(m?.utilization);
      const name = typeof m?.display_name === "string" ? m.display_name.replace(/\s+/g, " ").trim().slice(0, 40) : "";
      if (name && pct !== null) out.models.push({ name, pct, resetsAt: timeOf(m.resets_at) });
    }
  }
  return out;
}

/**
 * Спросить у Claude Code использование подписки. Модель не вызывается: процесс поднимается без сообщения,
 * отвечает на служебный запрос и закрывается. К сервису обращается сам Claude Code своим входом — токен ядро не видит.
 */
export async function askUsage(query: QueryFn = sdk as unknown as QueryFn): Promise<Measured> {
  await fsp.mkdir(paths.data, { recursive: true });
  const reply = await serviceProcess(query as unknown as SdkQuery, (q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), 25e3, "Claude Code не ответил на запрос использования");
  return usageReadings(reply);
}

let usageAt = 0;
let usageRunning: Promise<boolean> | null = null;

/**
 * Обновить показания запросом использования. minGapMs — не чаще: фоновое обновление идёт вслед за событиями запусков,
 * а не по таймеру. Возвращает true, если общий недельный процент получен и записан.
 */
export function refreshUsage(opts: { minGapMs?: number; query?: QueryFn; file?: string } = {}): Promise<boolean> {
  if (usageRunning) return usageRunning;
  if (opts.minGapMs && Date.now() - usageAt < opts.minGapMs) return Promise.resolve(false);
  usageAt = Date.now();
  usageRunning = (async () => {
    try {
      const m = await askUsage(opts.query);
      await recordReadings(m, "usage", opts.file);
      return !!m.weekly;
    } catch {
      return false;
    } finally {
      usageRunning = null;
    }
  })();
  return usageRunning;
}

// ---------- кнопка «Уточнить» ----------

/**
 * Уточнить лимит по действию владельца. Сначала запрос использования (без вызова модели, с лимитом Fable);
 * если Claude Code на него не ответил — запасная проба: один минимальный запрос к самой лёгкой модели реестра.
 */
export async function probeLimits(opts: { query?: QueryFn; file?: string; fallback?: () => Promise<Measured> } = {}): Promise<{ ok: boolean; error?: string }> {
  if (probeState.running) return { ok: false, error: "Проба уже идёт" };
  probeState = { ...probeState, running: true, lastError: null };
  try {
    if (!(await refreshUsage(opts))) {
      await recordReadings(await (opts.fallback ?? lightProbe)(), "probe", opts.file);
    }
    probeState = { running: false, lastError: null, lastAt: Date.now() };
    return { ok: true };
  } catch (e) {
    probeState = { running: false, lastError: (e as Error).message, lastAt: probeState.lastAt };
    return { ok: false, error: (e as Error).message };
  }
}

const PROBE_MS = 45e3;

/**
 * Один минимальный запрос: около 2 тысяч токенов самой лёгкой модели (PROBE_MODEL), без CLAUDE.md, скиллов, MCP и
 * инструментов. Программа та же, что у запусков (sdk): «claude» из PATH может быть другой версии или не быть вовсе.
 * query, dir — подмена в проверках.
 */
export async function lightProbe(o: { query?: SdkQuery; dir?: string } = {}): Promise<Measured> {
  const dir = o.dir ?? path.join(paths.data, "probe");
  await fsp.mkdir(dir, { recursive: true });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PROBE_MS);
  const options = {
    cwd: dir, model: PROBE_MODEL, env: cleanEnv(), settingSources: [], strictMcpConfig: true, mcpServers: {}, tools: [], skills: [],
    persistSession: false, maxTurns: 1, systemPrompt: "Reply with ok.", abortController: abort,
  };
  try {
    for await (const m of (o.query ?? (sdk as SdkQuery))({ prompt: "ok", options })) {
      const msg = m as Record<string, any>;
      if (msg.type === "system" && msg.subtype === "init" && msg.apiKeySource && msg.apiKeySource !== "none") throw fail("проба пошла бы через ключ API — остановлена", 502);
      if (msg.type !== "rate_limit_event") continue;
      const got = quotaReadings(claudeQuota(msg.rate_limit_info));
      if (got.weekly) return got;
    }
  } catch (e) {
    if (abort.signal.aborted) throw fail("Claude Code не ответил на пробу лимита", 502);
    throw e;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
  throw fail("Claude Code не прислал событие лимита", 502);
}
