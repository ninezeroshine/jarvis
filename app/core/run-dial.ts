// Уровень мышления, скорость и переключатели живого процесса. Меняют их четверо: владелец, настройки одного хода («Подумать
// глубже», «Быстро»), смена модели и слово режима в реплике. Просьбы идут программе по одной, и каждая несёт всё сразу: по
// отдельности одна сбросила бы другую (проба 2026-12-26: у Claude Code уровень без ключа ultracode выключает Ultra Code).
// Что послать, решается, когда подошла очередь, поэтому последнее слово — за последним изменением, а не за последним ответом.
// Пока просьба не подтверждена, сообщения программе не уходят (busy, Inbox в core/runner.ts).
import type { EngineSession } from "./engines/types.ts";
import { switchTitle, type RunModes, type TurnSettings } from "./engines/modes.ts";
import type { Effort } from "./effort.ts";

/** Ответ живой программы на просьбу: ok — её ответ, no — почему его нет, словами; late — промолчала, off — просить некого или она так не умеет. */
export type Asked<T> = { ok: T } | { no: string; late?: true; off?: true };

/** Что меняет владелец: уровень или один переключатель. */
type Choice = { effort: string | null } | { id: string; on: boolean };

export interface DialHost {
  /** Живой процесс; null — его нет, выбор дойдёт до программы со следующим подъёмом. */
  session(): EngineSession | null;
  asked<T>(p: Promise<T>, ms?: number): Promise<Asked<T>>;
  /** Ход идёт со словом режима в реплике владельца. */
  word(): boolean;
  /** Программа не подтвердила уровень, модель или переключатели: на чём она работает, неизвестно. Процесс пора сменить. */
  lost(why: string): void;
  /** Программа не держит эти переключатели: у запуска они выключаются. */
  dropped(ids: string[], why: string): void;
  /** Просьб больше нет: сообщения можно отдавать. */
  free(): void;
}

/** Сколько ждать первого ответа только что поднятой программы: до него она поднимает свои серверы. */
const FIRST_MS = 60e3;
const DEAF = "программа не меняет уровень на ходу";
const same = (a: RunModes | null, b: RunModes) => !!a && a.effort === b.effort && a.speed === b.speed && !!a.word === !!b.word && a.on.length === b.on.length && b.on.every((x) => a.on.includes(x));

export class RunDial {
  /** Уровень, поднятый на один ход. */
  deep: Effort | null = null;
  /** Скорость на один ход; null — обычная. */
  speed: string | null = null;
  /** Процесс не подтвердил, на чём работает: новых сообщений ему не отдают. */
  bad = false;
  private steady: string | null = null;
  /** Уровень, на котором программа шла до поднятого, если он не тот, что выбран: «по умолчанию» приходит из её настроек. */
  private base: string | null = null;
  private on: readonly string[] = [];
  /** Что программа подтвердила последним; null — неизвестно. */
  private told: RunModes | null = null;
  /** Процесс ещё ни на что не ответил: он может подниматься, и срок ожидания у него свой (FIRST_MS). */
  private fresh = true;
  /** Поднятая программа не сказала, держит ли переключатели. Второй раз подряд — запуск идёт без них: иначе подъёмам нет конца. */
  private unsure = false;
  /** Очередь просьб этого процесса. У нового процесса она своя: молчание прежнего его не держит. */
  private line = { jobs: 0, tail: Promise.resolve() as Promise<unknown> };
  private readonly h: DialHost;
  constructor(h: DialHost) {
    this.h = h;
  }

  /** Процесс поднимается с этим уровнем и переключателями. */
  start(effort: string | null, on: readonly string[]) {
    this.deep = this.speed = null;
    this.bad = false;
    this.steady = effort;
    this.base = null;
    this.on = on;
    this.told = { effort, on };
    this.fresh = true;
    this.line = { jobs: 0, tail: Promise.resolve() };
  }

  get busy() {
    return this.line.jobs > 0;
  }

  /** Все просьбы, отправленные до этой минуты, отвечены. */
  settled(): Promise<unknown> {
    return this.line.tail;
  }

  private want(): RunModes {
    return { effort: this.deep ?? this.base ?? this.steady, on: this.on, ...(this.speed ? { speed: this.speed } : {}), ...(this.h.word() ? { word: true } : {}) };
  }

  /** Ход идёт на своих настройках: уровень или скорость ещё не возвращены. */
  get raised() {
    return this.deep !== null || this.speed !== null;
  }

  /** Программа уже взяла эти настройки хода. */
  took(turn: TurnSettings) {
    return (!turn.effort || turn.effort === this.deep) && (!turn.speed || turn.speed === this.speed);
  }

  /** Встать в очередь. Очереди нет — просьба уходит в этом же вызове: раньше всего, что ядро пошлёт следом. */
  private queue<T>(job: (q: EngineSession) => Promise<T>): Promise<T | null> {
    const line = this.line;
    const run = async () => {
      const q = this.h.session();
      return q && line === this.line ? job(q) : null;
    };
    const p = line.jobs++ ? line.tail.then(run) : run();
    line.tail = p.catch(() => undefined).then(() => {
      if (!--line.jobs && line === this.line) this.h.free();
    });
    return p;
  }

  /** Просьба со сроком: у процесса, который ещё ни разу не ответил, он длиннее. */
  private async ask<T>(p: Promise<T>): Promise<Asked<T>> {
    const a = await this.h.asked(p, this.fresh ? FIRST_MS : undefined);
    if ("ok" in a) this.fresh = false;
    return a;
  }

  /** Послать программе то, что сейчас должно действовать. Ответ — почему не вышло. */
  private async push(q: EngineSession, want: RunModes, force = false): Promise<string | null> {
    if (!force && same(this.told, want)) return null;
    if (!q.setModes && !q.setEffort) return this.told?.effort === want.effort ? null : DEAF;
    const a = await this.ask(q.setModes ? q.setModes(want) : q.setEffort!(want.effort));
    if (q !== this.h.session()) return null;
    if ("no" in a) {
      // Промолчавшая могла и принять
      if (a.late) this.told = null;
      return a.no;
    }
    this.told = want;
    return null;
  }

  /** Что действует на деле — её словами; нет такого метода — считаем, что приняла просимое. */
  private async read(q: EngineSession, ms?: number): Promise<Asked<Awaited<ReturnType<NonNullable<EngineSession["modesNow"]>>>>> {
    return q.modesNow ? this.h.asked(q.modesNow(), ms) : { ok: { effort: this.told ? this.told.effort : this.steady, on: this.told?.on ?? this.on } };
  }

  /**
   * Видимое владельцу и то, что держит программа, сходятся: чего она не держит — выключается с причиной; держит лишнее —
   * процесс меняется, просить её об этом второй раз нечего.
   */
  private async keepOn(q: EngineSession, now: { on: readonly string[]; why?: string }) {
    if (q !== this.h.session()) return;
    const extra = now.on.filter((x) => !this.on.includes(x));
    if (extra.length) return this.fail(`программа оставила включённым ${extra.map(switchTitle).join(", ")}`);
    const lost = this.on.filter((x) => !now.on.includes(x));
    if (!lost.length) return;
    this.on = this.on.filter((x) => now.on.includes(x));
    this.h.dropped(lost, now.why ?? "программа его не приняла");
    await this.push(q, this.want());
  }

  /**
   * Процесс только что поднят: держит ли он переключатели, с которыми стартовал. Первое сообщение ждёт ответа. Промолчал —
   * видимое «включён» ничем не подтверждено: работу берёт новый процесс.
   */
  check() {
    if (!this.on.length) return;
    void this.queue(async (q) => {
      const now = await this.read(q, FIRST_MS);
      if (q !== this.h.session()) return;
      if ("ok" in now) {
        this.unsure = this.fresh = false;
        return this.keepOn(q, now.ok);
      }
      if (this.unsure) this.h.dropped([...this.on], now.no);
      this.unsure = !this.unsure;
      this.fail(now.no);
    });
  }

  /** Поставить уровень и скорость на ход, который сейчас начнётся. Ответ — почему не вышло; прежнее возвращает back в любом случае. */
  async raise(turn: TurnSettings): Promise<string | null> {
    const level = (turn.effort ?? null) as Effort | null;
    return this.queue(async (q) => {
      if (this.bad) return "программа не подтвердила, на чём работает";
      if (!q.setModes && !q.setEffort) return DEAF;
      if (turn.speed && !q.setModes) return "программа не меняет скорость";
      const was = await this.read(q);
      if ("no" in was) return was.no;
      if (was.ok.effort !== this.steady) this.base = was.ok.effort;
      this.told = { ...this.want(), effort: was.ok.effort, on: was.ok.on };
      this.deep = level;
      this.speed = turn.speed ?? null;
      const no = await this.push(q, this.want());
      if (no !== null || !level) return no;
      const now = await this.read(q);
      if ("no" in now) return now.no;
      if (now.ok.effort === level) return null;
      this.told = { ...this.want(), effort: now.ok.effort };
      return `программа оставила уровень ${now.ok.effort ?? "по умолчанию"}`;
    });
  }

  /** Ход кончился: дальше действует выбор запуска. Подтверждает его сама программа; промолчала или не приняла — lost. */
  back() {
    this.deep = this.speed = null;
    if (!this.h.session() || (!this.busy && same(this.told, this.want()))) return;
    void this.queue(async (q) => {
      const want = this.want();
      if (same(this.told, want)) return;
      let no = this.told ? await this.push(q, want) : "программа не ответила, какой уровень действует";
      if (no === null && q === this.h.session()) {
        const now = await this.read(q);
        if ("no" in now) no = now.no;
        else if (want.effort !== null && now.ok.effort !== want.effort) no = `программа оставила уровень ${now.ok.effort ?? "по умолчанию"}`;
        else await this.keepOn(q, now.ok);
      }
      if (no !== null && q === this.h.session()) this.fail(no);
    });
  }

  private fail(why: string) {
    this.bad = true;
    this.h.lost(why);
  }

  /** Слово режима в реплике владельца: программа узнаёт о нём раньше самой реплики. */
  async word(): Promise<string | null> {
    if (!this.busy && same(this.told, this.want())) return null;
    return this.queue((q) => this.push(q, this.want()));
  }

  /**
   * Выбор владельца: действует, когда программа его приняла. took — выбор теперь у запуска; зовётся раньше смены процесса,
   * чтобы новый поднялся уже с ним. Процесс за это время сменился — выбор уходит новому.
   */
  async choose(next: Choice, took: () => void): Promise<string | null> {
    for (;;) {
      if (!this.h.session()) {
        took();
        return null;
      }
      const r = await this.queue((q) => this.chosen(q, next, took));
      if (r) return r.no;
    }
  }

  /** null — процесс сменился раньше ответа. */
  private async chosen(q: EngineSession, next: Choice, took: () => void): Promise<{ no: string | null } | null> {
    const was = this.on;
    const level = "effort" in next;
    if (level ? !q.setModes && !q.setEffort : !q.setModes) {
      if (level) took();
      return { no: level ? null : "программа так не умеет" };
    }
    if (!level) this.on = next.on ? [...new Set([...was, next.id])] : was.filter((x) => x !== next.id);
    let no = await this.push(q, level ? { ...this.want(), effort: next.effort } : this.want(), true);
    if (q !== this.h.session()) return null;
    if (no === null && !level) {
      const now = await this.read(q);
      if (q !== this.h.session()) return null;
      if ("no" in now) [no, this.told] = [now.no, null];
      else if (now.ok.on.includes(next.id) !== next.on) no = next.on ? (now.ok.why ?? "программа его не приняла") : `программа оставила включённым ${switchTitle(next.id)}`;
    }
    if (no === null) {
      // Выбор уровня посреди хода главнее поднятого на этот ход
      if (level) [this.steady, this.base, this.deep] = [next.effort, null, null];
      took();
      return { no };
    }
    // Выключение действует и без согласия программы: дальше работает новый процесс, без режима
    if (!level && !next.on) {
      took();
      this.fail(no);
      return { no: null };
    }
    this.on = was;
    // Отказалась — переключатели прежние; промолчала — могла и принять
    if (!level && this.told) await this.push(q, this.want());
    if (!this.told && q === this.h.session()) this.fail(no);
    return { no };
  }

  /**
   * Сменить модель: уровень, который программа взяла из своих настроек, другой модели не подойдёт, а переключателя у неё может
   * не быть. Промолчала — новую модель берёт новый процесс. took — как у choose. null — процесс сменился раньше ответа.
   */
  async model(change: () => Promise<void>, took: () => void): Promise<{ no: string | null } | null> {
    return this.queue(async (q) => {
      const a = await this.ask(change());
      if (q !== this.h.session()) return null;
      if ("no" in a && !a.late) return { no: a.no };
      took();
      this.base = null;
      const no = "no" in a ? a.no : await this.push(q, this.want());
      if (no !== null) {
        if (q === this.h.session()) this.fail(no);
      } else if (this.on.length) {
        const now = await this.read(q);
        if ("ok" in now) await this.keepOn(q, now.ok);
        else if (q === this.h.session()) this.fail(now.no);
      }
      return { no: null };
    });
  }
}
