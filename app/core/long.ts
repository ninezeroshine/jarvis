// Один владелец часов и разрешения на следующий ход. В журнал уходит только data.
// У движка два входа — свежий замер и синхронный допуск непосредственно перед отправкой.
import { createHash } from "node:crypto";
import { fail } from "./errors.ts";
import { maskVault } from "./redact.ts";
import type { Run, TurnAct } from "./runner.ts";

import type { Budget, Reading, Checkpoint, LongState, LongEngine } from "./long-types.ts";
export type { LongState } from "./long-types.ts";
type Phase = LongState["phase"];
const MIN = 60000;
const AGAIN = "Продолжай до условия готовности. Сначала сверь фактическое состояние и не повторяй сделанное.";
const VERIFY = "Сначала проверь изменения и оставшиеся процессы. Затем нажми «Продолжить».";
export const LONG_NOTE = "Долгая работа Persistent. В конце каждого хода после помощников вызови mcp__owner__job ровно один раз с итогом done, more или blocked и проверяемым результатом. Для ожидания между ходами укажи inMin с more. Продолжает только ядро. Не используй goals.";
export const LONG_CARD = "Persistent — долгая работа. Подтверди цель и пределы на карточке.";
export function longBudget(input: unknown): Budget {
  const b = (input ?? {}) as Partial<Budget>;
  const number = (v: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER / MIN) => {
    if (v === undefined) return fallback;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > max) throw fail("Проверь пределы долгой работы", 400);
    return v;
  };
  return { work: number(b.work, 480), total: number(b.total, 2880), week: number(b.week, 10, 100), credits: b.credits === true };
}
export function initial(goal: string, budget: unknown, now = Date.now()): LongState {
  return { ...longBudget(budget), goal: maskVault(goal), phase: "queued", reason: "В очереди запуска", start: now, spent: 0, used: 0, turns: 0, asked: false, stale: 0, evidence: [] };
}

interface Host {
  engine: LongEngine;
  outcome(state: LongState): void;
  reset(): void;
  clock(): number;
  save(): void;
  emit(): void;
  guard(): number;
  read(): Promise<Reading | null>;
  send(text: string): void;
  halt(): void;
}

export class LongJob {
  readonly data: LongState;
  private host: Host;
  private timer?: ReturnType<typeof setInterval>;
  private revision = 0;
  private sampling = false;
  private poll = 0;
  private slept = 0;
  private asleepAt?: number;
  private progress = false;
  private continuation = false;
  private settling = false;

  async settled(pending: Promise<string | null>, ready: () => void) {
    const rev = this.revision;
    this.settling = true;
    const problem = await pending.catch(() => "Не подтверждена остановка процессов");
    this.settling = false;
    if (rev !== this.revision) return;
    if (problem) this.pause(problem + " " + VERIFY);
    else ready();
  }

  constructor(data: LongState, host: Host) {
    this.data = data;
    this.host = host;
  }

  arm(restored = false) {
    const d = this.data;
    if (d.phase === "finished") return;
    if (restored) {
      d.since = undefined;
      if (!this.bounds(false)) return;
    }
    if (restored && (d.phase === "working" || d.phase === "queued"))
      this.change("paused", "Работа оборвалась. " + VERIFY, undefined, "paused");
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }

  close() {
    clearInterval(this.timer);
    this.revision++;
    this.charge();
  }

  private charge() {
    const d = this.data;
    if (d.since === undefined) return;
    const now = this.host.clock();
    // Секундный таймер. Пропущенный отрезок после сна ОС не приписываем рабочему времени.
    const delta = now - d.since;
    if (delta > 0 && delta <= 5000 && !d.card) d.spent += delta;
    d.since = now;
  }

  waiting(card: boolean) {
    if (this.data.phase !== "working") return;
    this.charge();
    this.data.card = card;
  }

  limits(input: unknown) {
    const d = this.data;
    if (d.phase === "finished") throw fail("Работа завершена", 409);
    if (!input || typeof input !== "object") throw fail("Укажи пределы", 400);
    const b = longBudget({ work: d.work, total: d.total, week: d.week, ...input });
    const { work, total, week } = b;
    Object.assign(d, { work, total, week });
    if (!this.bounds(false)) return;
    let lifted = false;
    if (d.phase === "working") {
      const reason = this.nearLimit();
      if (d.grace && !reason) {
        d.grace = undefined;
        d.graceReason = undefined;
        d.reason = "Работает";
        lifted = !this.settling;
      } else if (d.grace) d.graceReason = reason;
      else if (reason && !this.settling) this.warn(reason);
    }
    this.save();
    this.host.emit();
    if (lifted) this.host.send("Владелец поднял предел. Просьба завершить ход снята. Продолжай работу по цели в пределах нового бюджета.");
  }

  private save() {
    try {
      this.host.save();
    } catch (e) {
      this.revision++;
      this.data.phase = "paused";
      this.data.reason = "Журнал не записан. " + VERIFY;
      this.host.halt();
      this.host.emit();
      throw e;
    }
  }

  private change(phase: Phase, reason: string, wake?: number, outcome?: LongState["outcome"]) {
    const d = this.data;
    this.charge();
    this.revision++;
    Object.assign(d, { phase, reason, wake, outcome, since: undefined, sleeping: undefined, grace: undefined, graceReason: undefined, pending: undefined, card: false });
    if (phase === "finished") {
      d.end = this.host.clock();
      this.close();
    }
    this.save();
    if (outcome || phase === "paused") this.host.outcome(d);
    this.host.emit();
  }

  private cut(phase: "finished" | "quota" | "paused", reason: string, manual = false) {
    const d = this.data;
    const live = d.phase === "working" || d.phase === "queued";
    try {
      this.change(phase, reason, undefined, manual || phase === "quota" ? undefined : phase === "paused" ? "paused" : "cut");
    } finally {
      if (live) this.host.halt();
    }
  }

  stop(reason?: string, done = false) {
    if (this.data.phase !== "finished") this.change("finished", reason ?? "Остановлено владельцем", undefined, !reason ? undefined : done ? "done" : "cut");
  }

  pause(reason?: string) {
    if (this.data.phase === "finished" || this.data.phase === "paused") return;
    this.cut("paused", reason ?? "На паузе", !reason);
  }

  private nearLimit(): LongState["graceReason"] {
    const d = this.data;
    const total = d.total * MIN - (this.host.clock() - d.start);
    const work = d.work * MIN - d.spent;
    if (total <= 5 * MIN && (d.card || total <= work)) return "total";
    if (work <= 5 * MIN && !d.card) return "work";
    if (d.week > 1 && d.week - d.used <= 1) return "week";
    if (d.waitWindow) return "quota";
    return undefined;
  }

  private bounds(warn = true) {
    const d = this.data;
    this.charge();
    const total = d.total * MIN - (this.host.clock() - d.start);
    const work = d.work * MIN - d.spent;
    const left = Math.min(total, work);
    if (left <= 0 || d.used >= d.week) {
      this.cut("finished", total <= 0 ? "Истёк общий срок" : work <= 0 ? "Исчерпано рабочее время" : "Израсходована выделенная доля недели");
      return false;
    }
    if (!this.settling && warn && d.phase === "working" && !d.grace) {
      const reason = this.nearLimit();
      if (reason) this.warn(reason);
    }
    return true;
  }

  private warn(kind: NonNullable<LongState["graceReason"]>) {
    const d = this.data;
    d.grace = this.host.clock() + 5 * MIN;
    d.graceReason = kind;
    d.reason = "Завершает работу перед пределом";
    this.save();
    this.continuation = true;
    try {
      this.host.send("Близок предел. Сохрани результат, вызови job и заверши ход сейчас. Новых действий не начинай.");
    } finally {
      this.continuation = false;
    }
    this.host.emit();
  }

  private warnedEnd() {
    const kind = this.data.graceReason;
    if (kind === "quota") this.cut("quota", "Ждёт сброса лимита подписки");
    else this.cut("finished", kind === "week" ? "Остановка перед пределом доли недели" :
      kind === "total" ? "Остановка перед концом общего срока" : "Остановка перед пределом рабочего времени");
  }

  private missing() {
    const d = this.data;
    const now = this.host.clock();
    d.missingSince ??= now;
    if (d.phase === "working" && now - d.missingSince >= 10 * MIN) this.pause("Десять минут нет данных о лимите или кредитах. Проверь подписку.");
    else if (d.phase === "queued") this.cut("quota", "Нет данных. Ждёт замера лимита и кредитов");
    this.host.emit();
    return false;
  }

  // Дельта всей подписки. Новый недельный отсчёт не возвращает уже потраченный бюджет.
  sample(lim: Reading | null, event = false): boolean {
    const d = this.data;
    if (d.phase === "finished" || d.phase === "paused") return false;
    const now = this.host.clock();
    if (!d.credits && (lim?.credits?.has || lim?.credits?.unlimited)) {
      this.pause("Подтверждены кредиты. Нужно отдельное согласие.");
      return false;
    }
    if (!lim) return event ? false : this.missing();
    const { week: w, windows, blocked } = this.host.engine.select(lim, this.host.guard(), now);
    const complete = !!w?.resetsAt && (!!lim.credits || d.credits);
    const hard = !!lim.reached || (blocked && blocked.usedPct >= 100);
    if (!complete && !hard) return event ? false : this.missing();
    if (complete && w) {
      // За время без хода соседи тоже тратят подписку. Замер перед стартом задаёт новую базу.
      const working = d.phase === "working" && !d.card;
      const reset = d.reset && d.reset !== w.resetsAt && (now >= d.reset || w.usedPct < (d.last ?? 0));
      const base = !working ? w.usedPct : reset ? 0 : d.last ?? w.usedPct;
      d.used += Math.max(0, w.usedPct - base);
      d.last = Math.max(base, w.usedPct);
      d.reset = w.resetsAt!;
      if (working || d.measured === undefined) d.samples = (d.samples ?? 0) + 1;
      d.measured = now;
      d.missingSince = undefined;
    }
    if (!this.bounds(false)) return false;
    if (hard || blocked) {
      if (blocked) {
        d.waitWindow = blocked;
        d.waitReset = blocked.resetsAt ?? undefined;
      }
      if (d.phase === "working" && !hard) {
        if (!d.grace && !this.settling) this.warn("quota");
      } else if (d.phase !== "quota") this.cut("quota", "Ждёт сброса лимита подписки");
      return false;
    }
    const prev = d.waitWindow;
    const current = windows.find(x => x.window === prev?.window);
    if (prev && (!current || (prev.resetsAt && (!current.resetsAt || current.resetsAt === prev.resetsAt ||
        (now < prev.resetsAt && current.usedPct >= prev.usedPct))))) return false;
    if (d.phase === "quota") this.host.reset();
    d.waitWindow = undefined;
    d.waitReset = undefined;
    if (d.phase === "working" && d.week > 1 && d.week - d.used <= 1 && !d.grace && !this.settling) this.warn("week");
    return true;
  }

  // Единственное место, выдающее право на turn/start. Запись синхронная, до передачи запроса в транспорт.
  admit(lim: Reading | null, effort: unknown, fast: boolean, afterCard = false): string | null {
    const d = this.data;
    // Только подтверждённый конец хода с асинхронным вопросом разрешает новый turn/start для ответа.
    if (afterCard && d.phase === "working" && !this.settling) {
      if (d.grace) { this.warnedEnd(); return d.reason; }
      this.charge();
      this.change("queued", "Проверяю лимит перед ответом на вопрос");
    }
    if (d.phase !== "queued") return "Повторная отправка хода запрещена";
    if (this.settling) return "Ещё закрывается предыдущий процесс";
    if (effort !== this.host.engine.level || fast) this.pause("Выбранный уровень недоступен или включено ускорение");
    if (!this.sample(lim)) return d.reason;
    const now = this.host.clock();
    if (this.waitForHour()) return d.reason;
    (d.starts ??= []).push(now);
    this.revision++;
    d.turns++;
    d.phase = "working";
    d.reason = "Работает";
    d.pending = undefined;
    d.since = this.host.clock();
    this.poll = d.since + 30000;
    this.progress = false;
    this.slept = 0;
    this.asleepAt = undefined;
    this.save();
    this.host.emit();
    return null;
  }

  sleep(ms: number) {
    if (this.data.phase !== "working") return;
    const now = this.host.clock();
    if (this.asleepAt !== undefined) this.slept += Math.max(0, now - this.asleepAt);
    this.asleepAt = ms > 0 ? now : undefined;
    this.data.sleeping = ms > 0 ? now + ms : undefined;
    this.host.emit();
  }

  report(c: Checkpoint) {
    const d = this.data;
    if (d.phase !== "working" || d.pending) throw fail("Итог уже принят или ход закрыт", 409);
    d.pending = { ...c, note: maskVault(c.note) };
    return "Итог записан. Заверши ход.";
  }

  actions(acts: TurnAct[]) {
    const d = this.data;
    const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
    for (const a of acts) {
      if (a.waitedMs !== undefined && a.waitedMs >= 5 * MIN) this.slept = Math.max(this.slept, a.waitedMs);
      if (!a.ok || (!a.edit && (!a.out || /^(mcp__owner__|(?:clock\.)?sleep\b)/i.test(a.sig)))) continue;
      const key = hash(a.sig + "\n" + a.out);
      if (!d.evidence.includes(key)) {
        this.progress = true;
        d.evidence.push(key);
      }
    }
  }

  // true — отчёт ведущему пока не отдавать.
  finish(run: Pick<Run, "turnCut" | "openSurvey" | "bgWaiting"> & Partial<Pick<Run, "softStop" | "agentLeft" | "bgLeft">>) {
    const d = this.data;
    if (d.phase === "queued") this.pause("Ход не начат. Проверь лимит и журнал.");
    if (d.phase !== "working") return true;
    if (run.bgWaiting) return true;
    if (this.settling) return true;
    const soft = run.softStop;
    const c = d.pending;
    if (c) d.checkpoint = c;
    const cut = run.turnCut;
    this.charge();
    d.since = undefined;
    if (run.agentLeft || run.bgLeft) {
      this.pause("Осталась фоновая работа. " + VERIFY);
    } else if (c && c.state !== "more" && (!cut || cut.kind === "quota" || !!soft)) {
      this.stop((c.state === "done" ? "Исполнитель сообщил о готовности. " : "Работе мешает препятствие. ") + c.note, c.state === "done");
    } else if (!this.bounds(false)) return true;
    else if (soft?.kind === "lead") this.pause(soft.why);
    else if (d.grace) this.warnedEnd();
    else if (soft?.kind === "memory") this.change("sleep", "В очередь после освобождения памяти", this.host.clock() + MIN);
    else if (cut?.kind === "quota" || d.waitWindow || soft?.kind === "limit") {
      this.change("quota", "Ждёт сброса лимита подписки");
    } else if (cut && cut.kind !== "turns") this.pause(cut.why + (cut.said ? ". Ответ программы: " + cut.said.replace(/\.$/, "") : "") + ". " + VERIFY);
    else if (run.openSurvey()) this.change("survey", "Ждёт ответа на вопросы");
    else {
      const waiting = (c?.inMin ?? 0) >= 5 || this.slept + (this.asleepAt === undefined ? 0 : this.host.clock() - this.asleepAt) >= 5 * MIN;
      d.stale = this.progress || waiting ? 0 : d.stale + 1;
      if (d.stale >= 3 || (!c && !cut && d.asked)) {
        this.stop(d.stale >= 3 ? "Три хода подряд без новых фактов" : "Исполнитель дважды не сообщил итог через job");
        return true;
      }
      if (!c && !cut) d.asked = true;
      this.change("sleep", !c && !cut ? "Переспрашиваю итог через job" : c?.note ?? "Предел шагов хода", this.host.clock() + (c?.inMin ?? 0) * MIN);
    }
    return true;
  }

  message() {
    const d = this.data;
    if (this.settling) throw fail("Завершается ход, повтори после остановки процессов", 409);
    if (d.phase === "working" && d.grace && !this.continuation) throw fail("Ход уже завершает работу перед пределом", 409);
    if (d.phase === "working" && !this.bounds(false)) throw fail("Бюджет исчерпан", 409);
    if (d.phase === "working" || (d.phase === "queued" && this.continuation)) return;
    if (d.phase === "survey" || d.phase === "sleep") {
      if (this.bounds()) {
        if (this.hourWake() !== undefined) throw fail("Шесть ходов за час. Дождись освобождения часового лимита.", 409);
        return this.change("queued", "В очереди после ответа");
      }
    }
    throw fail("Сначала продолжи долгую работу. После её окончания начни новую сессию.", 409);
  }

  resume(credits = false) {
    const d = this.data;
    if (d.phase !== "paused") throw fail("Работа уже продолжена или завершена", 409);
    d.missingSince = undefined;
    if (credits) d.credits = true;
    this.enqueue();
  }

  private hourWake() {
    const d = this.data;
    const hour = 60 * MIN;
    const now = this.host.clock();
    d.starts = (d.starts ?? []).filter(t => t > now - hour);
    return d.starts.length >= 6 ? d.starts[0]! + hour : undefined;
  }

  private waitForHour() {
    const wake = this.hourWake();
    if (wake === undefined) return false;
    this.change("sleep", "Шесть ходов за час. Продолжится автоматически", wake);
    return true;
  }

  private enqueue() {
    const d = this.data;
    if (!this.bounds()) return;
    if (this.waitForHour()) return;
    this.change("queued", "В очереди продолжения");
    this.continuation = true;
    try {
      this.host.send([AGAIN, LONG_NOTE, "Цель: " + d.goal, d.checkpoint?.note, d.asked ? "Обязательно сообщи итог через job." : ""].filter(Boolean).join("\n"));
    } catch (e) {
      this.pause((e as Error).message);
      throw e;
    } finally {
      this.continuation = false;
    }
  }

  tick() {
    const d = this.data;
    const now = this.host.clock();
    try {
      if (d.phase === "finished" || !this.bounds() || d.phase === "paused") return;
      if (d.phase === "working" && d.missingSince !== undefined && now - d.missingSince >= 10 * MIN) return void this.missing();
      if (d.grace && now >= d.grace && !this.settling) {
        this.warnedEnd();
        return;
      }
      if (d.phase === "sleep" && now >= (d.wake ?? Infinity)) return this.enqueue();
      if (d.phase !== "working" && d.phase !== "quota") return;
      if (this.sampling || now < this.poll) return;
      this.poll = now + 30000;
      this.sampling = true;
      const rev = this.revision;
      void this.host.read().catch(() => null).then(l => {
        if (rev !== this.revision) return;
        const ok = this.sample(l);
        this.save();
        this.host.emit();
        if (ok && d.phase === "quota") this.enqueue();
      }).catch(e => console.error("Долгая работа", e.message)).finally(() => { this.sampling = false; });
    } catch (e) {
      console.error("Долгая работа", (e as Error).message);
    }
  }
}

export function bindLong(run: Run, data: LongState, host: Host, restored = false) {
  run.job = new LongJob(data, host);
  run.job.arm(restored);
}
