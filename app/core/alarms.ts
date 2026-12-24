// Будильники ведущих: ведущий ставит условие (время, порог окна лимита, сброс окна), ядро само следит за ним и будит
// ведущего ходом, когда оно сбылось. Случай, ради которого модуль появился (мастерская, 13.12): на пороге окна
// Codex мягко остановить работающих исполнителей, после подтверждённого сброса — один ход ведущего с их отчётами.
//
// На пороге модель не зовётся: ядро останавливает исполнителей само, ход ведущего у порога тратил бы тот же лимит.
// Ведущий просыпается после сброса. Модуль не знает о движках, запусках и ленте: всё это даёт ядро через AlarmHost
// (как Lead/LeadHost). Состояние пишется на диск до действия; будильники переживают перезапуск ядра и срабатывают сами
// (решение владельца 13.12, исключение из правила «после перезапуска ядро само ничего не запускает»), будильник по
// времени, просроченный за время простоя, уходит ведущему с первой репликой владельца.
// План и границы — docs/plans/alarms-plan.md и docs/boundaries/alarms.md.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { fail } from "./errors.ts";
import { writeAtomic } from "./files.ts";
import { windowHas, type LimitWindow } from "./limits.ts";
import { QUOTA_WINDOWS } from "./quota.ts";

/** Потолки (решение владельца 13.12): константы, в self_config их нет. */
export const ALARM_CAPS = { perLead: 4, total: 12, cycles: 6, ttlHours: 168, defaultTtlHours: 24, minAheadMs: 5 * 60e3, note: 300 } as const;
/** Будильник исполнителя для себя (Ф4): через сколько минут — от и до. */
export const RUN_MIN = { min: 1, max: 720 } as const;
/** Тик будильников: main.ts зовёт tick() с этим промежутком и после каждой смены замеров. */
export const ALARM_TICK_MS = 30e3;
/** Сброс подтверждён падением процента не меньше чем на столько пунктов: внутри окна расход не убывает. */
export const RESET_DROP = 5;
/** Промежутки замера у взведённого порога: далеко, ближе, у самого порога, на программе в Jarvis никто не работает. */
export const PROBE_GAPS = { far: 10 * 60e3, near: 3 * 60e3, edge: 90e3, idle: 15 * 60e3 } as const;
/** Проба сброса: первая — через 30 с после срока, дальше через 2, 5 и 10 минут, потом раз в 10 минут; срока нет — раз в 10 минут. */
export const RESET_STEPS = [30e3, 2 * 60e3, 5 * 60e3] as const;
const RESET_EVERY = 10 * 60e3;
/** Программа молчит на замер столько — уведомление владельцу; окно не находится столько — заметка ведущему. */
export const SILENT_MS = 3600e3;
export const MISSING_MS = 30 * 60e3;
/** Законченные будильники держатся в файле и панели сутки. */
const KEEP_MS = 24 * 3600e3;

export type AlarmWhen = { kind: "time"; atMs: number } | { kind: "window"; model: string; window: string; pct: number } | { kind: "reset"; model: string; window: string };

/**
 * armed — ждёт условия; latched — сработал и ждёт подтверждённого сброса окна (защёлка: второго срабатывания до сброса
 * нет); done — отработал все циклы; expired — истёк срок жизни; cancelled — снят ведущим, владельцем или закрытием помощника.
 */
export type AlarmPhase = "armed" | "latched" | "done" | "expired" | "cancelled";

/** Срабатывание: когда, процент и срок сброса окна на тот момент, кого ядро остановило. pct null — у будильника на сброс замера ещё не было. */
export interface AlarmHit {
  at: number;
  pct: number | null;
  resetsAt: number | null;
  runs: { id: string; title: string }[];
}

/**
 * Будильник. lead — чья вкладка (ставит и будится только она). gen — глубина автоцепочки хода, который его поставил:
 * ход по будильнику идёт на глубине gen + 1. engine — программа окна (по модели при постановке). В записи нет модели
 * запуска, режима и роли: поднять полномочия будильником нечем.
 * run — будильник исполнителя для себя (Ф4): только по времени, один на запуск; будит сам запуск, а не ведущего, lead —
 * его ведущий (вкладка, где будильник виден).
 */
export interface Alarm {
  id: string;
  lead: string;
  run?: { id: string; title: string };
  gen: number;
  note: string;
  createdAt: number;
  expiresAt: number;
  /** Сколько циклов осталось (срабатывание → сброс); у будильника по времени — один. */
  cycles: number;
  when: AlarmWhen;
  engine: string | null;
  do: "wake" | "pause";
  /** Разбудить и после сброса окна (у pause — всегда, когда кого-то остановил). */
  onReset: boolean;
  phase: AlarmPhase;
  hit?: AlarmHit;
  /** Сколько раз будил ведущего. */
  fired: number;
  endedAt?: number;
  /** Почему закончился — словами для панели. */
  why?: string;
  /** С какого времени окно не находится в замерах; заметка ведущему уже положена. */
  missingSince?: number;
  missingNoted?: boolean;
  /** Уведомление «программа не отвечает на замер» уже послано (снимается свежим замером). */
  silentNoted?: boolean;
}

/** Что ведущий пишет в инструменте alarm (плоские поля — их понимает и мост программ другого движка). */
export interface AlarmInput {
  note?: string;
  at?: string;
  inMin?: number;
  model?: string;
  window?: string;
  pct?: number;
  reset?: boolean;
  do?: "wake" | "pause";
  onReset?: boolean;
  cycles?: number;
  ttlHours?: number;
}

/** Правка владельца из панели (PATCH /api/alarms/:id). */
export interface AlarmPatch {
  pct?: number;
  at?: string;
  cycles?: number;
  ttlHours?: number;
}

type Tone = "plain" | "lime" | "amber" | "coral";

/** Что будильникам нужно от ядра. Больше они о ядре ничего не знают. */
export interface AlarmHost {
  now(): number;
  /** Окна лимита по последним замерам (limitWindows в core/limits.ts). */
  windows(): LimitWindow[];
  /** Полный id модели по ссылке ведущего («codex/tier:mid»); null — модели нет. */
  resolve(model: string): string | null;
  /** id программы модели. */
  engineOf(model: string): string;
  /** Свой лимит модели по реестру её программы («Fable»); null — модель тратит общий лимит подписки. */
  ownLimit(model: string): string | null;
  /** До какого времени модель закрыта отказом квоты (core/quota.ts: подписка программы и свой лимит модели); 0 — открыта. */
  quotaUntil(engine: string, model: string): number;
  /** Работает ли в Jarvis кто-то на моделях этой программы: тогда она сама присылает замеры и тратит лимит. */
  busy(engine: string): boolean;
  /** Попросить замер лимита программы (служебный вызов, не модель); не чаще minGapMs. */
  measure(engine: string, minGapMs: number): void;
  /** Последняя ошибка замера программы словами; null — отвечала. */
  probeError(engine: string): string | null;
  /** Мягко остановить работающих исполнителей ведущего на моделях окна (has); кого остановил. */
  stop(lead: string, has: (model: string) => boolean, why: string, alarm: string): { id: string; title: string }[];
  /** Положить ход по будильнику в очередь ведущего. quiet — без хода, с первой репликой владельца. false — ведущего нет или он закрыт. */
  wake(a: Alarm, title: string, body: string, quiet: boolean): boolean;
  /** Отпустить отчёты, которые ведущий держал за этим будильником. */
  release(id: string): void;
  /** Будильник исполнителя снял владелец или ведущий: исполнитель не проснётся, его отложенный отчёт — ведущему сейчас. */
  runFreed?(runId: string): void;
  /** Заметка в текущем разговоре ведущего и уведомление владельцу. */
  note(lead: string, text: string, tone: Tone): void;
  notice(lead: string, tone: Tone, title: string, detail: string): void;
  changed(): void;
}

// ---------- чистые функции ----------

const ACTIVE: readonly AlarmPhase[] = ["armed", "latched"];
export const alarmActive = (a: Alarm) => ACTIVE.includes(a.phase);

/** Окно по id программы или по подписи («5h» и «5 часов», «weekly» и «неделя»). */
function windowId(w: string): string {
  const t = w.trim().toLowerCase();
  for (const [id, x] of Object.entries(QUOTA_WINDOWS)) if (t === id.toLowerCase() || t === x.label) return id;
  return w.trim();
}

/**
 * Окно лимита по модели и id окна в нынешних замерах: группу программа может переименовать, модель — нет. engine и own —
 * программа модели и её свой лимит: по ним находятся окна всей подписки (whole, у Claude Code). Свои лимиты моделей в
 * списке первыми (limitWindows): у модели со своим лимитом недельное окно — её собственное.
 */
export function findWindow(list: readonly LimitWindow[], model: string, window: string, engine = "", own: string | null = null): LimitWindow | null {
  return list.find((w) => w.window === window && windowHas(w, model, engine, own)) ?? null;
}

/**
 * Порог пройден: свежий замер не ниже порога или отказ квоты этой программы, который относится к этому окну (срок
 * отказа совпадает со сроком сброса окна в пределах 10 минут или срок окна неизвестен). null — нет.
 */
export function thresholdHit(pct: number, w: LimitWindow | null, quotaUntil: number, now: number): { pct: number; resetsAt: number | null; refusal: boolean } | null {
  if (quotaUntil > now && (!w?.resetsAt || Math.abs(w.resetsAt - quotaUntil) <= 10 * 60e3)) return { pct: w?.pct ?? 100, resetsAt: w?.resetsAt ?? quotaUntil, refusal: true };
  if (w?.fresh && w.pct >= pct) return { pct: w.pct, resetsAt: w.resetsAt, refusal: false };
  return null;
}

/**
 * Сброс окна подтверждён: замер новее срабатывания, и срок сброса сдвинулся вперёд (больше чем на минуту — программа
 * округляет), либо процент упал на RESET_DROP пунктов и больше. Внутри окна расход не убывает, поэтому дребезга нет.
 */
export function resetSeen(hit: AlarmHit, w: LimitWindow | null): boolean {
  if (!w || w.at <= hit.at) return false;
  if (hit.resetsAt && w.resetsAt && w.resetsAt > hit.resetsAt + 60e3) return true;
  return hit.pct !== null && w.pct <= hit.pct - RESET_DROP;
}

/**
 * Когда нужен следующий замер окна будильника и не чаще какого промежутка просить его у программы; null — замер не
 * нужен (будильник по времени, закончившийся). Замер моложе промежутка нового не запускает: Codex присылает его сам.
 */
export function probeDue(a: Alarm, w: LimitWindow | null, busy: boolean): { at: number; gap: number } | null {
  if (!alarmActive(a) || a.when.kind === "time") return null;
  const last = w?.at ?? 0;
  if (a.phase === "armed" && a.when.kind === "window") {
    const dist = w?.fresh ? a.when.pct - w.pct : null;
    const gap = !busy ? PROBE_GAPS.idle : dist === null ? PROBE_GAPS.near : dist > 15 ? PROBE_GAPS.far : dist >= 5 ? PROBE_GAPS.near : PROBE_GAPS.edge;
    return { at: last + gap, gap };
  }
  const hit = a.hit;
  // Будильник на сброс без исходного замера: нужен первый
  if (!hit || (hit.pct === null && hit.resetsAt === null)) return { at: last + PROBE_GAPS.near, gap: PROBE_GAPS.near };
  const seen = Math.max(last, hit.at);
  if (!hit.resetsAt) return { at: seen + RESET_EVERY, gap: 2 * 60e3 };
  let t = hit.resetsAt;
  for (const step of RESET_STEPS) {
    t += step;
    if (t > seen) return { at: t, gap: 60e3 };
  }
  while (t <= seen) t += RESET_EVERY;
  return { at: t, gap: 2 * 60e3 };
}

/** Время словами: сегодня — «14:05», другой день — «14.12 14:05». */
export function clock(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const hm = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date(now).toDateString() ? hm : `${d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" })} ${hm}`;
}

const labelOf = (window: string) => QUOTA_WINDOWS[window]?.label ?? window;

/** Условие словами: для ведущего, ленты и панели. */
export function whenWords(a: Pick<Alarm, "when" | "do" | "onReset" | "run">, now = Date.now()): string {
  const w = a.when;
  if (w.kind === "time") return a.run ? `исполнитель #/r/${a.run.id} «${a.run.title}» проснётся в ${clock(w.atMs, now)}` : `в ${clock(w.atMs, now)}`;
  const win = `окно «${labelOf(w.window)}» модели ${w.model}`;
  if (w.kind === "reset") return `сброс: ${win}`;
  const act = a.do === "pause" ? "мягкая остановка твоих исполнителей на моделях окна, ход после сброса" : a.onReset ? "разбудить на пороге и после сброса" : "разбудить на пороге";
  return `${win} ≥ ${w.pct} % → ${act}`;
}

const PHASE_WORDS: Record<AlarmPhase, string> = { armed: "взведён", latched: "сработал, ждёт сброса окна", done: "отработал", expired: "истёк срок", cancelled: "снят" };

/** Будильник для панели и API: запись, условие словами, нынешний замер окна. */
export type AlarmView = Alarm & { words: string; state: string; reading: { pct: number; at: number; resetsAt: number | null; fresh: boolean; group: string } | null };

// ---------- состояние ----------

export class Alarms {
  private list: Alarm[] = [];
  private readonly host: AlarmHost;
  private readonly file: string | null;
  /** Файл будильников повреждён: владелец видит это заметкой, а не по пропавшим будильникам. */
  problem: string | null = null;
  /**
   * Тик идёт только после start(): до восстановления ведущих после перезапуска сработавший будильник некуда положить,
   * а просроченный по времени должен лечь без хода. Проверки и ядро без файла будильников стартуют сразу.
   */
  private started: boolean;
  private booted = false;

  /** file null — будильники только в памяти (проверки). Битый файл читается как пустой список с причиной в problem. */
  constructor(host: AlarmHost, file: string | null) {
    this.host = host;
    this.file = file;
    this.started = !file;
    if (!file || !fs.existsSync(file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { alarms?: unknown };
      this.list = (Array.isArray(raw.alarms) ? raw.alarms : []).filter(
        (a): a is Alarm => !!a && typeof a.id === "string" && typeof a.lead === "string" && typeof a.phase === "string" && !!a.when && typeof a.when.kind === "string" && typeof a.expiresAt === "number",
      );
    } catch (e) {
      this.problem = `Файл будильников не прочитан (${(e as Error).message.slice(0, 120)}): будильники до перезапуска потеряны, поставь нужные заново.`;
    }
  }

  all(): readonly Alarm[] {
    return this.list;
  }

  get(id: string): Alarm | undefined {
    return this.list.find((a) => a.id === id);
  }

  /** Будильник держит отчёты остановленных им исполнителей: сработал и ждёт сброса. */
  holds(id: string): boolean {
    return this.get(id)?.phase === "latched";
  }

  /** Отчёт, удержанный будильником, — до какого времени и почему (для пометки в ленте ведущего). */
  holdWords(id: string): { until: number; why: string } {
    const a = this.get(id);
    const now = this.host.now();
    if (!a || !alarmActive(a)) return { until: a?.endedAt ?? now, why: "будильник закончился: разберёт с твоим следующим сообщением" };
    const until = a.hit?.resetsAt && a.hit.resetsAt > now ? a.hit.resetsAt : a.expiresAt;
    return { until, why: "разберёт после сброса лимита (будильник)" };
  }

  /** Снимок для панели и API: свежие сверху. */
  view(): AlarmView[] {
    const ws = this.host.windows();
    const now = this.host.now();
    return [...this.list]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((a) => {
        const w = a.when.kind === "time" ? null : this.find(a.when.model, a.when.window, ws);
        return { ...a, words: whenWords(a, now), state: PHASE_WORDS[a.phase], reading: w ? { pct: w.pct, at: w.at, resetsAt: w.resetsAt, fresh: w.fresh, group: w.group } : null };
      });
  }

  /** После перезапуска ядра (Control.load, после восстановления ведущих): истёкшие — закрыть, просроченные по времени — ведущему с первой репликой владельца. */
  start() {
    if (this.booted) return;
    this.booted = this.started = true;
    const now = this.host.now();
    let changed = this.sweep(now);
    for (const a of this.list) {
      if (!alarmActive(a)) continue;
      // Будильник исполнителя, проспанный за простой, — всегда строкой ведущему, а не истечением: иначе отчёт исполнителя повис бы
      if (a.run && a.when.kind === "time" && now >= a.when.atMs) {
        this.fire(a, now, true);
        changed = true;
      } else if (now >= a.expiresAt) changed = this.expire(a, now) || changed;
      else if (a.when.kind === "time" && now >= a.when.atMs) {
        this.fire(a, now, true);
        changed = true;
      }
    }
    if (changed) this.save();
    for (const lead of new Set(this.list.filter(alarmActive).map((a) => a.lead))) {
      const n = this.list.filter((a) => a.lead === lead && alarmActive(a)).length;
      this.host.note(lead, `После перезапуска ядра взведено будильников: ${n}. Они срабатывают сами; список — в инструменте alarm (list).`, "plain");
    }
  }

  // ---------- ведущий ----------

  /**
   * Поставить будильник от ведущего lead в ходе глубины gen. Проверки входа и потолков — здесь; карточку в режиме
   * «спрашивать всё», утренний обход и закрытую автоцепочку решает ядро до вызова. Ответ — словами для модели.
   */
  set(lead: string, gen: number, inp: AlarmInput): { ok: boolean; text: string; alarm?: Alarm } {
    const no = (text: string) => ({ ok: false, text });
    const now = this.host.now();
    const conds = [inp.at !== undefined || inp.inMin !== undefined, inp.pct !== undefined, inp.reset === true].filter(Boolean).length;
    if (conds !== 1) return no("Условие будильника — ровно одно: время (at или inMin), порог окна (model + window + pct) или сброс окна (model + window + reset: true).");
    if (inp.at !== undefined && inp.inMin !== undefined) return no("Время — одно из двух: at или inMin.");
    const active = this.list.filter(alarmActive);
    if (active.filter((a) => a.lead === lead && !a.run).length >= ALARM_CAPS.perLead) return no(`У вкладки уже ${ALARM_CAPS.perLead} взведённых будильника — это потолок. Сними ненужный (action: cancel).`);
    if (active.length >= ALARM_CAPS.total) return no(`Во всём Jarvis уже ${ALARM_CAPS.total} взведённых будильников — это потолок. Сними ненужный или скажи владельцу.`);
    const cycles = inp.cycles ?? 1;
    if (!Number.isInteger(cycles) || cycles < 1 || cycles > ALARM_CAPS.cycles) return no(`cycles — от 1 до ${ALARM_CAPS.cycles}.`);
    const ttl = inp.ttlHours ?? ALARM_CAPS.defaultTtlHours;
    if (!(ttl > 0) || ttl > ALARM_CAPS.ttlHours) return no(`ttlHours — больше 0 и не больше ${ALARM_CAPS.ttlHours} (7 дней).`);
    const note = (inp.note ?? "").replace(/\s+/g, " ").trim().slice(0, ALARM_CAPS.note);
    let expiresAt = now + ttl * 3600e3;
    const doIt = inp.do ?? "wake";
    let when: AlarmWhen;
    let engine: string | null = null;
    let model = "";
    if (inp.at !== undefined || inp.inMin !== undefined) {
      if (doIt === "pause") return no("do: pause — только с порогом окна (pct): по времени ядро никого не останавливает.");
      const atMs = inp.inMin !== undefined ? now + inp.inMin * 60e3 : Date.parse(inp.at!);
      if (!Number.isFinite(atMs)) return no(`Не разобрал время «${inp.at}»: нужен ISO, например 2026-12-14T09:30:00+03:00.`);
      if (atMs < now + ALARM_CAPS.minAheadMs) return no("Будильник по времени — не ближе чем через 5 минут.");
      if (atMs > now + ALARM_CAPS.ttlHours * 3600e3) return no("Будильник по времени — не дальше чем через 7 дней.");
      if (inp.cycles !== undefined && cycles !== 1) return no("У будильника по времени один цикл: на следующий раз поставь новый.");
      // срок жизни покрывает само время и час после него
      expiresAt = Math.min(now + ALARM_CAPS.ttlHours * 3600e3, Math.max(expiresAt, atMs + 3600e3));
      when = { kind: "time", atMs };
    } else {
      if (!inp.model?.trim() || !inp.window?.trim()) return no("Порог и сброс окна называют модель (model, как у исполнителей) и окно (window: «5h», «weekly» или как его зовёт программа).");
      model = this.host.resolve(inp.model.trim()) ?? "";
      if (!model) return no(`Модель «${inp.model}» не найдена. ${this.windowsLine()}`);
      const window = windowId(inp.window);
      const w = this.find(model, window);
      if (!w) return no(`У модели ${model} нет замеренного окна «${inp.window}». ${this.windowsLine()}`);
      engine = this.host.engineOf(model);
      if (inp.pct !== undefined) {
        if (!(inp.pct >= 1 && inp.pct <= 100)) return no("pct — от 1 до 100.");
        when = { kind: "window", model, window, pct: Math.round(inp.pct) };
      } else {
        if (doIt === "pause") return no("do: pause — только с порогом окна (pct).");
        when = { kind: "reset", model, window };
      }
    }
    const a: Alarm = {
      id: randomUUID().slice(0, 8),
      lead,
      gen,
      note,
      createdAt: now,
      expiresAt,
      cycles: when.kind === "time" ? 1 : cycles,
      when,
      engine,
      do: doIt,
      onReset: when.kind === "reset" || inp.onReset === true,
      phase: "armed",
      fired: 0,
    };
    // Будильник на сброс сразу ждёт его: исходный замер — нынешний, сброс — его сдвиг
    if (when.kind === "reset") {
      const w = this.find(when.model, when.window);
      a.phase = "latched";
      a.hit = { at: w?.at ?? now, pct: w?.pct ?? null, resetsAt: w?.resetsAt ?? null, runs: [] };
    }
    this.list.push(a);
    this.save();
    this.host.note(lead, `Будильник ${a.id} поставлен: ${whenWords(a, now)}${note ? ` — «${note}»` : ""}. Срок жизни до ${clock(a.expiresAt, now)}${a.cycles > 1 ? `, циклов ${a.cycles}` : ""}.`, "plain");
    this.host.notice(lead, "plain", "Будильник поставлен", `${whenWords(a, now)}${note ? ` — ${note}` : ""}`.slice(0, 200));
    this.host.changed();
    // Порог может быть уже пройден: проверка сразу, а не через тик
    this.tick();
    const reading = a.when.kind === "time" ? "" : ` Окно ${this.readingLine(a)}.`;
    const state = a.when.kind === "window" && a.phase !== "armed" ? ` Порог уже пройден: ${PHASE_WORDS[a.phase]}.` : "";
    return { ok: true, alarm: a, text: `Будильник ${a.id} поставлен: ${whenWords(a, now)}.${reading}${state} Срок жизни — до ${clock(a.expiresAt, now)}. Ход по будильнику идёт без владельца, на глубине автоцепочки ${gen + 1}.` };
  }

  /** Будильники ведущего и окна лимита с нынешними замерами — словами для модели. */
  listText(lead: string): string {
    const now = this.host.now();
    const mine = this.list.filter((a) => a.lead === lead && (alarmActive(a) || now - (a.endedAt ?? 0) < 3 * 3600e3));
    const lines = mine.map((a) => `- ${a.id} · ${whenWords(a, now)}${a.note ? ` · «${a.note}»` : ""} · ${PHASE_WORDS[a.phase]}${a.hit?.runs.length ? ` (остановлены: ${a.hit.runs.map((r) => `#/r/${r.id}`).join(", ")})` : ""}${alarmActive(a) ? ` · циклов осталось ${a.cycles} · до ${clock(a.expiresAt, now)}` : ""}${a.when.kind !== "time" ? ` · ${this.readingLine(a)}` : ""}`);
    return `${lines.length ? `Твои будильники:\n${lines.join("\n")}` : "Будильников у тебя нет."}\n${this.windowsLine()}`;
  }

  /** Снять будильник: ведущий — только свой (lead), владелец — любой (lead null). Удержанные отчёты отпускаются. */
  cancel(id: string, lead: string | null): { ok: boolean; text: string } {
    const a = this.get(id.trim());
    if (!a || (lead !== null && a.lead !== lead)) return { ok: false, text: `Будильник ${id} не найден${lead !== null ? " среди твоих" : ""}.` };
    if (!alarmActive(a)) return { ok: false, text: `Будильник ${a.id} уже ${PHASE_WORDS[a.phase]}.` };
    this.end(a, "cancelled", lead === null ? "снял владелец" : "снял ведущий");
    this.host.release(a.id);
    if (a.run) this.host.runFreed?.(a.run.id);
    this.host.note(a.lead, `Будильник ${a.id} снят (${a.why}).`, "plain");
    this.host.changed();
    return { ok: true, text: `Будильник ${a.id} снят.` };
  }

  /** Правка владельца: порог, время, циклы, срок жизни — с теми же потолками, что у постановки. */
  patch(id: string, p: AlarmPatch): Alarm {
    const a = this.get(id);
    if (!a) throw fail("Будильник не найден", 404);
    if (!alarmActive(a)) throw fail(`Будильник уже ${PHASE_WORDS[a.phase]}`, 409);
    const now = this.host.now();
    const next: Alarm = { ...a, when: { ...a.when } as AlarmWhen };
    if (p.pct !== undefined) {
      if (next.when.kind !== "window") throw fail("Порог есть только у будильника на окно");
      if (!(p.pct >= 1 && p.pct <= 100)) throw fail("Порог — от 1 до 100 %");
      next.when.pct = Math.round(p.pct);
    }
    if (p.at !== undefined) {
      if (next.when.kind !== "time") throw fail("Время есть только у будильника по времени");
      const at = Date.parse(p.at);
      if (!Number.isFinite(at) || at < now + ALARM_CAPS.minAheadMs) throw fail("Время — не ближе чем через 5 минут");
      if (at > a.createdAt + ALARM_CAPS.ttlHours * 3600e3) throw fail("Время — не дальше 7 дней от постановки");
      next.when.atMs = at;
      next.expiresAt = Math.max(next.expiresAt, Math.min(a.createdAt + ALARM_CAPS.ttlHours * 3600e3, at + 3600e3));
    }
    if (p.cycles !== undefined) {
      if (next.when.kind === "time") throw fail("У будильника по времени один цикл");
      if (!Number.isInteger(p.cycles) || p.cycles < 1 || p.cycles > ALARM_CAPS.cycles) throw fail(`Циклов — от 1 до ${ALARM_CAPS.cycles}`);
      next.cycles = p.cycles;
    }
    if (p.ttlHours !== undefined) {
      const until = a.createdAt + p.ttlHours * 3600e3;
      if (!(p.ttlHours > 0) || p.ttlHours > ALARM_CAPS.ttlHours) throw fail("Срок жизни — до 7 дней от постановки");
      if (until <= now) throw fail("Срок жизни уже прошёл бы");
      if (next.when.kind === "time" && until < next.when.atMs) throw fail("Срок жизни кончится раньше времени будильника");
      next.expiresAt = until;
    }
    Object.assign(a, next);
    this.save();
    this.host.note(a.lead, `Владелец изменил будильник ${a.id}: ${whenWords(a, now)}, срок жизни до ${clock(a.expiresAt, now)}.`, "plain");
    this.host.changed();
    this.tick();
    return a;
  }

  // ---------- исполнитель для себя (Ф4) ----------

  /**
   * Будильник исполнителя run ведущего lead: через inMin минут ядро само напишет ему «пора». Один на запуск: новый
   * заменяет прежний. Пока он взведён, конец хода исполнителя отчёта ведущему не даёт (handleTurnEnd в core/control.ts).
   */
  setForRun(lead: string, run: { id: string; title: string }, inp: { inMin: number; note?: string }): { ok: boolean; text: string; alarm?: Alarm } {
    const now = this.host.now();
    if (!Number.isFinite(inp.inMin) || inp.inMin < RUN_MIN.min || inp.inMin > RUN_MIN.max) return { ok: false, text: `inMin — от ${RUN_MIN.min} до ${RUN_MIN.max} минут.` };
    const prev = this.ofRun(run.id);
    if (!prev && this.list.filter(alarmActive).length >= ALARM_CAPS.total) return { ok: false, text: `Во всём Jarvis уже ${ALARM_CAPS.total} взведённых будильников — это потолок. Закончи ход отчётом, ведущий продолжит тебя сам.` };
    if (prev) this.end(prev, "cancelled", "заменён новым");
    const atMs = now + Math.round(inp.inMin * 60e3);
    const note = (inp.note ?? "").replace(/\s+/g, " ").trim().slice(0, ALARM_CAPS.note);
    const a: Alarm = { id: randomUUID().slice(0, 8), lead, run: { id: run.id, title: run.title.slice(0, 120) }, gen: 0, note, createdAt: now, expiresAt: atMs + 3600e3, cycles: 1, when: { kind: "time", atMs }, engine: null, do: "wake", onReset: false, phase: "armed", fired: 0 };
    this.list.push(a);
    this.save();
    this.host.changed();
    return { ok: true, alarm: a, text: `Будильник ${a.id} поставлен: ядро напишет тебе в ${clock(atMs, now)}${prev ? ` (прежний ${prev.id} снят)` : ""}. Теперь закончи ход: отчёта ведущему этот ход не даст, ведущий увидит, что ты ждёшь будильника. Сообщение ведущего или владельца раньше срока снимет будильник.` };
  }

  /** Взведённый будильник исполнителя; нет — null. */
  ofRun(runId: string): Alarm | null {
    return this.list.find((a) => a.run?.id === runId && alarmActive(a)) ?? null;
  }

  /** Снять будильник исполнителя: ему написали раньше срока, его остановили или ход оборвался. */
  dropRun(runId: string, why: string): boolean {
    const a = this.ofRun(runId);
    if (!a) return false;
    this.end(a, "cancelled", why);
    this.host.changed();
    return true;
  }

  /** Помощник закрыт: его будильники сняты, отчёты он и так больше не получает. */
  dropLead(lead: string) {
    let n = 0;
    for (const a of this.list) if (a.lead === lead && alarmActive(a)) (this.end(a, "cancelled", "помощник закрыт"), n++);
    if (n) this.host.changed();
  }

  // ---------- тик ----------

  /** Проверить все взведённые: время, порог, сброс, срок жизни, молчание программы; попросить нужные замеры. */
  tick() {
    if (!this.started) return;
    const now = this.host.now();
    const ws = this.host.windows();
    let changed = this.sweep(now);
    const asks = new Map<string, number>();
    for (const a of this.list) {
      if (!alarmActive(a)) continue;
      const when = a.when;
      // Машина проспала срок вместе с часом жизни после него: исполнителя всё равно будим, иначе его отчёт повис бы (как в start)
      if (now >= a.expiresAt && !(a.run && when.kind === "time")) {
        changed = this.expire(a, now) || changed;
        continue;
      }
      if (when.kind === "time") {
        if (now >= when.atMs) (this.fire(a, now, false), (changed = true));
        continue;
      }
      const w = this.find(when.model, when.window, ws);
      changed = this.watchMissing(a, w, now) || changed;
      if (a.phase === "armed" && when.kind === "window") {
        const hit = thresholdHit(when.pct, w, a.engine ? this.host.quotaUntil(a.engine, when.model) : 0, now);
        if (hit) (this.trigger(a, w, hit, now), (changed = true));
      } else if (a.phase === "latched" && a.hit) {
        // Будильник на сброс без исходного замера: первый замер становится исходным
        if (a.hit.pct === null && a.hit.resetsAt === null && w && w.at > a.hit.at) {
          a.hit = { ...a.hit, at: w.at, pct: w.pct, resetsAt: w.resetsAt };
          changed = true;
        } else if (resetSeen(a.hit, w)) (this.afterReset(a, w!, now), (changed = true));
      }
      changed = this.watchSilence(a, w, now) || changed;
      const due = alarmActive(a) && a.engine ? probeDue(a, w, this.host.busy(a.engine)) : null;
      if (due && now >= due.at) asks.set(a.engine!, Math.min(asks.get(a.engine!) ?? Infinity, due.gap));
    }
    if (changed) {
      this.save();
      this.host.changed();
    }
    for (const [engine, gap] of asks) this.host.measure(engine, gap);
  }

  // ---------- внутреннее ----------

  /** Порог пройден: остановка или пробуждение, защёлка до сброса. */
  private trigger(a: Alarm, w: LimitWindow | null, hit: { pct: number; resetsAt: number | null; refusal: boolean }, now: number) {
    const when = a.when as Extract<AlarmWhen, { kind: "window" }>;
    const label = labelOf(when.window);
    const why = hit.refusal ? `программа отказала по квоте окна «${label}»` : `окно «${label}» — ${hit.pct} % при пороге ${when.pct} %`;
    // Сначала запись, потом действие: падение ядра посреди остановки не повторит её после перезапуска
    a.hit = { at: now, pct: hit.pct, resetsAt: hit.resetsAt, runs: [] };
    a.phase = "latched";
    this.save();
    const resetAt = hit.resetsAt ? ` около ${clock(hit.resetsAt, now)}` : "";
    if (a.do === "pause") {
      a.hit.runs = this.host.stop(a.lead, (m) => this.covers(a, m, w), why, a.id);
      const who = a.hit.runs.length ? `остановил мягко ${a.hit.runs.length}: ${a.hit.runs.map((r) => `#/r/${r.id} «${r.title}»`).join(", ")}` : "работающих исполнителей на моделях этого окна не было";
      this.host.note(a.lead, `Будильник ${a.id}: ${why}. Ядро ${who}. ${a.hit.runs.length ? "Их отчёты подождут сброса;" : ""} разбужу после сброса окна${resetAt}.`, "amber");
      this.host.notice(a.lead, "amber", `Будильник: ${a.hit.runs.length ? `остановлено ${a.hit.runs.length}` : "порог пройден"}`, `${why}. Ход ведущего — после сброса${resetAt}.`);
      return;
    }
    this.wake(a, `Будильник ${a.id}: ${why}.`, now, false);
    if (!a.onReset) {
      a.cycles--;
      if (a.cycles <= 0) this.end(a, "done", "отработал");
    }
  }

  /** Сброс подтверждён: отпустить удержанные отчёты, разбудить ведущего, перевзвести или закончить. */
  private afterReset(a: Alarm, w: LimitWindow, now: number) {
    const hit = a.hit!;
    const label = labelOf(w.window);
    // Будильник «разбудить на пороге» без onReset свой цикл уже засчитал: сброс только снимает защёлку
    if (a.when.kind === "window" && a.do === "wake" && !a.onReset) {
      a.phase = "armed";
      delete a.hit;
      return;
    }
    // У мягкой остановки ход после сброса — когда было кого продолжать; без остановленных — по onReset
    const wake = a.when.kind === "reset" || a.onReset || (a.do === "pause" && hit.runs.length > 0);
    const model = (a.when as { model: string }).model;
    const stopped = hit.runs.length ? `\nНа пороге ядро мягко остановило твоих исполнителей: ${hit.runs.map((r) => `#/r/${r.id} «${r.title}»`).join(", ")}. Их отчёты — в этом же сообщении или пришли раньше. Продолжи незавершённых через message_worker с того места, что они назвали; закончивших не трогай. Если программа снова закрыта квотой, продолжить на модели другой программы можно dispatch_worker с continueOf.` : "";
    a.cycles--;
    const left = a.cycles > 0;
    if (left) {
      if (a.when.kind === "reset") a.hit = { at: now, pct: w.pct, resetsAt: w.resetsAt, runs: [] };
      else {
        a.phase = "armed";
        delete a.hit;
      }
    } else this.end(a, "done", "отработал");
    this.save();
    // Сначала ход по будильнику, потом отпустить удержанные: очередь ведущего заберёт их одним ходом вместе с ним
    if (wake)
      this.wake({ ...a, hit }, `Будильник ${a.id}: окно «${label}» модели ${model} сброшено — сейчас ${w.pct} %, замер в ${clock(w.at, now)}${w.resetsAt ? `, следующий сброс ${clock(w.resetsAt, now)}` : ""}.${stopped}${left ? ` Будильник снова взведён (циклов осталось ${a.cycles}).` : " Будильник отработал."}`, now, false);
    else this.host.note(a.lead, `Будильник ${a.id}: окно «${label}» сброшено, будить было не для чего${left ? `; снова взведён (циклов осталось ${a.cycles})` : ""}.`, "plain");
    this.host.release(a.id);
  }

  /** Будильник по времени. quiet — сработал за время простоя ядра: ход — с первой репликой владельца. */
  private fire(a: Alarm, now: number, quiet: boolean) {
    const when = a.when as Extract<AlarmWhen, { kind: "time" }>;
    this.end(a, "done", quiet ? "сработал, пока ядро было выключено" : "отработал");
    this.save();
    this.wake(a, `Будильник ${a.id}: время ${clock(when.atMs, now)}${quiet ? " прошло, пока ядро Jarvis было выключено" : ""}.`, now, quiet);
  }

  private wake(a: Alarm, head: string, now: number, quiet: boolean) {
    a.fired++;
    if (a.run) {
      // Будильник исполнителя будит сам запуск; после простоя ядра — строка его ведущему без хода
      const run = a.run;
      const body = quiet
        ? `[Будильник исполнителя, без хода] Исполнитель #/r/${run.id} «${run.title}» ждал своего будильника на ${clock((a.when as { atMs: number }).atMs, now)}${a.note ? ` («${a.note}»)` : ""}, а ядро Jarvis в это время было выключено: сам он не продолжился. Продолжи его через message_worker, если работа нужна.`
        : `[Ядро Jarvis: твой будильник ${a.id}] Время пришло — поставлен в ${clock(a.createdAt, now)}.${a.note ? ` Твоя заметка: «${a.note}».` : ""} Продолжай задачу с того места, где остановился.`;
      const title = `Будильник исполнителя: ${run.title}`.slice(0, 120);
      if (this.host.wake(a, title, body, quiet)) return;
      this.end(a, "cancelled", "запуска нет");
      if (!quiet)
        this.host.wake(a, title, `[Будильник исполнителя, без хода] Исполнитель #/r/${run.id} «${run.title}» ждал своего будильника${a.note ? ` («${a.note}»)` : ""}, но этого запуска в ядре уже нет: продолжить его нельзя. Нужна работа — поставь её заново.`, true);
      return;
    }
    const body = `[Ход по будильнику, без владельца] ${head}${a.note ? `\nТвоя заметка при постановке: «${a.note}».` : ""}\nПоставлен ${clock(a.createdAt, now)}: ${whenWords(a, now)}. Сделай то, ради чего ставил будильник; если делать нечего — одной строкой скажи владельцу, что сработало.`;
    if (!this.host.wake(a, `Будильник: ${a.note || whenWords(a, now)}`.slice(0, 120), body, quiet)) this.end(a, "cancelled", "ведущего нет");
  }

  private expire(a: Alarm, now: number): boolean {
    this.end(a, "expired", "истёк срок жизни");
    const held = a.hit?.runs.length ? " Отчёты остановленных им исполнителей уйдут с твоим следующим сообщением." : "";
    this.host.note(a.lead, `Будильник ${a.id} (${whenWords(a, now)}) истёк: срок жизни кончился в ${clock(a.expiresAt, now)}.${held}`, "amber");
    this.host.notice(a.lead, "amber", "Будильник истёк", `${whenWords(a, now)}${held}`.slice(0, 200));
    return true;
  }

  private end(a: Alarm, phase: Extract<AlarmPhase, "done" | "expired" | "cancelled">, why: string) {
    a.phase = phase;
    a.endedAt = this.host.now();
    a.why = why;
    this.save();
  }

  /** Окно пропало из замеров (программа переименовала группу или окно): заметка ведущему через 30 минут. */
  private watchMissing(a: Alarm, w: LimitWindow | null, now: number): boolean {
    if (w) {
      if (a.missingSince === undefined) return false;
      delete a.missingSince;
      delete a.missingNoted;
      return true;
    }
    if (a.missingSince === undefined) {
      a.missingSince = now;
      return true;
    }
    if (a.missingNoted || now - a.missingSince < MISSING_MS) return false;
    a.missingNoted = true;
    this.host.note(a.lead, `Будильник ${a.id}: окна «${labelOf((a.when as { window: string }).window)}» у модели ${(a.when as { model: string }).model} в замерах нет уже ${Math.round((now - a.missingSince) / 60e3)} мин — будильник молчит. ${this.windowsLine()}`, "amber");
    return true;
  }

  /** Программа час не отвечает на замер: уведомление владельцу один раз, свежий замер снимает отметку. */
  private watchSilence(a: Alarm, w: LimitWindow | null, now: number): boolean {
    if (!alarmActive(a) || !a.engine) return false;
    const last = Math.max(w?.at ?? 0, a.createdAt);
    const silent = now - last > SILENT_MS && !!this.host.probeError(a.engine);
    if (!silent) return a.silentNoted ? (delete a.silentNoted, true) : false;
    if (a.silentNoted) return false;
    a.silentNoted = true;
    this.host.notice(a.lead, "coral", "Будильник без замеров", `Программа ${a.engine} не отдаёт лимит больше часа (${this.host.probeError(a.engine)}): порог будильника ${a.id} может пройти незамеченным.`.slice(0, 200));
    return true;
  }

  /** Законченные старше суток — из списка. */
  private sweep(now: number): boolean {
    const n = this.list.length;
    this.list = this.list.filter((a) => alarmActive(a) || now - (a.endedAt ?? a.createdAt) < KEEP_MS);
    return this.list.length !== n;
  }

  /** Окно модели в нынешних замерах (findWindow) с её программой и своим лимитом. */
  private find(model: string, window: string, ws: readonly LimitWindow[] = this.host.windows()): LimitWindow | null {
    return findWindow(ws, model, window, this.host.engineOf(model), this.host.ownLimit(model));
  }

  /**
   * Модель входит в окно будильника: окно в замерах есть — по его составу; нет (пропало, отказ без замера) — модель
   * будильника и модели её программы с тем же своим лимитом.
   */
  private covers(a: Alarm, model: string, w: LimitWindow | null = null): boolean {
    if (a.when.kind === "time") return false;
    const win = w ?? this.find(a.when.model, a.when.window);
    if (win) return windowHas(win, model, this.host.engineOf(model), this.host.ownLimit(model));
    return model === a.when.model || (this.host.engineOf(model) === a.engine && this.host.ownLimit(model) === this.host.ownLimit(a.when.model));
  }

  /**
   * Мягкая остановка ведущего lead защёлкнута на окне, куда входит модель: его ждущие и новые исполнители на ней ждут
   * сброса (pumpQueue, waitWords в core/control.ts). Будильник на сброс и «разбудить» старт не держат: они никого не
   * останавливали.
   */
  holdsStart(lead: string, model: string): Alarm | null {
    return this.list.find((a) => a.lead === lead && a.phase === "latched" && a.do === "pause" && a.when.kind === "window" && this.covers(a, model)) ?? null;
  }

  /** Строка ожидания старта под защёлкнутым будильником: для waitWords. */
  startWords(a: Alarm): string {
    const now = this.host.now();
    const at = a.hit?.resetsAt && a.hit.resetsAt > now ? ` около ${clock(a.hit.resetsAt, now)}` : "";
    return `ждёт сброса окна «${labelOf((a.when as { window: string }).window)}»${at}: будильник ${a.id} остановил исполнителей на этом окне, ядро запустит его само после сброса`;
  }

  /**
   * Исполнитель ведущего оборван отказом квоты (turnCut quota в core/runner.ts): будильник «pause» на его окне
   * срабатывает сейчас же (отказ квоты — срабатывание), исполнитель встаёт в перечень остановленных, его отчёт держится
   * до сброса. Возвращает id будильника; null — такого будильника нет, отчёт идёт как обычно.
   */
  adopt(lead: string, model: string, run: { id: string; title: string }): string | null {
    if (this.list.some((a) => a.lead === lead && a.phase === "armed" && a.do === "pause" && a.when.kind === "window" && this.covers(a, model))) this.tick();
    const a = this.holdsStart(lead, model);
    if (!a?.hit) return null;
    if (!a.hit.runs.some((r) => r.id === run.id)) {
      a.hit.runs.push(run);
      this.save();
      this.host.changed();
    }
    return a.id;
  }

  /** Взведённые будильники ведущего и кого они держат — строками для list_workers и пакета пересменки; пусто — нет. */
  brief(lead: string): string[] {
    const now = this.host.now();
    return this.list
      .filter((a) => a.lead === lead && alarmActive(a))
      .map((a) => `${a.id} · ${whenWords(a, now)}${a.note ? ` · «${a.note}»` : ""} · ${PHASE_WORDS[a.phase]}${a.hit?.runs.length ? ` · остановлены до сброса: ${a.hit.runs.map((r) => `#/r/${r.id}`).join(", ")}` : ""}`);
  }

  private readingLine(a: Alarm): string {
    if (a.when.kind === "time") return "";
    const w = this.find(a.when.model, a.when.window);
    if (!w) return "замера окна сейчас нет";
    const now = this.host.now();
    return `сейчас ${w.pct} % (замер в ${clock(w.at, now)}${w.fresh ? "" : ", старый"}${w.resetsAt ? `, сброс ${clock(w.resetsAt, now)}` : ""})`;
  }

  /** Окна, на которые можно поставить будильник: модель, окно, замер. */
  private windowsLine(): string {
    const ws = this.host.windows();
    if (!ws.length) return "Замеренных окон лимита сейчас нет: окно появляется с первым замером программы (live_state: engineLimits, weeklyLimit, modelLimits).";
    const now = this.host.now();
    const who = (w: LimitWindow) => (w.whole ? (w.own ? `модели со своим лимитом ${w.own}` : "все модели программы") : `модели ${w.models.join(", ")}`);
    return `Окна лимита: ${ws.map((w) => `${w.engine} · группа «${w.group}» (${who(w)}) · window «${w.window}» — ${w.pct} %${w.fresh ? "" : " (замер старый)"}, замер в ${clock(w.at, now)}${w.resetsAt ? `, сброс ${clock(w.resetsAt, now)}` : ""}`).join("; ")}.`;
  }

  private save() {
    if (!this.file) return;
    try {
      writeAtomic(this.file, JSON.stringify({ alarms: this.list }));
    } catch (e) {
      // Файл занят или диск полон: состояние в памяти верное, его запишет следующая смена. Исключение из таймера уронило бы ядро
      console.error(`Будильники не записаны: ${(e as Error).message}`);
    }
  }
}
