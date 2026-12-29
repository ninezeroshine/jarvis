// Что вход издалека хранит на диске: адрес, устройства с passkey, сессии, пароль с кодами и счёт ошибок. Правила —
// docs/boundaries/remote.md. Файл назван как хранилище (vault….json), чтобы правила ядра закрывали его от агентов наравне с
// ключами: в нём секрет одноразовых кодов.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fail } from "../errors.ts";
import { keepBroken, readJson, writeAtomic } from "../files.ts";
import type { Link } from "./tunnel.ts";

export interface Credential {
  id: string;
  publicKey: string;
  counter: number;
  transports: string[];
}

/** Подписка одного браузера на уведомления: адрес доставки и ключи, которые выдал он сам. */
export interface PushSub {
  /** SHA-256 метки браузера: один passkey бывает в двух, и настройка у каждого своя. */
  mark: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  /** О чём говорить (NewsKind в core/news.ts). */
  kinds: string[];
}

/** Телефон или компьютер с passkey. */
export interface Device {
  id: string;
  name: string;
  createdAt: number;
  lastAt: number;
  /** Подключено до того, как ядро стало ждать «Это я», и владелец его ещё не признал: панель держит об этом строку. */
  fresh?: boolean;
  /** SHA-256 меток браузеров, из которых этим ключом входили. Нет — устройство подключено раньше меток. */
  marks?: string[];
  /** Метка браузера, который последним вошёл этим ключом незнакомым: ключ мог уйти на чужое устройство. Стоит до «это я». */
  strange?: string;
  /** Подписки на уведомления, по одной на браузер. */
  push?: PushSub[];
  cred: Credential;
}

/** Подключено по коду, но дома ещё не сказали «Это я». Во вход и подтверждения не попадает: там смотрят только devices. */
export interface Pending {
  id: string;
  name: string;
  createdAt: number;
  /** SHA-256 значения из cookie: с «Это я» оно становится входом. */
  hash: string;
  mark: string;
  cred: Credential;
}

export interface Session {
  id: string;
  /** SHA-256 значения из cookie: самого значения на диске нет. */
  hash: string;
  /** Устройство, чьим passkey вошли; null — вход паролем с кодом. */
  device: string | null;
  name: string;
  createdAt: number;
  lastAt: number;
  /** Вход паролем, о котором владелец ещё не сказал «это я». */
  fresh?: boolean;
  /** SHA-256 метки браузера этой сессии. Нет — вход открыт до меток или паролем в браузере, где меткой не обзавелись. */
  mark?: string;
  /** Последнее касание или клавиша на этом устройстве: lastAt двигают и фоновые запросы. */
  actAt?: number;
  /** Заперт: вход жив, но ядро отвечает только на отпечаток. */
  locked?: boolean;
}

export interface Password {
  salt: string;
  hash: string;
  /** Секрет одноразовых кодов, base32. */
  totp: string;
  /** Последний принятый интервал: код из него или раньше второй раз не годится. */
  step: number;
  /** SHA-256 неиспользованных кодов с бумаги. */
  codes: string[];
}

export interface RemoteState {
  on: boolean;
  /** Адрес панели в интернете вместе со схемой. */
  origin: string | null;
  /** Сервер, через который до этого компьютера доходит телефон; нет — ещё не назван. */
  link?: Link;
  /** Способ связи; нет — свой сервер. */
  via?: "server" | "funnel";
  /** Случайный id владельца для passkey, base64url. */
  user: string;
  devices: Device[];
  /** Ждут «Это я». Отдельный список: прежнее ядро его не знает и такое устройство не впустит. */
  pending?: Pending[];
  sessions: Session[];
  password: Password | null;
  /** Ключи VAPID: ими ядро подписывается перед службами уведомлений. Нет — уведомления ещё никто не включал. */
  push?: { publicKey: string; privateKey: string };
  /** Ошибки пути «пароль + код»: сколько подряд, до какого времени закрыт, сколько раз закрывался. */
  wall: { fails: number; until: number; rounds: number };
}

const empty = (): RemoteState => ({
  on: false, origin: null, user: randomBytes(16).toString("base64url"), devices: [], sessions: [], password: null, wall: { fails: 0, until: 0, rounds: 0 },
});

const credential = (c: Credential | undefined) => typeof c?.id === "string" && typeof c.publicKey === "string" && Number.isFinite(c.counter);
const subscription = (p: PushSub | undefined) => [p?.mark, p?.endpoint, p?.p256dh, p?.auth].every((x) => typeof x === "string") && Array.isArray(p!.kinds);

/** Файл прочитан, но не тот: хоть одно поле не той формы — вход закрыт целиком. */
function valid(v: unknown): v is RemoteState {
  const s = v as RemoteState | null;
  return !!s && typeof s === "object" && typeof s.on === "boolean" && (s.origin === null || typeof s.origin === "string") && typeof s.user === "string" && (s.link === undefined || typeof s.link?.host === "string") &&
    Array.isArray(s.devices) && s.devices.every((d) => typeof d?.id === "string" && credential(d.cred) && (d.marks === undefined || Array.isArray(d.marks)) && (d.push === undefined || (Array.isArray(d.push) && d.push.every(subscription)))) &&
    (s.push === undefined || (typeof s.push?.publicKey === "string" && typeof s.push.privateKey === "string")) &&
    (s.pending === undefined || (Array.isArray(s.pending) && s.pending.every((p) => typeof p?.id === "string" && typeof p.hash === "string" && typeof p.mark === "string" && Number.isFinite(p.createdAt) && credential(p.cred)))) &&
    Array.isArray(s.sessions) && s.sessions.every((x) => typeof x?.id === "string" && typeof x.hash === "string" && Number.isFinite(x.createdAt) && Number.isFinite(x.lastAt)) &&
    (s.password === null || (typeof s.password?.salt === "string" && typeof s.password.hash === "string" && typeof s.password.totp === "string" && Number.isFinite(s.password.step) && Array.isArray(s.password.codes))) &&
    [s.wall?.fails, s.wall?.until, s.wall?.rounds].every(Number.isFinite);
}

const LOG_MAX = 1024 * 1024;
/** Отказов в журнал за час: чужой перебор не должен вытеснить из него настоящие входы. */
const DENIED_PER_HOUR = 30;

export interface LogLine {
  t: number;
  /** Вошло, отказ или перемена: словами. */
  what: string;
  name?: string;
}

export class RemoteStore {
  /** Почему входом пользоваться нельзя; null — всё в порядке. */
  problem: string | null = null;
  private now: RemoteState;
  private readonly file: string;
  private readonly log: string;
  private readonly changed: () => void;
  private denied = { hour: 0, n: 0 };

  /** changed — состояние стало другим: панели пора перечитать его. */
  constructor(dir: string, changed: () => void = () => undefined) {
    this.changed = changed;
    this.file = path.join(dir, "vault-remote.json");
    this.log = path.join(dir, "log.jsonl");
    this.now = empty();
    try {
      const v = readJson(this.file);
      if (v !== null && !valid(v)) throw new Error(`${path.basename(this.file)} повреждён`);
      if (v) this.now = v;
    } catch (e) {
      this.problem = `Доступ издалека выключен: ${(e as Error).message}. Устройства придётся подключить заново`;
    }
  }

  get state(): Readonly<RemoteState> {
    return this.now;
  }

  /**
   * Изменить и записать без единого ожидания: два запроса разом один код не потратят. Сначала диск, потом память: сбой
   * записи — отказ, и ничего не изменилось. closing — отзыв доступа: в памяти он действует и тогда, когда диск не записался.
   */
  change<T>(act: (s: RemoteState) => T, closing = false): T {
    const next = structuredClone(this.now);
    const out = act(next);
    try {
      if (this.problem && fs.existsSync(this.file)) keepBroken(this.file);
      writeAtomic(this.file, JSON.stringify(next, null, 1));
    } catch (e) {
      if (closing) {
        this.now = next;
        this.changed();
      }
      throw fail(`Доступ издалека не записан на диск (${(e as NodeJS.ErrnoException).code ?? "сбой"})${closing ? ": до перезапуска Jarvis отзыв действует, потом его надо повторить" : ""}`, 500);
    }
    this.problem = null;
    this.now = next;
    this.changed();
    return out;
  }

  /** Строка журнала входов. Сбой записи вход не останавливает. */
  note(what: string, name?: string, denied = false): void {
    if (denied) {
      const hour = Math.floor(Date.now() / 3600e3);
      if (this.denied.hour !== hour) this.denied = { hour, n: 0 };
      if (++this.denied.n > DENIED_PER_HOUR) return;
      if (this.denied.n === DENIED_PER_HOUR) what += " (дальше отказы этого часа не записываю)";
    }
    try {
      fs.mkdirSync(path.dirname(this.log), { recursive: true });
      if ((fs.statSync(this.log, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX) fs.renameSync(this.log, `${this.log}.old`);
      fs.appendFileSync(this.log, `${JSON.stringify({ t: Date.now(), what, ...(name ? { name } : {}) } satisfies LogLine)}\n`);
    } catch (e) {
      console.error("[remote] журнал:", (e as NodeJS.ErrnoException).code ?? "сбой");
    }
  }

  /** Последние строки журнала, новые сверху. */
  recent(n: number): LogLine[] {
    try {
      return fs.readFileSync(this.log, "utf8").trimEnd().split("\n").slice(-n).reverse().flatMap((l) => {
        try {
          return [JSON.parse(l) as LogLine];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }
}
