// Доступ к панели издалека: второй слушатель на 127.0.0.1, его адрес и выключатель. По умолчанию выключен, и тогда слушателя
// нет вовсе. Домашний порт от этого модуля не зависит. Что можно издалека — docs/boundaries/remote.md.
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fail } from "../errors.ts";
import type { Route } from "../http.ts";
import { HOST, OWN_PORT, PORT } from "../paths.ts";
import { CaddyInstall, type Source } from "./caddy.ts";
import { Funnel, type FunnelDeps } from "./funnel.ts";
import { gate, type Gate } from "./gate.ts";
import type { Via, Way } from "./link.ts";
import { Login, webauthn } from "./login.ts";
import { CADDY_PORT, GATE_PORT, setOutside } from "./outside.ts";
import { RemoteStore, type PushSub } from "./store.ts";
import { parseLink, serverSetup, Tunnel, type TunnelDeps } from "./tunnel.ts";

export interface RemoteDeps {
  /** Папка данных ядра: своё лежит в remote/ внутри неё. */
  data: string;
  webDist: string;
  /** Чья страница в рамке просмотра (Viewer.awayHolder). */
  holder: (ticket: string) => string | null;
  /** Эти сессии входа кончились или заперлись: выданное им помимо cookie больше не годится (Viewer.endSessions). */
  ended?: (ids: string[]) => void;
  /** Вход этих браузеров вышел по сроку, а с ним и уведомления (Push.bye). */
  lapsed?: (subs: PushSub[]) => void;
  /** Состояние стало другим: устройство, вход, связь. Панели пора перечитать его. */
  changed: () => void;
  now?: () => number;
  /** Счётчик времени, который не сбивает перевод часов. */
  tick?: () => number;
  /** Можно ли адрес http://localhost:порт; не названо — на любом ядре не на своём порту. */
  stand?: boolean;
  /** Порты слушателя и Caddy и программы связи — в проверках свои. */
  gatePort?: number;
  tunnel?: Partial<TunnelDeps>;
  funnel?: Partial<FunnelDeps>;
  /** Откуда качать программу связи: в проверках — свой сервер и своя сумма. */
  caddy?: Source;
  /** Сколько ждать тело запроса входа, мс: в проверках меньше. */
  authMs?: number;
}

/** Ответ на само выключение ещё уходит через ту же связь: столько живут начатые ответы и туннель. */
const LAST_MS = 1000;

/**
 * Адрес панели в интернете: https и имя, без порта и пути — к имени привязаны passkey. На стенде (ядро не на своём порту)
 * годится и http://localhost:порт: браузер считает его защищённым.
 */
export function remoteOrigin(raw: unknown, stand = PORT !== OWN_PORT): string {
  const s = typeof raw === "string" ? raw.trim().replace(/\/$/, "").toLowerCase() : "";
  const local = /^http:\/\/localhost:(\d{4,5})$/.exec(s);
  if (stand && local && Number(local[1]) <= 65535 && ![PORT, OWN_PORT, 4781].includes(Number(local[1]))) return s;
  const name = s.replace(/^https:\/\//, "");
  if (name.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(name))
    throw fail("Нужен адрес вида https://имя.домен, без порта и пути");
  return `https://${name}`;
}

export class Remote {
  private readonly d: RemoteDeps;
  private readonly store: RemoteStore;
  readonly login: Login;
  private readonly tunnel: Tunnel;
  private readonly funnel: Funnel;
  private readonly caddy: CaddyInstall;
  private routes: readonly Route[] = [];
  private listener: { origin: string; http: http.Server; gate: Gate } | null = null;
  /** Перемены слушателя идут по одной: новый занимает порт, когда прежний его отдал. */
  private turn: Promise<void> = Promise.resolve();
  /** Почему это ядро доступом не управляет: папку данных держит другое ядро или старт ещё не кончился. */
  private closed: string | null = "Ядро ещё запускается: повтори через несколько секунд";
  private broken: string | null = null;
  private sweeping: NodeJS.Timeout | undefined;

  constructor(d: RemoteDeps) {
    this.d = d;
    const dir = path.join(d.data, "remote");
    this.store = new RemoteStore(dir, d.changed);
    const ended = (ids: string[]) => {
      this.listener?.gate.cut(ids);
      d.ended?.(ids);
    };
    this.login = new Login({ store: this.store, ended, lapsed: d.lapsed, now: d.now, tick: d.tick });
    // Настоящий сертификат просит только ядро на своём порту: стенд к Let's Encrypt не ходит
    this.tunnel = new Tunnel({ dir, caddyPort: CADDY_PORT, changed: d.changed, ownCert: PORT !== OWN_PORT, ...d.tunnel });
    this.funnel = new Funnel({ changed: d.changed, ...d.funnel });
    const done = () => {
      this.store.note("программа связи установлена");
      // Прежняя ещё работает под старым именем файла: связь поднимается заново уже на новой
      if (this.way === this.tunnel) this.raise();
    };
    this.caddy = new CaddyInstall({ dir, changed: d.changed, done, source: d.caddy });
    setOutside(this.store.state.origin);
  }

  /** Чем телефон доходит до этого компьютера: одно из двух. Не названо — свой сервер: другого раньше не было. */
  private get way(): Way {
    return this.store.state.via === "funnel" ? this.funnel : this.tunnel;
  }

  /** Поднять связь к слушателю. Адрес http://localhost стенда открывают прямо на нём: ни сервер, ни сертификат ему не нужны. */
  private raise(): void {
    const s = this.listener;
    if (s?.origin.startsWith("https:")) this.way.start(new URL(s.origin).hostname, (s.http.address() as AddressInfo).port, this.store.state.link ?? null);
  }

  private lower(): void {
    this.tunnel.stop();
    this.funnel.stop();
  }

  /** Старт ядра: слушатель поднимается, только если владелец его включил. blocked — хранилище держит другое ядро. */
  async open(routes: readonly Route[], blocked: string | null = null): Promise<void> {
    this.routes = routes;
    this.closed = blocked;
    if (blocked) return;
    this.login.watch();
    this.sweeping = setInterval(() => {
      try {
        this.login.sweep();
      } catch (e) {
        console.error("[remote]", (e as Error).message);
      }
      // Включён, а слушатель не поднялся (порт был занят): владелец может быть далеко, поэтому ядро пробует само
      if (this.store.state.on && !this.listener) void this.settle().catch(() => undefined);
    }, 60e3).unref();
    if (this.store.state.on) await this.settle().catch((e: Error) => console.error("[remote]", e.message));
  }

  /** Что владельцу надо знать; null — всё в порядке. */
  get problem(): string | null {
    return this.store.problem ?? (this.broken && `${this.broken}${this.store.state.on ? ". Jarvis пробует снова каждую минуту" : ""}`) ?? this.way.problem;
  }

  private mine(): void {
    if (this.closed) throw fail(this.closed, 409);
  }

  /** Привести слушатель и связь к записанному: включён ли доступ и на каком адресе. Исключение — слушатель не поднялся. */
  private settle(): Promise<void> {
    const mine = this.turn.then(async () => {
      const { on, origin } = this.store.state;
      const want = on && !this.closed ? origin : null;
      if (this.listener && this.listener.origin !== want) await this.release(want ? 0 : LAST_MS);
      if (want && !this.listener) await this.listen(want);
      if (want) return;
      this.lower();
      this.say(null);
    });
    this.turn = mine.catch(() => undefined);
    return mine;
  }

  /** Почему слушателя нет. Панель узнаёт и о поломке, и о том, что она прошла. */
  private say(broken: string | null): void {
    if (broken === this.broken) return;
    this.broken = broken;
    this.d.changed();
  }

  /** Закрыть слушатель и дождаться, когда порт свободен. Новых соединений нет сразу, начатые ответы живут ещё grace мс. */
  private async release(grace: number): Promise<void> {
    const s = this.listener!.http;
    this.listener = null;
    const free = new Promise<void>((r) => s.close(() => r()));
    s.closeIdleConnections();
    if (grace) await new Promise((r) => setTimeout(r, grace));
    s.closeAllConnections();
    await free;
  }

  private async listen(origin: string): Promise<void> {
    try {
      await webauthn();
      const g = gate({ origin, login: this.login, routes: this.routes, webDist: this.d.webDist, holder: this.d.holder, authMs: this.d.authMs });
      // Медленные и брошенные соединения не держатся: заголовки — 15 секунд, запрос целиком — 15 минут (вложение с телефона)
      const s = http.createServer({ headersTimeout: 15e3, requestTimeout: 15 * 60e3, connectionsCheckingInterval: 5e3 }, async (req, res) => {
        try {
          await g.answer(req, res);
        } catch (e) {
          console.error("[remote]", (e as Error)?.message ?? e);
          res.destroy();
        }
      });
      s.maxConnections = 256;
      const local = /^http:\/\/localhost:(\d+)$/.exec(origin)?.[1];
      await new Promise<void>((done, no) => s.once("error", no).listen(Number(local ?? this.d.gatePort ?? GATE_PORT), HOST, done));
      this.listener = { origin, http: s, gate: g };
      this.say(null);
      this.lower();
      this.raise();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (this.listener) await this.release(0);
      this.lower();
      this.say(`Доступ издалека не поднялся: ${code === "ERR_MODULE_NOT_FOUND" ? "не установлен пакет входа, выполни npm run deps:next и перезапусти Jarvis" : code === "EADDRINUSE" ? "порт занят" : (e as Error).message}`);
      throw fail(this.broken!, 500);
    }
  }

  // ---------- Кнопки владельца ----------

  /**
   * Дома: чем телефон доходит до этого компьютера. Имя у каждого способа своё, а устройства привязаны к имени: смена способа и
   * новое имя того же (again) начинают подключение заново, и подключённые устройства уходят только с согласия владельца.
   */
  async choose(raw: unknown, again: boolean, forget: boolean): Promise<void> {
    this.mine();
    if (raw !== "server" && raw !== "funnel") throw fail("Неизвестный способ связи");
    const was = this.store.state;
    if (raw !== this.via || again) {
      if (was.devices.length && !forget) throw fail(`Устройства привязаны к прежнему адресу: их ${was.devices.length}, и после смены их придётся подключить заново`, 409);
      this.login.shut((s) => {
        s.via = raw;
        s.on = false;
        s.origin = null;
        s.devices = [];
      }, false);
      setOutside(null);
      this.store.note(`способ связи: ${raw === "funnel" ? "Tailscale" : "свой сервер"}`);
      await this.settle();
    }
    // Программа качается, пока владелец настраивает сервер. Tailscale она не нужна: начатое скачивание останавливается
    if (raw === "server") return this.caddy.start();
    this.caddy.stop();
    if (!this.store.state.origin) this.funnel.seek((name) => void this.found(name));
  }

  /** Выбранный способ; null — ещё не выбран. У настроек, сделанных до появления выбора, это свой сервер. */
  private get via(): Via | null {
    const { via, origin, link } = this.store.state;
    return via ?? (origin || link ? "server" : null);
  }

  /** Tailscale назвал имя компьютера: адрес известен, и включать доступ владелец уже решил, когда выбрал этот способ. */
  private async found(name: string): Promise<void> {
    try {
      await this.name(name, false);
      await this.on();
    } catch (e) {
      console.error("[remote]", (e as Error).message);
      this.say((e as Error).message);
    }
  }

  /** Дома: адрес. Устройства привязаны к имени: другое имя их обнуляет, и только с согласия владельца. */
  async name(raw: unknown, forget: boolean): Promise<void> {
    this.mine();
    const origin = remoteOrigin(raw, this.d.stand), was = this.store.state;
    if (origin === was.origin) return;
    if (was.devices.length && !forget) throw fail(`Устройства привязаны к прежнему адресу: их ${was.devices.length}, и на новом их придётся подключить заново`, 409);
    // Не записалось на диск — не изменилось ничего: прежний адрес работает, устройства целы
    this.login.shut((s) => {
      s.origin = origin;
      s.devices = [];
    }, false);
    setOutside(origin);
    this.store.note(`адрес: ${origin}`);
    await this.settle();
  }

  /** Дома: включить. Слушатель не поднялся — доступ остаётся выключенным. */
  async on(): Promise<void> {
    this.mine();
    const { on, origin } = this.store.state;
    if (!origin) throw fail("Сначала укажи адрес панели в интернете", 409);
    if (on && this.listener) return;
    // Адресу http://localhost стенда и Tailscale она не нужна
    if (origin.startsWith("https:") && this.way === this.tunnel && !this.caddy.ready) throw fail("Сначала установи программу связи: кнопка в настройках, «Доступ издалека»", 409);
    if (!on) this.store.change((s) => void (s.on = true));
    try {
      await this.settle();
    } catch (e) {
      if (!on) this.undo();
      throw e;
    }
    if (this.store.state.on) this.store.note("доступ включён");
  }

  /** Включить не вышло: снова выключен — и в памяти, даже если диск не записался. */
  private undo(): void {
    try {
      this.store.change((s) => void (s.on = false), true);
    } catch (e) {
      console.error("[remote]", (e as Error).message);
    }
    this.say(null);
  }

  /** Откуда угодно: сессии кончились, слушателя нет. Устройства остаются до следующего включения. */
  off(): void {
    this.mine();
    try {
      this.login.shut((s) => void (s.on = false));
    } finally {
      // Не ждём: ответ на выключение уходит через этот же слушатель
      void this.settle().catch((e: Error) => console.error("[remote]", e.message));
    }
    this.store.note("доступ выключен");
  }

  /** Дома: сервер, через который приходит телефон. */
  link(raw: unknown): void {
    this.mine();
    const link = parseLink(raw);
    this.store.change((s) => void (s.link = link));
    this.store.note(`сервер: ${link.host}`);
    if (this.way === this.tunnel) this.raise();
  }

  /** Дома: скачать и поставить программу связи. Ход — в состоянии. */
  install(): void {
    this.mine();
    this.caddy.start();
  }

  /** Дома: команда, которая готовит сервер. Внутри — открытый ключ этого компьютера. */
  async server(): Promise<{ script: string; paste: string }> {
    this.mine();
    return serverSetup(await this.tunnel.publicKey());
  }

  known(id: string): void {
    this.mine();
    this.login.known(id);
  }

  pair() {
    this.mine();
    return this.login.pair();
  }
  async password(raw: unknown) {
    this.mine();
    return this.login.newPassword(raw);
  }
  acceptPassword(code: unknown) {
    this.mine();
    return this.login.acceptPassword(code);
  }
  codes() {
    this.mine();
    return this.login.newCodes();
  }
  drop(id: string) {
    this.mine();
    this.login.drop(id);
  }
  exitAll() {
    this.mine();
    this.login.exitAll();
  }

  /** Состояние для панели. here у строки — это устройство, с которого смотрят. Сервер и записи домена видно только дома. */
  view(session: string | null) {
    const { on, origin, link } = this.store.state, home = session === null, own = home && this.way === this.tunnel;
    return {
      on, origin, port: on ? ((this.listener?.http.address() as AddressInfo | null)?.port ?? null) : null, problem: this.closed ?? this.problem,
      via: this.via, program: this.caddy.view(), tunnel: this.way.view(), server: link && own ? `${link.user}@${link.host}:${link.port} ${link.remotePort}` : null,
      caa: own ? this.tunnel.caa : null, dns: own ? this.tunnel.domain : null,
      ...this.login.view(session),
    };
  }

  /** Конец ядра или проверки. */
  close(): void {
    this.closed = "Ядро останавливается";
    clearInterval(this.sweeping);
    this.login.close();
    this.caddy.stop();
    const s = this.listener?.http;
    this.listener = null;
    this.lower();
    if (!s) return;
    s.close();
    s.closeIdleConnections();
    setTimeout(() => s.closeAllConnections(), LAST_MS).unref();
  }
}
