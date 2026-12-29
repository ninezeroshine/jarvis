// Вход издалека: passkey, запасной пароль с кодом, регистрация устройства по коду с домашнего компьютера, сессии и
// подтверждение действия отпечатком. HTTP здесь нет: запросы принимает core/remote/gate.ts, домашние кнопки — core/routes/remote.ts.
// Всё одноразовое (код регистрации, вызов passkey, код TOTP и код с бумаги) гасится до первого ожидания и второй раз не годится.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AuthenticationResponseJSON, RegistrationResponseJSON, VerifiedRegistrationResponse } from "@simplewebauthn/server";
import { fail } from "../errors.ts";
import { Reply, str, type Call } from "../http.ts";
import { hashPassword, newSalt, newSecret, newToken, pairCode, paperCode, same, sha, showPaper, totpMatch, typed } from "./codes.ts";
import type { Device, Pending, PushSub, RemoteState, RemoteStore, Session } from "./store.ts";

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** Сессия по passkey: столько без захода и столько всего. По паролю — столько всего. */
const IDLE = 7 * DAY, WHOLE = 30 * DAY, BY_PASSWORD = 12 * HOUR;
/** Столько без касаний и клавиш — и вход заперт. */
const LOCK_MS = HOUR;
const PAIR_MS = 5 * MIN, PAIR_TRIES = 5;
/** Столько подключённое устройство ждёт «Это я», потом забыто. */
const WAIT_MS = 15 * MIN;
/** Сколько ждёт ответа вызов passkey. */
const ASK_MS = 3 * MIN;
const WALL_TRIES = 5, WALL_MS = 15 * MIN, WALL_MAX = DAY;
const DEVICES = 20, SESSIONS = 50, PAPER = 8, MARKS = 10;
/** Дольше браузеры cookie не держат. */
const MARK_MS = 400 * DAY;
/** Отметки захода и касания пишутся на диск не чаще. */
const TOUCH_MS = 5 * MIN;
/** ES256, RS256 и EdDSA: их умеют телефоны и Windows Hello. */
const ALGS = [-8, -7, -257];

/** Пакет грузится, когда вход понадобился: домашняя панель без него открывается как раньше. */
export const webauthn = () => import("@simplewebauthn/server");

export const COOKIE = "__Host-jarvis";
/** Метка браузера: по ней видно, что знакомый ключ пришёл из другого. Входа она не даёт. */
export const MARK = "__Host-jarvis-device";
/** Заголовок с ответом passkey на это самое действие (base64url от JSON). */
export const PROOF = "x-jarvis-proof";

const NO_ENTRY = "Вход не прошёл. Попробуй ещё раз";
const BAD_CODE = "Код не подошёл или устарел. Возьми новый на домашнем компьютере";

/**
 * Где стоит вход этого браузера: in — вошёл; waits — подключён по коду и ждёт «Это я» дома; locked — вошёл, но заперт до
 * отпечатка; out — входа нет или он кончился. Что на это отвечают — core/remote/gate.ts.
 */
export type Entry = { state: "in" | "locked"; session: Session } | { state: "waits"; device: Pending } | { state: "out" };

export interface LoginDeps {
  store: RemoteStore;
  /** Эти сессии кончились или заперты: оборвать их открытые ответы. */
  ended: (ids: string[]) => void;
  /** Вход вышел по сроку, и подписка на уведомления ушла вместе с ним: сказать об этом последним уведомлением. */
  lapsed?: (subs: PushSub[]) => void;
  now?: () => number;
  /** Счётчик времени, мс: перевод часов его не меняет. */
  tick?: () => number;
}

/** Причина отказа для журнала: свои слова вместо вызова, который пакет вписывает в текст ошибки. */
const why = (e: unknown) => {
  const s = (e as Error).message;
  return /challenge/i.test(s) ? "ответ просрочен, уже использован или не для этого действия" : s.slice(0, 120);
};
const cleanName = (v: unknown) => str(v, 200).replace(/[\p{C}<>]/gu, "").trim().slice(0, 40) || "Без имени";
const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));
/** Значение нашей cookie из заголовка; нет или не той формы — null. */
const tokenOf = (cookie: string | undefined, name: string) => {
  const v = (cookie ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
  return v && /^[\w-]{43}$/.test(v) ? v : null;
};
const setCookie = (name: string, token: string, ms: number) => `${name}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ms / 1000)}`;

/** Что подтвердили отпечатком — словами для журнала. */
const ACTS: readonly [RegExp, string][] = [
  [/^\/api\/settings$/, "настройки"], [/^\/api\/leads/, "Джарвис или помощник"], [/\/decide$/, "разрешение агенту"], [/\/context\/file$/, "файл правил"],
  [/\/actions\/save$/, "команда проекта"], [/^\/api\/(?:runs|proposals)/, "трата кредитов"],
  [/^\/api\/system\//, "выключение или перезапуск"],
];

export class Login {
  private readonly d: LoginDeps;
  private readonly now: () => number;
  /** Ключ вызовов passkey живёт, пока живо ядро: после перезапуска старые вызовы не годятся. */
  private readonly key = randomBytes(32);
  /** Использованные вызовы — до конца их срока. */
  private readonly spent = new Map<string, number>();
  private readonly tick: () => number;
  /** Последние касания по сессиям — по часам и по счётчику: на диске (Session.actAt) не каждое. */
  private readonly acts = new Map<string, { at: number; tick: number }>();
  private watching: NodeJS.Timeout | undefined;
  private pairing: { id: string; hash: string; until: number; left: number } | null = null;
  private setup: { salt: string; hash: string; totp: string; until: number } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  constructor(d: LoginDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.tick = d.tick ?? (() => performance.now());
  }

  private get s(): Readonly<RemoteState> {
    return this.d.store.state;
  }
  private get origin(): string {
    if (!this.s.on || !this.s.origin) throw fail("Доступ издалека выключен", 409);
    return this.s.origin;
  }
  private get rp(): string {
    return new URL(this.origin).hostname;
  }

  // ---------- Сессии ----------

  private lives(x: Session): boolean {
    const t = this.now();
    if (!x.device) return t - x.createdAt < BY_PASSWORD;
    return t - x.lastAt < IDLE && t - x.createdAt < WHOLE && this.s.devices.some((d) => d.id === x.device);
  }

  /** Где сейчас сессия с этим id: запрос шёл, а её могли отозвать или запереть. */
  at(id: string): "in" | "locked" | "out" {
    const x = this.s.sessions.find((y) => y.id === id);
    if (!x || !this.lives(x)) return "out";
    return x.locked || this.quiet(x) >= LOCK_MS ? "locked" : "in";
  }

  /** Сколько человека нет. Верен больший из двух счётов: часы переводят, а счётчик во сне компьютера может стоять. */
  private quiet(x: Session): number {
    let act = this.acts.get(x.id);
    if (!act) {
      // Новый вход или первый взгляд после старта ядра. Вход открыт до замка — час идёт от захода, отметку ему ставит entry
      const at = x.actAt ?? x.lastAt, gone = this.now() - at;
      // Отметка из будущего: часы перевели назад, и сколько прошло, уже не узнать
      act = { at, tick: this.tick() - (gone < -MIN ? LOCK_MS : gone) };
      this.acts.set(x.id, act);
    }
    return Math.max(this.now() - act.at, this.tick() - act.tick);
  }

  /** Сессия по её id, пока она внутри: запертая не годится. */
  alive(id: string): Session | null {
    return this.at(id) === "in" ? this.s.sessions.find((y) => y.id === id)! : null;
  }

  /** Подключены по коду и ещё ждут «Это я». */
  private get pending(): Pending[] {
    return (this.s.pending ?? []).filter((p) => this.now() - p.createdAt < WAIT_MS);
  }

  /** Где стоит вход по заголовку Cookie. Заход отмечается; отказ запертому — не заход. */
  entry(cookie: string | undefined): Entry {
    const token = tokenOf(cookie, COOKIE);
    if (!token) return { state: "out" };
    const hash = sha(token);
    const x = this.s.sessions.find((y) => y.hash === hash);
    if (!x) {
      const device = this.pending.find((p) => p.hash === hash);
      return device ? { state: "waits", device } : { state: "out" };
    }
    const state = this.at(x.id);
    if (state === "out") return { state };
    if (state === "locked") {
      this.lockIdle();
      return { state, session: x };
    }
    const t = this.now(), late = t - x.lastAt > TOUCH_MS;
    if (late || x.actAt === undefined)
      this.jot((s) => {
        const mine = s.sessions.find((y) => y.id === x.id)!, d = s.devices.find((y) => y.id === x.device);
        // Раньше захода: дальше его двигают и фоновые запросы, а час идёт только от касаний
        mine.actAt ??= mine.lastAt;
        if (!late) return;
        mine.lastAt = t;
        if (d) d.lastAt = t;
      });
    return { state, session: x };
  }

  /** Записать отметку. Сбой диска вход не останавливает: отметка повторится со следующим запросом. */
  private jot(act: (s: RemoteState) => void, closing = false): void {
    try {
      this.d.store.change(act, closing);
    } catch (e) {
      console.error("[remote]", (e as Error).message);
    }
  }

  // ---------- Замок ----------

  /**
   * Человек коснулся панели: час пошёл заново. Запертому это не поможет. На диск — не чаще TOUCH_MS: после перезапуска ядра
   * вход запрётся на эти минуты раньше, а не позже.
   */
  touch(cookie: string | undefined): Entry["state"] {
    const e = this.entry(cookie);
    if (e.state !== "in") return e.state;
    const { id, actAt = 0 } = e.session, t = this.now();
    this.acts.set(id, { at: t, tick: this.tick() });
    // Часы перевели назад — отметка на диске в будущем: её тоже поправить
    if (Math.abs(t - actAt) > TOUCH_MS) this.jot((s) => void (s.sessions.find((y) => y.id === id)!.actAt = t));
    return "in";
  }

  /**
   * Запирать в тот миг, когда вышел час: открытый поток событий срока сам не заметит. Таймер заводится до ближайшего замка, но
   * не дальше секунды: во сне компьютера он стоит, а часы переводят.
   */
  watch(): void {
    this.lockIdle();
    const left = this.s.sessions.filter((x) => !x.locked).map((x) => LOCK_MS - this.quiet(x));
    this.watching = setTimeout(() => this.watch(), Math.max(1, Math.min(1000, ...left))).unref();
  }
  close(): void {
    clearTimeout(this.watching);
  }

  /** Запереть, у кого вышел час. Отметка на диске рвёт открытые ответы один раз и переживает перевод часов и перезапуск ядра. */
  private lockIdle(): void {
    const due = this.s.sessions.filter((x) => !x.locked && this.at(x.id) === "locked").map((x) => x.id);
    if (!due.length) return;
    this.jot((s) => {
      for (const x of s.sessions) if (due.includes(x.id)) x.locked = true;
    }, true);
    this.d.ended(due);
  }

  /** Вход этого браузера, который отпирают; уже открытый (его отперла соседняя вкладка) тоже годится. */
  private held(cookie: string | undefined): Session {
    const e = this.entry(cookie);
    if (e.state === "in" || e.state === "locked") return e.session;
    throw fail("Нужен вход", 401);
  }

  /** Чем отпирать: отпечатком того устройства, которым вошли; вход паролем — паролем. */
  async unlockOptions(cookie: string | undefined) {
    const x = this.held(cookie), d = this.s.devices.find((y) => y.id === x.device);
    if (!d) return { password: true };
    return (await webauthn()).generateAuthenticationOptions({
      rpID: this.rp, challenge: this.ask(`unlock:${x.id}`), userVerification: "required", timeout: ASK_MS, allowCredentials: [{ id: d.cred.id, transports: d.cred.transports }],
    });
  }

  /** Отпереть. Вход остаётся прежним, поэтому и сроки его прежние. Код к паролю не нужен: вторая половина входа — cookie. */
  async unlock(b: Record<string, unknown>, cookie: string | undefined): Promise<void> {
    const x = this.held(cookie);
    const open = (s: RemoteState) => {
      const mine = s.sessions.find((y) => y.id === x.id);
      // Пока сверялся ответ, вход могли закончить, доступ — выключить, а срок — выйти: отпирание его не продлевает
      if (!s.on || !mine || !this.lives(mine)) throw fail("Нужен вход", 401);
      delete mine.locked;
      mine.actAt = mine.lastAt = this.now();
    };
    if (!x.device) await this.byPassword(str(b.password, 400), null, x.name, open);
    else {
      if (!(await this.proved(b.response, `unlock:${x.id}`, x.device))) throw fail("Не подтвердилось. Попробуй ещё раз", 403);
      this.d.store.change(open);
    }
    this.acts.delete(x.id);
  }

  /** Сессия по заголовку Cookie, если вошли. */
  session(cookie: string | undefined): Session | null {
    const e = this.entry(cookie);
    return e.state === "in" ? e.session : null;
  }

  /** Убрать кончившиеся: вызывается раз в минуту. */
  sweep(): void {
    const dead = this.s.sessions.filter((x) => !this.lives(x)).map((x) => x.id);
    const { pending, subscriptions } = this, late = (this.s.pending ?? []).filter((p) => !pending.includes(p));
    if (dead.length || late.length)
      this.end((s) => {
        s.sessions = s.sessions.filter((x) => !dead.includes(x.id));
        s.pending = pending;
      });
    for (const p of late) this.d.store.note("новое устройство забыто: дома не нажали «Это я»", p.name);
    const lost = subscriptions.filter((p) => !this.subscriptions.some((x) => x.endpoint === p.endpoint));
    if (lost.length) this.d.lapsed?.(lost);
    for (const [c, until] of this.spent) if (until < this.now()) this.spent.delete(c);
  }

  /**
   * Перемена, после которой часть сессий пропадает: их открытые ответы рвутся, а при closing — даже если диск не записался.
   * Уведомления приходят браузеру, пока он вошёл (запертый — тоже вошёл): вход кончился — подписки больше нет.
   */
  private end<T>(act: (s: RemoteState) => T, closing = true): T {
    const was = this.s.sessions.map((x) => x.id);
    try {
      return this.d.store.change((s) => {
        const out = act(s), inside = new Set(s.sessions.map((x) => x.mark));
        Login.unpush(s, (p) => !inside.has(p.mark));
        return out;
      }, closing);
    } finally {
      const left = new Set(this.s.sessions.map((x) => x.id));
      const gone = was.filter((id) => !left.has(id));
      for (const id of gone) this.acts.delete(id);
      if (gone.length) this.d.ended(gone);
    }
  }

  /** Завести сессию внутри уже идущей перемены (end: лишние вытесняются вместе с их открытыми ответами). */
  private open(s: RemoteState, x: Pick<Session, "hash" | "device" | "name" | "fresh" | "mark">): void {
    const t = this.now();
    s.sessions.push({ id: randomUUID(), createdAt: t, lastAt: t, actAt: t, ...x });
    // Больше полусотни сессий у одного человека не бывает: лишние — самые давние
    s.sessions = s.sessions.sort((a, b) => a.lastAt - b.lastAt).slice(-SESSIONS);
  }
  /** Новый вход заменяет прежний вход этого же браузера, в том числе запертый. */
  private static replace(s: RemoteState, cookie: string | undefined): void {
    const before = tokenOf(cookie, COOKIE);
    if (before) s.sessions = s.sessions.filter((x) => x.hash !== sha(before));
  }

  /** «Выйти» в этом браузере; ждущий «Это я» передумал — его устройство забыто. */
  logout(cookie: string | undefined): void {
    const e = this.entry(cookie);
    if (e.state === "out") return;
    if (e.state === "waits") return this.drop(e.device.id);
    const { id, name } = e.session;
    this.end((s) => void (s.sessions = s.sessions.filter((x) => x.id !== id)));
    this.d.store.note("выход", name);
  }

  // ---------- Метка браузера ----------

  /** Метка этого браузера: своя, если какое-то устройство её знает, иначе новая. Один браузер бывает у двух ключей. */
  private mark(cookie: string | undefined): { hash: string; set: string } {
    const own = tokenOf(cookie, MARK);
    const token = own && [...this.s.devices.flatMap((d) => d.marks ?? []), ...this.pending.map((p) => p.mark)].includes(sha(own)) ? own : newToken();
    return { hash: sha(token), set: setCookie(MARK, token, MARK_MS) };
  }
  /** Помнить метку. Лишние уходят с самых давних, но не те, где включены уведомления: чужие входы не лишат их владельца. */
  private static keep(d: Device, hash: string): void {
    const all = [...(d.marks ?? []).filter((h) => h !== hash), hash], told = (h: string) => !!d.push?.some((p) => p.mark === h);
    const rest = all.filter((h) => !told(h)).slice(-MARKS);
    d.marks = all.filter((h) => told(h) || rest.includes(h));
  }

  /** Вход открыт до меток: метка выдаётся в нём же, один раз. Возвращает cookie; null — выдавать нечего. */
  markLive(x: Session, cookie: string | undefined): string | null {
    if (!x.device || x.mark) return null;
    const m = this.mark(cookie);
    try {
      this.d.store.change((s) => {
        const d = s.devices.find((y) => y.id === x.device), mine = s.sessions.find((y) => y.id === x.id);
        if (d) Login.keep(d, m.hash);
        if (mine) mine.mark = m.hash;
      });
    } catch (e) {
      console.error("[remote]", (e as Error).message);
      return null;
    }
    return m.set;
  }

  // ---------- Вызов passkey ----------

  /**
   * Вызов помнит сам, для чего он и до какого времени: подпись ядра вместо списка ждущих, который чужой мог бы переполнить.
   * purpose — вход, регистрация по этому коду или одно действие одной сессии.
   */
  private ask(purpose: string): Uint8Array<ArrayBuffer> {
    const head = Buffer.alloc(24);
    randomBytes(16).copy(head);
    head.writeBigUInt64BE(BigInt(this.now() + ASK_MS), 16);
    return new Uint8Array(Buffer.concat([head, this.mac(head, purpose)]));
  }
  private mac(head: Buffer, purpose: string): Buffer {
    return createHmac("sha256", this.key).update(head).update(purpose).digest();
  }
  /** Погасить вызов: true — он выдан для этого, жив и ещё не использован. */
  private spend(challenge: string, purpose: string): boolean {
    const b = Buffer.from(challenge, "base64url");
    if (b.length !== 56 || !same(b.subarray(24), this.mac(b.subarray(0, 24), purpose))) return false;
    const until = Number(b.readBigUInt64BE(16)), id = b.toString("base64url");
    if (until < this.now() || this.spent.has(id)) return false;
    this.spent.set(id, until);
    return true;
  }

  /** Проверить ответ passkey на вызов purpose. Возвращает устройство; любой сбой — null и строка в журнале. */
  private async proved(raw: unknown, purpose: string, only?: string): Promise<Device | null> {
    const r = raw as AuthenticationResponseJSON | null;
    const d = this.s.devices.find((x) => x.cred.id === r?.id && (!only || x.id === only));
    try {
      if (!d) throw new Error("незнакомое устройство");
      if (r!.response?.userHandle && r!.response.userHandle !== this.s.user) throw new Error("чужой владелец");
      const v = await (await webauthn()).verifyAuthenticationResponse({
        response: r!, expectedChallenge: (c) => this.spend(c, purpose), expectedOrigin: this.origin, expectedRPID: this.rp, requireUserVerification: true,
        credential: { id: d.cred.id, publicKey: b64(d.cred.publicKey), counter: d.cred.counter },
      });
      if (!v.verified || !v.authenticationInfo.userVerified) throw new Error("подпись не сошлась");
      // Пока сверялась подпись, устройство могли отключить
      return this.d.store.change((s) => {
        const live = s.devices.find((x) => x.id === d.id);
        if (live) Object.assign(live, { lastAt: this.now(), cred: { ...live.cred, counter: Math.max(live.cred.counter, v.authenticationInfo.newCounter) } });
        return live ?? null;
      });
    } catch (e) {
      this.d.store.note(`отказ passkey: ${why(e)}`, d?.name, true);
      return null;
    }
  }

  async passkeyOptions() {
    return (await webauthn()).generateAuthenticationOptions({ rpID: this.rp, challenge: this.ask("login"), userVerification: "required", timeout: ASK_MS });
  }

  /**
   * Вход: возвращает cookie, первой — сессии. Passkey переезжает между устройствами вместе с аккаунтом, поэтому знакомый ключ
   * из браузера без метки владелец видит строкой. Это сигнал, а не запрет: cookie стирают и сами.
   */
  async passkey(b: Record<string, unknown>, cookie: string | undefined): Promise<string[]> {
    const d = await this.proved(b.response, "login");
    if (!d) throw fail(NO_ENTRY, 403);
    const token = newToken(), m = this.mark(cookie);
    const strange = this.end((s) => {
      const live = s.devices.find((x) => x.id === d.id);
      // Пока сверялась подпись, устройство могли отключить, а доступ — выключить: вход дождался бы следующего включения
      if (!s.on || !live) throw fail(NO_ENTRY, 403);
      Login.replace(s, cookie);
      this.open(s, { hash: sha(token), device: d.id, name: d.name, mark: m.hash });
      const strange = !live.marks?.includes(m.hash);
      if (strange) live.strange = m.hash;
      Login.keep(live, m.hash);
      return strange;
    }, false);
    this.d.store.note(strange ? "вход знакомым ключом из нового браузера" : "вход", d.name);
    return [setCookie(COOKIE, token, WHOLE), m.set];
  }

  // ---------- Подтверждение действия ----------

  /**
   * Действие, которому нужен отпечаток. Первый запрос получает 428 с вызовом, повтор того же запроса несёт ответ в
   * заголовке PROOF. Вызов привязан к сессии, адресу и телу: подтвердить одно, а выполнить другое нельзя. null — можно.
   */
  async confirm(c: Call): Promise<Reply | null> {
    const x = this.alive(c.session ?? "");
    if (!x) throw fail("Нужен вход", 401);
    const mine = this.s.devices.filter((d) => !x.device || d.id === x.device);
    if (!mine.length) throw fail("Это действие подтверждают отпечатком или Face ID, а такого устройства нет. Сделай это с домашнего компьютера", 403);
    const purpose = `act:${x.id}:${sha(`${c.req.method}\n${c.url.pathname}${c.url.search}\n${JSON.stringify(c.b)}`)}`;
    const given = c.req.headers[PROOF];
    if (given === undefined)
      return new Reply(428, {
        error: "Подтверди отпечатком или Face ID",
        confirm: await (await webauthn()).generateAuthenticationOptions({
          rpID: this.rp, challenge: this.ask(purpose), userVerification: "required", timeout: ASK_MS,
          allowCredentials: mine.map((d) => ({ id: d.cred.id, transports: d.cred.transports })),
        }),
      });
    let answer: unknown = null;
    try {
      answer = JSON.parse(Buffer.from(String(given), "base64url").toString("utf8"));
    } catch {
      // не разобралось — отказ ниже
    }
    const d = await this.proved(answer, purpose, x.device ?? undefined);
    if (!d || !this.alive(x.id)) throw fail("Подтверждение не прошло: действие не выполнено", 403);
    this.d.store.note(`подтверждено отпечатком: ${c.b.access !== undefined ? "уровень допуска" : (ACTS.find(([re]) => re.test(c.url.pathname))?.[1] ?? "действие")}`, d.name);
    return null;
  }

  // ---------- Новое устройство ----------

  /** Дома: код на пять минут. Прежний код гаснет. */
  pair(): { code: string; until: number; url: string } {
    const url = `${this.origin}/auth/`;
    if (this.s.devices.length + this.pending.length >= DEVICES) throw fail(`Подключено уже ${DEVICES} устройств: отключи лишние`, 409);
    const code = pairCode();
    this.pairing = { id: randomUUID(), hash: sha(code), until: this.now() + PAIR_MS, left: PAIR_TRIES };
    return { code, until: this.pairing.until, url };
  }

  async registerOptions(b: Record<string, unknown>) {
    const p = this.pairing;
    if (!p || p.until < this.now()) throw fail(BAD_CODE, 403);
    if (!same(Buffer.from(sha(typed(str(b.code, 40)))), Buffer.from(p.hash))) {
      if (--p.left <= 0) this.pairing = null;
      this.d.store.note("отказ: неверный код нового устройства", undefined, true);
      throw fail(BAD_CODE, 403);
    }
    return (await webauthn()).generateRegistrationOptions({
      rpName: "Jarvis", rpID: this.rp, userName: "Jarvis", userDisplayName: "Jarvis", userID: b64(this.s.user), challenge: this.ask(`register:${p.id}`), timeout: ASK_MS,
      attestationType: "none", supportedAlgorithmIDs: ALGS, authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: this.s.devices.map((d) => ({ id: d.cred.id, transports: d.cred.transports })),
    });
  }

  /**
   * Завести устройство. Оно только ждёт: впустит его «Это я» дома (known). Код гаснет до проверки ответа: второй такой же
   * запрос его уже не найдёт. Возвращает cookie, первой — ту, что станет входом.
   */
  async register(b: Record<string, unknown>, cookie: string | undefined): Promise<string[]> {
    const name = cleanName(b.name);
    const take = (challenge: string) => {
      const p = this.pairing;
      if (!p || p.until < this.now() || !this.spend(challenge, `register:${p.id}`)) return false;
      this.pairing = null;
      return true;
    };
    let made: VerifiedRegistrationResponse;
    try {
      made = await (await webauthn()).verifyRegistrationResponse({
        response: b.response as RegistrationResponseJSON, expectedChallenge: take, expectedOrigin: this.origin, expectedRPID: this.rp, requireUserVerification: true, supportedAlgorithmIDs: ALGS,
      });
      if (!made.verified) throw new Error("подпись не сошлась");
    } catch (e) {
      this.d.store.note(`отказ новому устройству: ${why(e)}`, name, true);
      throw fail(BAD_CODE, 403);
    }
    const { credential } = made.registrationInfo;
    const token = newToken(), m = this.mark(cookie), before = tokenOf(cookie, COOKIE);
    this.d.store.change((s) => {
      // Этот же браузер мог ждать по прежнему коду: ждёт одно устройство, а не два
      const others = this.pending.filter((p) => !before || p.hash !== sha(before));
      // Пока сверялся ответ, доступ могли выключить
      if (!s.on || s.devices.length + others.length >= DEVICES || [...s.devices, ...others].some((d) => d.cred.id === credential.id)) throw fail(BAD_CODE, 403);
      s.pending = [...others, {
        id: randomUUID(), name, createdAt: this.now(), hash: sha(token), mark: m.hash,
        cred: { id: credential.id, publicKey: Buffer.from(credential.publicKey).toString("base64url"), counter: credential.counter, transports: (credential.transports ?? []).map(String).slice(0, 8) },
      }];
    });
    this.d.store.note("новое устройство ждёт «Это я»", name);
    return [setCookie(COOKIE, token, WHOLE), m.set];
  }

  // ---------- Пароль с кодом ----------

  /** Вход паролем с кодом: возвращает cookie. */
  async password(b: Record<string, unknown>, cookie: string | undefined): Promise<string[]> {
    const token = newToken(), name = cleanName(b.name), own = tokenOf(cookie, MARK);
    await this.byPassword(str(b.password, 400), typed(str(b.code, 40)), name, (s) => {
      Login.replace(s, cookie);
      this.open(s, { hash: sha(token), device: null, name, fresh: true, ...(own ? { mark: sha(own) } : {}) });
    });
    this.d.store.note("вход паролем", name);
    return [setCookie(COOKIE, token, BY_PASSWORD)];
  }

  /** Пароль сошёлся — выполнить act. По одной попытке за раз, чтобы пачка запросов не обошла счёт ошибок. */
  private async byPassword(password: string, code: string | null, name: string, act: (s: RemoteState) => void): Promise<void> {
    if (this.waiting >= 4) throw fail("Слишком много попыток сразу: подожди минуту", 429);
    this.waiting++;
    const mine = this.queue.then(() => this.tryPassword(password, code, name, act));
    this.queue = mine.catch(() => undefined);
    try {
      return await mine;
    } finally {
      this.waiting--;
    }
  }

  /** code — null, когда паролем отпирают уже открытый вход. */
  private async tryPassword(password: string, code: string | null, name: string, act: (s: RemoteState) => void): Promise<void> {
    const t = this.now(), { until } = this.s.wall;
    if (until > t) throw fail(`Вход паролем закрыт из-за ошибок: попробуй через ${Math.ceil((until - t) / MIN)} мин. Вход по отпечатку или Face ID работает`, 429);
    // Ошибка записана раньше проверки: перезапуск ядра посреди неё счёт не обнулит. Успех её снимет
    this.d.store.change((s) => {
      if (++s.wall.fails < WALL_TRIES) return;
      s.wall = { fails: 0, until: t + Math.min(WALL_MS * 2 ** Math.min(s.wall.rounds, 20), WALL_MAX), rounds: s.wall.rounds + 1 };
    });
    // Пароля нет — считается так же долго: по времени ответа этого не узнать
    const p = this.s.password;
    const hash = await hashPassword(password, p?.salt ?? "AAAA");
    const fits = this.end((s) => {
      const q = s.password;
      if (!p || !q || q.hash !== p.hash || !same(Buffer.from(hash), Buffer.from(q.hash)) || !s.on) return false;
      if (code === null) {
        // cookie этого входа уже при запросе
      } else if (/^\d{6}$/.test(code)) {
        const step = totpMatch(q.totp, code, q.step, this.now());
        if (step === null) return false;
        q.step = step;
      } else {
        const i = q.codes.indexOf(sha(code));
        if (i === -1) return false;
        q.codes.splice(i, 1);
      }
      s.wall = { fails: 0, until: 0, rounds: 0 };
      act(s);
      return true;
    }, false);
    if (fits) return;
    this.d.store.note(code === null ? "отказ: пароль у замка" : "отказ: пароль или код", name, true);
    if (this.s.wall.until > this.now()) this.d.store.note("вход паролем закрыт из-за ошибок");
    throw fail(code === null ? "Пароль не подошёл" : "Пароль или код не подошли", 403);
  }

  /** Дома: новый пароль. Действует после кода из приложения — иначе опечатка в секрете заперла бы запасной вход. */
  async newPassword(password: unknown): Promise<{ secret: string; uri: string }> {
    if (!this.s.origin) throw fail("Сначала укажи адрес панели в интернете", 409);
    if (typeof password !== "string" || [...password].length < 12) throw fail("Пароль — не короче 12 знаков");
    if (password.length > 200) throw fail("Пароль — не длиннее 200 знаков");
    const salt = newSalt(), totp = newSecret();
    this.setup = { salt, hash: await hashPassword(password, salt), totp, until: this.now() + 15 * MIN };
    const uri = `otpauth://totp/${encodeURIComponent(`Jarvis:${new URL(this.s.origin).hostname}`)}?secret=${totp}&issuer=Jarvis`;
    return { secret: totp, uri };
  }

  /** Код из приложения сошёлся: пароль действует, прежние входы паролем кончились. Коды с бумаги показываются один раз. */
  acceptPassword(code: unknown): { codes: string[] } {
    const p = this.setup;
    if (!p || p.until < this.now()) throw fail("Задай пароль заново: прошло больше 15 минут", 409);
    const step = totpMatch(p.totp, typed(str(code, 20)), 0, this.now());
    if (step === null) throw fail("Код не подошёл: проверь, что в приложении именно этот секрет, а часы телефона идут верно");
    const codes = Array.from({ length: PAPER }, paperCode);
    this.end((s) => {
      s.password = { salt: p.salt, hash: p.hash, totp: p.totp, step, codes: codes.map(sha) };
      s.sessions = s.sessions.filter((x) => x.device);
      s.wall = { fails: 0, until: 0, rounds: 0 };
    });
    this.setup = null;
    this.d.store.note("новый пароль");
    return { codes: codes.map(showPaper) };
  }

  /** Дома: новые коды на бумагу, прежние больше не годятся. */
  newCodes(): { codes: string[] } {
    const codes = Array.from({ length: PAPER }, paperCode);
    this.d.store.change((s) => {
      if (!s.password) throw fail("Сначала задай пароль", 409);
      s.password.codes = codes.map(sha);
    });
    this.d.store.note("новые коды на бумагу");
    return { codes: codes.map(showPaper) };
  }

  // ---------- Устройства ----------

  /** Отключить устройство (или вход паролем) вместе с его сессиями; ждущему «Это я» — отказать. */
  drop(id: string): void {
    const d = [...this.s.devices, ...this.pending].find((x) => x.id === id), x = this.s.sessions.find((y) => y.id === id && !y.device);
    if (!d && !x) throw fail("Такого устройства уже нет", 404);
    this.end((s) => {
      s.devices = s.devices.filter((y) => y.id !== id);
      s.pending = s.pending?.filter((y) => y.id !== id);
      s.sessions = s.sessions.filter((y) => y.device !== id && y.id !== id);
    });
    this.d.store.note("отключено", (d ?? x)!.name);
  }

  /** Дома: «Это я». Ждущее устройство подключено, и его браузер вошёл; об остальных панель больше не напоминает. */
  known(id: string): void {
    const p = this.pending.find((x) => x.id === id);
    if (!p && ![...this.s.devices, ...this.s.sessions].some((x) => x.id === id)) throw fail("Это устройство уже не ждёт: покажи ему новый код", 404);
    this.end((s) => {
      for (const x of s.sessions) if (x.id === id) delete x.fresh;
      for (const x of s.devices)
        if (x.id === id) {
          delete x.fresh;
          delete x.strange;
        }
      if (!p) return;
      const t = this.now();
      s.pending = s.pending!.filter((x) => x.id !== id);
      s.devices.push({ id, name: p.name, createdAt: t, lastAt: t, marks: [p.mark], cred: p.cred });
      this.open(s, { hash: p.hash, device: id, name: p.name, mark: p.mark });
    }, false);
    if (p) this.d.store.note("устройство подключено", p.name);
  }

  /** «Выйти везде»: сессии кончились, устройства остались — войти снова можно их отпечатком. Кто ждал «Это я», забыт. */
  exitAll(): void {
    this.end((s) => {
      s.sessions = [];
      s.pending = [];
    });
    this.d.store.note("выход везде");
  }

  /** Доступ выключен или сменил адрес: сессии кончились, начатая регистрация и вызовы не годятся. closing — как у end. */
  shut(act: (s: RemoteState) => void, closing = true): void {
    this.pairing = null;
    this.setup = null;
    this.end((s) => {
      s.sessions = [];
      s.pending = [];
      act(s);
    }, closing);
  }

  // ---------- Уведомления ----------

  private static unpush(s: RemoteState, gone: (p: PushSub) => boolean): void {
    for (const d of s.devices) if (d.push) d.push = d.push.filter((p) => !gone(p));
  }
  /** Чья подписка у браузера с этой меткой. */
  private static holder = (s: Readonly<RemoteState>, mark: string | undefined): Device | undefined => s.devices.find((d) => d.push?.some((p) => p.mark === mark));

  /**
   * Подписка браузера, в котором открыт этот вход; undefined — её нет, null — у этого входа её и не бывает: вошли паролем,
   * устройства у него нет. Включённую до входа паролем видно и из него: её можно сменить и выключить.
   */
  pushOf(session: string): PushSub | null | undefined {
    const x = this.s.sessions.find((y) => y.id === session);
    return Login.holder(this.s, x?.mark)?.push!.find((p) => p.mark === x!.mark) ?? (x?.device ? undefined : null);
  }
  /** Записать подписку этого браузера вместо прежней; null — выключить. */
  setPush(session: string, sub: Omit<PushSub, "mark"> | null): void {
    if (this.pushOf(session) === null) throw fail("Уведомления приходят только устройству, которое подключено по коду: вход паролем их не получает", 409);
    const { mark, device } = this.s.sessions.find((y) => y.id === session)!;
    this.d.store.change((s) => {
      const d = s.devices.find((y) => y.id === device) ?? Login.holder(s, mark);
      Login.unpush(s, (p) => p.mark === mark || p.endpoint === sub?.endpoint);
      if (sub && d && mark) d.push = [...(d.push ?? []), { mark, ...sub }];
    });
  }
  /** Служба доставки ответила, что этой подписки больше нет. */
  dropPush(endpoint: string): void {
    this.jot((s) => Login.unpush(s, (p) => p.endpoint === endpoint));
  }
  /** Кому слать. Запертый телефон уведомления получает; чей вход кончился, у того подписки уже нет (end). */
  get subscriptions(): readonly PushSub[] {
    return this.s.on ? this.s.devices.flatMap((d) => d.push ?? []) : [];
  }
  /** Ключи подписи перед службами доставки: одни на всё время, иначе прежние подписки перестали бы приниматься. */
  pushKeys(make: () => { publicKey: string; privateKey: string }): { publicKey: string; privateKey: string } {
    return this.s.push ?? this.d.store.change((s) => (s.push = make()));
  }

  /**
   * Строки устройств: подключённые, ждущие «Это я» и входы паролем. here — то, с которого смотрят; strange — метка
   * незнакомого браузера, который последним вошёл ключом устройства: по ней видно, что пришёл ещё один.
   */
  devices(session: string | null) {
    const { devices, sessions } = this.s;
    const live = sessions.filter((x) => this.lives(x)), own = live.find((x) => x.id === session)?.mark;
    const row = ({ id, name, createdAt, lastAt, fresh }: Device | Session, kind: "passkey" | "password", mine: Session[], strange: string | null = null) => {
      const here = mine.some((x) => x.id === session);
      // Самому новому устройству о себе не напоминаем
      return { id, name, kind, createdAt, lastAt, inside: mine.length > 0, here, fresh: (fresh === true && !here) || strange !== null, waits: false, strange };
    };
    return [
      ...this.pending.map(({ id, name, createdAt }) => ({ id, name, kind: "passkey" as const, createdAt, lastAt: createdAt, inside: false, here: false, fresh: true, waits: true, strange: null })),
      // Новый браузер того же ключа видят все остальные, и прежний телефон с этим ключом тоже
      ...devices.map((d) => row(d, "passkey", live.filter((x) => x.device === d.id), d.strange && d.strange !== own ? d.strange : null)),
      ...live.filter((x) => !x.device).map((x) => row(x, "password", [x])),
    ];
  }

  /** Что о входе видит панель: без секретов, хешей и ключей. */
  view(session: string | null) {
    const { password, wall } = this.s;
    return {
      devices: this.devices(session).map((d) => ({ ...d, strange: d.strange !== null })),
      password: password ? { codesLeft: password.codes.length } : null,
      closedUntil: wall.until > this.now() ? wall.until : null,
      pairingUntil: this.pairing && this.pairing.until > this.now() ? this.pairing.until : null,
      log: this.d.store.recent(30),
    };
  }
}
