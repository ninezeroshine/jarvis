// Связь через свой сервер: ssh держит на нём обратный проброс к Caddy на этом компьютере, Caddy — TLS и сертификат. Наружу
// здесь ничего не слушает: Caddy — на 127.0.0.1, сервер видит только шифрованный поток. Сервер готовит server.sh рядом.
// Правила — docs/boundaries/remote.md.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { fail } from "../errors.ts";
import { writeAtomic } from "../files.ts";
import { HOST } from "../paths.ts";
import { caddyExe, caddyVersion } from "./caddy.ts";
import { inner, records, type Records } from "./dns.ts";
import { certSeen, keep, type Kept, type Link, type LinkView, type Seen, type Stage, type Way } from "./link.ts";

export type { Link } from "./link.ts";

export interface TunnelDeps {
  /** Папка remote/ в данных ядра. */
  dir: string;
  caddyPort: number;
  changed: () => void;
  /** Сертификат от своего корня вместо Let's Encrypt: на стенде наружу за ним не ходят. */
  ownCert: boolean;
  /** Подмена программ в проверках: начало командной строки. */
  programs?: { ssh: string[]; caddy: string[] };
  /** Паузы между попытками связи, мс. */
  retry?: readonly number[];
  /** В проверках: часы, частота осмотра, что отдаёт Caddy и что записано у домена. */
  now?: () => number;
  tickMs?: number;
  certSeen?: (name: string, port: number) => Promise<Seen | null>;
  records?: (name: string) => Promise<Records>;
}

/** Записи домена глазами владельца. */
export interface DnsView {
  /** Куда направить имя; null — внешнего адреса сервера Jarvis не знает: в строке связи внутренний или имя. */
  ip: string | null;
  /** Куда имя ведёт: here — на сервер связи, none — записи нет, unknown — проверить не вышло; null — ещё не смотрел. */
  a: "here" | "none" | "elsewhere" | "unknown" | null;
  /** Адрес, на который имя ведёт вместо сервера. */
  now: string | null;
  /** Запись CAA: ok — одна и своя, none — нет, extra — есть чужая. */
  caa: "ok" | "none" | "extra" | "unknown" | null;
}

const RETRY = [1e3, 2e3, 5e3, 10e3, 15e3];
/** Столько продержалась — следующая попытка снова первая. */
const STEADY_MS = 30e3;
const TICK_MS = 5e3;
/** Часы скачнули — компьютер спал: прежняя связь мертва, даже если ssh этого ещё не заметил. */
const SLEPT_MS = 20e3;
const CADDY_AGAIN_MS = 2e3;
const CERT_MS = 3600e3, CERT_SOON = 10 * 24 * 3600e3, CERT_WAIT = 10 * 60e3, LIMIT_WAIT = 2 * 3600e3;
/** Как часто смотреть записи домена: пока их ждут и пока выпускается сертификат. Потом — раз в час. */
const DNS_WAIT_MS = 15e3, DNS_CERT_MS = 60e3;
/** Как часто смотреть, не завела ли Caddy аккаунт: чем раньше она погаснет, тем вернее без лишней попытки выпуска. */
const ACCOUNT_MS = 100;

/** Боевой центр Let's Encrypt и его папка в хранилище Caddy. */
const CA = "https://acme-v02.api.letsencrypt.org/directory", CA_DIR = "acme-v02.api.letsencrypt.org-directory";

const SSH_DIR = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH");

/**
 * «пользователь@сервер[:порт] порт-проброса ssh-ed25519 AAAA…» — одна строка, её печатает server.sh. Разбирается только новая:
 * сохранённая раньше работает как есть.
 */
export function parseLink(raw: unknown): Link {
  const m = typeof raw === "string" ? /^([a-z_][a-z0-9_-]{0,31})@([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?::(\d{1,5}))?\s+(\d{4,5})\s+(ssh-ed25519\s+[A-Za-z0-9+/]{40,200}={0,2})(?:\s.*)?$/i.exec(raw.trim()) : null;
  const port = Number(m?.[3] ?? 22), remotePort = Number(m?.[4]);
  if (!m || port < 1 || port > 65535 || remotePort < 1024 || remotePort > 65535) throw fail("Строка связи не та. Нужна целиком: имя@сервер, порт и ключ сервера");
  if (m[1]!.toLowerCase() === "root") throw fail("Строка связи не та: Jarvis не держит связь от имени root. Отдельного пользователя заводит команда для сервера, она же печатает строку");
  return { user: m[1]!, host: m[2]!.toLowerCase(), port, remotePort, key: m[5]!.replace(/\s+/, " ") };
}

export const sshArgs = (l: Link, key: string, known: string, caddyPort: number): string[] => [
  // Настройки и ключи владельца из ~/.ssh сюда не попадают
  "-F", "none", "-N", "-T", "-v", "-i", key, "-p", String(l.port),
  ...[
    "IdentitiesOnly=yes", "IdentityAgent=none", "BatchMode=yes", "PreferredAuthentications=publickey", "StrictHostKeyChecking=yes", `UserKnownHostsFile="${known}"`, "GlobalKnownHostsFile=none",
    "UpdateHostKeys=no", "ExitOnForwardFailure=yes", "ServerAliveInterval=10", "ServerAliveCountMax=2", "ConnectTimeout=10",
  ].flatMap((o) => ["-o", o]),
  "-R", `127.0.0.1:${l.remotePort}:127.0.0.1:${caddyPort}`, `${l.user}@${l.host}`,
];

/** Настройка Caddy: один адрес, только 127.0.0.1, без HTTP-порта и перенаправлений, без своего управления. */
export function caddyConfig(o: { name: string; port: number; to: number; dir: string; ownCert: boolean }) {
  // test_ca: повтор после неудачи Caddy иначе ведёт через пробный центр, а запись CAA пускает только боевой аккаунт — выпуск застрял бы
  const issuer = o.ownCert
    // Стенд уводит часы ядра вперёд на много часов, а обычный срок такого сертификата — 12
    ? { module: "internal", lifetime: "48h" }
    : { module: "acme", ca: CA, test_ca: CA, challenges: { bind_host: HOST, http: { disabled: true }, "tls-alpn": { alternate_port: o.port } } };
  return {
    admin: { disabled: true, config: { persist: false } },
    logging: { logs: { default: { writer: { output: "stderr" }, level: "WARN" } } },
    storage: { module: "file_system", root: o.dir },
    apps: {
      http: {
        https_port: o.port,
        servers: {
          panel: {
            listen: [`${HOST}:${o.port}`],
            protocols: ["h1", "h2"],
            automatic_https: { disable_redirects: true },
            routes: [
              {
                match: [{ host: [o.name] }],
                terminal: true,
                handle: [
                  // Поток событий не сжимается: он пришёл бы кусками с задержкой
                  { handler: "encode", encodings: { gzip: {}, zstd: {} }, prefer: ["zstd", "gzip"], match: { headers: { "Content-Type": ["text/html*", "text/css*", "text/javascript*", "application/json*", "image/svg+xml*"] } } },
                  // Поток событий Caddy отдаёт без задержки сама. С flush_interval: -1 она не рвала бы запрос к ядру, когда телефон ушёл
                  { handler: "reverse_proxy", upstreams: [{ dial: `${HOST}:${o.to}` }] },
                ],
              },
              { handle: [{ handler: "static_response", abort: true }] },
            ],
          },
        },
      },
      pki: { certificate_authorities: { local: { install_trust: false } } },
      tls: { automation: { policies: [{ subjects: [o.name], issuers: [issuer] }] } },
    },
  };
}

/**
 * Значение записи CAA для этого компьютера: сертификат на имя получит только его аккаунт и только через TLS-ALPN.
 * dir — папка Caddy. null — аккаунта ещё нет: Caddy заводит его при первом выпуске, даже неудачном.
 */
export function caaValue(dir: string): string | null {
  try {
    const { location } = JSON.parse(fs.readFileSync(path.join(dir, "acme", CA_DIR, "users", "default", "default.json"), "utf8")) as { location?: unknown };
    return typeof location === "string" && /^https:\/\/acme-v02\.api\.letsencrypt\.org\/acme\/acct\/\d+$/.test(location) ? `letsencrypt.org;validationmethods=tls-alpn-01;accounturi=${location}` : null;
  } catch {
    return null;
  }
}

/**
 * Подготовка сервера одной вставкой: script — читаемый server.sh с ключом этого компьютера, paste — он же строкой для
 * терминала. В строке одна латиница: кириллицу терминал сервера при вставке может испортить.
 */
export function serverSetup(key: string): { script: string; paste: string } {
  const script = fs.readFileSync(path.join(import.meta.dirname, "server.sh"), "utf8").replace(/\r\n/g, "\n").replace("@KEY@", () => key.split(/\s+/).slice(0, 2).join(" "));
  const packed = gzipSync(script, { level: 9 }).toString("base64").replace(/.{76}(?=.)/g, "$&\n");
  return { script, paste: `base64 -d <<'JARVIS' | gzip -d > jarvis-server.sh && $(test "$(id -u)" = 0 || echo sudo) bash jarvis-server.sh\n${packed}\nJARVIS\n` };
}

/** Что записано у домена против того, что должно быть. ips — адреса сервера связи, mine — своя строка CAA. */
export function dnsView(r: Records, ips: string[], mine: string | null): Pick<DnsView, "a" | "now" | "caa"> {
  const known = ips.filter((ip) => !inner(ip)), plain = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  // Внешний адрес сервера неизвестен — сверить не с чем: есть запись, и ладно
  const a = !r.a ? "unknown" : !r.a.length ? "none" : !known.length || r.a.some((ip) => known.includes(ip)) ? "here" : "elsewhere";
  const caa = !mine ? null : !r.caa ? "unknown" : !r.caa.length ? "none" : r.caa.every((v) => plain(v) === plain(mine)) ? "ok" : "extra";
  return { a, now: a === "elsewhere" ? r.a![0]! : null, caa };
}

export class Tunnel implements Way {
  private readonly d: TunnelDeps;
  private want: { name: string; to: number; link: Link } | null = null;
  private ssh: Kept | null = null;
  private caddy: Kept | null = null;
  private stage: Stage = "off";
  private since = Date.now();
  /** Последняя причина, почему не вышло, словами. */
  private said: string | null = null;
  private tries = 0;
  private upAt = 0;
  private again: NodeJS.Timeout | null = null;
  private caddyAgain: NodeJS.Timeout | null = null;
  private account: NodeJS.Timeout | null = null;
  private tick: NodeJS.Timeout | null = null;
  private lastTick = 0;
  /** until — срок живого сертификата; at — когда смотрели; from — с какого времени его ждём; missed — сколько раз подряд Caddy его не отдал. */
  private cert = { until: null as number | null, at: 0, from: 0, missed: 0 };
  /** Почему центр сертификатов отказал. */
  private trouble: CertTrouble | null = null;
  /** Сертификат отдаётся, но браузер ему не поверит. */
  private wrong: string | null = null;
  private checking = false;
  private dns: DnsView & { at: number } = { ip: null, a: null, now: null, caa: null, at: 0 };
  private looking = false;
  /** О каком состоянии панель уже знает. */
  private told: string;

  constructor(d: TunnelDeps) {
    this.d = d;
    this.told = this.state;
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** Всё, что видит владелец. Проблема появляется и от одного хода времени, поэтому сравнивается целиком. */
  private get state(): string {
    return JSON.stringify([this.view(), this.problem, this.caa, this.domain]);
  }
  private tell(): void {
    const { state } = this;
    if (state === this.told) return;
    this.told = state;
    this.d.changed();
  }

  private get key(): string {
    return path.join(this.d.dir, "tunnel_ed25519");
  }

  private set(stage: Stage, said: string | null): void {
    if (stage !== this.stage) this.since = Date.now();
    this.stage = stage;
    this.said = said;
    this.tell();
  }

  /** Открытый ключ этого компьютера для сервера. Пары нет — создаётся. */
  async publicKey(): Promise<string> {
    if (!fs.existsSync(`${this.key}.pub`)) {
      fs.mkdirSync(this.d.dir, { recursive: true });
      fs.rmSync(this.key, { force: true });
      await promisify(execFile)(path.join(SSH_DIR, "ssh-keygen.exe"), ["-q", "-t", "ed25519", "-N", "", "-C", "jarvis", "-f", this.key], { windowsHide: true, timeout: 20e3 }).catch(() => {
        throw fail("Ключ для сервера не создался: в Windows нет компонента «Клиент OpenSSH»", 500);
      });
    }
    return fs.readFileSync(`${this.key}.pub`, "utf8").trim();
  }

  /** Программа связи стоит, и это та самая сборка: чужую ядро не запускает. */
  private get program(): boolean {
    return !!this.d.programs || caddyVersion(this.d.dir) !== null;
  }

  start(name: string, to: number, link: Link | null): void {
    this.stop();
    if (!link) return this.set("server", null);
    if (!this.program) {
      // Поставят — связь поднимется сама
      this.tick = setInterval(() => this.program && this.start(name, to, link), TICK_MS).unref();
      return this.set("caddy", fs.existsSync(caddyExe(this.d.dir)) ? "Программа связи на диске не та, что ставил Jarvis, и он её не запускает: поставь её заново" : null);
    }
    this.want = { name, to, link };
    writeAtomic(path.join(this.d.dir, "known_hosts"), `${link.port === 22 ? link.host : `[${link.host}]:${link.port}`} ${link.key}\n`);
    this.set("connecting", null);
    this.lastTick = Date.now();
    this.tick = setInterval(() => this.beat(), this.d.tickMs ?? TICK_MS).unref();
    this.connect();
  }

  stop(): void {
    this.want = null;
    for (const t of [this.again, this.caddyAgain, this.account, this.tick]) if (t) clearTimeout(t);
    this.again = this.caddyAgain = this.account = this.tick = null;
    const { ssh, caddy } = this;
    this.ssh = this.caddy = null;
    ssh?.stop();
    caddy?.stop();
    this.tries = this.upAt = 0;
    this.cert = { until: null, at: 0, from: 0, missed: 0 };
    this.dns = { ip: null, a: null, now: null, caa: null, at: 0 };
    this.trouble = this.wrong = null;
    this.set("off", null);
  }

  private connect(): void {
    this.again = null;
    const w = this.want;
    if (!w) return;
    // Без ключа сервер отказал бы, а чужой счёт неудачных входов рос бы. Ключ покажут — связь поднимется сама
    if (!fs.existsSync(this.key)) {
      this.again = setTimeout(() => this.connect(), this.d.tickMs ?? TICK_MS);
      return this.set("key", null);
    }
    let why = "";
    const mine: Kept = keep(
      [...(this.d.programs?.ssh ?? [path.join(SSH_DIR, "ssh.exe")]), ...sshArgs(w.link, this.key, path.join(this.d.dir, "known_hosts"), this.d.caddyPort)],
      "",
      (s) => {
        if (this.ssh !== mine) return;
        if (/remote forward success/i.test(s)) this.joined();
        // Первая причина и есть настоящая: «сервер не принял ключ» ssh пишет и тогда, когда сам не взял файл ключа
        else why ||= sshTrouble(s) ?? "";
      },
      () => {
        if (this.ssh !== mine) return;
        this.ssh = null;
        this.lost(why || (this.upAt ? "Связь с сервером оборвалась" : "Сервер не отвечает"));
      },
    );
    this.ssh = mine;
  }

  private joined(): void {
    this.upAt = Date.now();
    this.open();
    this.show();
    void this.checkCert();
    void this.look();
  }

  /**
   * Пора ли просить сертификат. Центр проверяет имя через этот же сервер и пускает около пяти неудач в час: пока имя ведёт не
   * сюда, просить нечего. Выпущенный раньше отдаётся сразу, и записи домена для него не спрашиваются.
   */
  private get may(): boolean {
    const w = this.want;
    return !!w && (this.d.ownCert || this.dns.a === "here" || this.dns.a === "unknown" || fs.existsSync(path.join(this.d.dir, "caddy", "certificates", CA_DIR, w.name, `${w.name}.crt`)));
  }

  /** Поднять Caddy, если пора. До связи с сервером она только зря тратила бы попытки: сертификат выпускают через тот же проброс. */
  private open(): void {
    if (this.caddy || this.caddyAgain || (!this.may && this.caa)) return;
    this.serve();
    if (this.may || !this.caddy) return;
    // Строке CAA нужен номер аккаунта, а заводит его только сама Caddy: запущена ради него и гаснет, как только он есть
    this.account ??= setInterval(() => {
      if (!this.may && !this.caa) return;
      clearInterval(this.account!);
      this.account = null;
      if (this.may) return;
      const { caddy } = this;
      this.caddy = null;
      caddy?.stop();
      if (this.caddyAgain) clearTimeout(this.caddyAgain);
      this.caddyAgain = null;
      this.show();
    }, ACCOUNT_MS).unref();
  }

  /** Сервер на связи: есть сертификат — телефон дойдёт, нет — почему. */
  private show(): void {
    if (!this.upAt) return;
    if (this.cert.until) this.set("up", null);
    else if (this.may) this.set("cert", this.wrong ?? this.trouble?.said ?? null);
    else this.set("dns", this.dns.now ? `Имя пока ведёт не на сервер связи, а на ${this.dns.now}` : null);
  }

  private lost(why: string): void {
    if (this.upAt && Date.now() - this.upAt >= STEADY_MS) this.tries = 0;
    this.upAt = 0;
    const waits = this.d.retry ?? RETRY;
    this.again = setTimeout(() => this.connect(), waits[Math.min(this.tries++, waits.length - 1)]);
    this.set("connecting", why);
  }

  private serve(): void {
    this.caddyAgain = null;
    const w = this.want;
    if (!w) return;
    // Подменили посреди работы: дальше — как без программы
    if (!this.program) return this.start(w.name, w.to, w.link);
    const conf = caddyConfig({ name: w.name, port: this.d.caddyPort, to: w.to, dir: path.join(this.d.dir, "caddy"), ownCert: this.d.ownCert });
    const mine: Kept = keep(
      [...(this.d.programs?.caddy ?? [caddyExe(this.d.dir)]), "run", "--config", "-"],
      JSON.stringify(conf),
      (s) => {
        console.error("[caddy]", s.slice(0, 400));
        const t = certTrouble(s);
        // Имени ещё нет, а попытки кончились: владельцу по-прежнему нужна запись в DNS
        if (this.caddy !== mine || !t || (t.kind === "limit" && this.trouble?.kind === "dns")) return;
        this.trouble = t;
        this.show();
      },
      () => {
        if (this.caddy !== mine) return;
        this.caddy = null;
        this.cert = { until: null, at: 0, from: this.cert.from, missed: 0 };
        this.caddyAgain = setTimeout(() => this.serve(), CADDY_AGAIN_MS);
        if (this.upAt) this.set(this.may ? "cert" : "dns", "Caddy остановился, запускаю снова");
      },
    );
    this.caddy = mine;
    if (this.may) this.cert.from ||= this.now();
  }

  /** Раз в пять секунд: не спал ли компьютер, что с записями домена, выпущен ли сертификат и не кончается ли он. */
  private beat(): void {
    const now = Date.now(), slept = now - this.lastTick > SLEPT_MS;
    this.lastTick = now;
    if (!slept) {
      void this.look();
      return void this.checkCert();
    }
    const old = this.ssh;
    this.ssh = null;
    old?.stop();
    if (this.again) clearTimeout(this.again);
    this.tries = this.upAt = 0;
    this.set("connecting", "Компьютер спал, соединяюсь заново");
    this.connect();
  }

  /** Записи домена: дождаться, когда имя поведёт на сервер, а дальше следить за CAA. */
  private async look(): Promise<void> {
    const { want } = this;
    const pause = this.cert.until ? CERT_MS : this.may ? DNS_CERT_MS : DNS_WAIT_MS;
    if (!want || !this.upAt || this.d.ownCert || this.looking || this.now() - this.dns.at < pause) return;
    this.looking = true;
    const ask = this.d.records ?? records, { host } = want.link, number = /^[\d.]+$/.test(host);
    const [r, at] = await Promise.all([ask(want.name), number ? null : ask(host)]).finally(() => (this.looking = false));
    if (this.want !== want) return;
    const ips = number ? [host] : (at?.a ?? []), was = this.dns, seen = dnsView(r, ips, this.caa);
    this.dns = { ...seen, ip: ips.find((ip) => !inner(ip)) ?? null, at: this.now() };
    const { trouble } = this;
    // Записи поправили после отказа: Caddy сама повторила бы через минуты, а то и часы
    if (this.caddy && !this.cert.until && trouble && ((was.a !== "here" && seen.a === "here") || (was.caa !== "ok" && seen.caa === "ok"))) {
      this.trouble = null;
      this.caddy.stop();
      this.caddy = null;
      this.caddyAgain = setTimeout(() => this.serve(), CADDY_AGAIN_MS);
    } else if (this.upAt) this.open();
    if (this.may && this.caddy) this.cert.from ||= this.now();
    this.show();
    this.tell();
  }

  private seen(name: string): Promise<Seen | null> {
    if (this.d.certSeen) return this.d.certSeen(name, this.d.caddyPort);
    let ca: string | undefined;
    if (this.d.ownCert)
      try {
        ca = fs.readFileSync(path.join(this.d.dir, "caddy", "pki", "authorities", "local", "root.crt"), "utf8");
      } catch {
        return Promise.resolve(null); // Caddy ещё не завела свой корень
      }
    return certSeen(name, { host: HOST, port: this.d.caddyPort, ca });
  }

  private async checkCert(): Promise<void> {
    const { caddy, want, cert: was } = this;
    const live = was.until !== null && was.until > this.now();
    if (!want || !caddy || this.checking || (live && this.now() - was.at < CERT_MS)) return this.tell();
    this.checking = true;
    const got = await this.seen(want.name).finally(() => (this.checking = false));
    if (this.caddy !== caddy || this.want !== want) return;
    const at = this.now(), good = got !== null && !got.wrong && got.until > at, missed = good ? 0 : was.missed + 1;
    this.wrong = got?.wrong ? `Сертификат адреса есть, но браузер ему не поверит (${got.wrong}). Jarvis ждёт верный` : null;
    // Не ответил один раз — спросить ещё, а прежний срок пока в силе. Дважды или срок вышел — телефон до панели не дойдёт
    if (!good && live && got === null && missed < 2) this.cert = { ...was, at: 0, missed };
    // Прежний кончился — ждали нового давно: говорить об этом сразу, а не через десять минут
    else this.cert = { until: good ? got.until : null, at, from: good ? 0 : was.from || (was.until !== null && !live ? 1 : this.may ? at : 0), missed };
    if (good) this.trouble = null;
    if (good !== live || !this.cert.until) this.show();
    this.tell();
  }

  get problem(): string | null {
    if (this.stage === "caddy") return this.said ?? "Доступ издалека включён, но программы связи нет: установи её кнопкой в настройках, «Доступ издалека»";
    const { until, from } = this.cert, { trouble } = this;
    if (!this.d.ownCert && until && until - this.now() < CERT_SOON) return `Сертификат адреса панели кончается ${new Date(until).toLocaleDateString("ru-RU")}, а новый не выпустился: издалека панель перестанет открываться`;
    // Имени ещё нет в DNS — так и задумано: записи владелец вносит уже после включения
    if (this.stage === "cert" && from && trouble?.kind !== "dns" && this.now() - from > (trouble?.kind === "limit" ? LIMIT_WAIT : CERT_WAIT))
      return `Сертификат адреса панели не выпускается: издалека она не откроется. ${this.wrong ?? trouble?.said ?? "Подробности — в логе ядра"}`;
    return null;
  }

  /** Готовое значение записи CAA; null — аккаунта ещё нет или сертификат свой. */
  get caa(): string | null {
    return this.d.ownCert ? null : caaValue(path.join(this.d.dir, "caddy"));
  }

  /** Записи домена; null — связи с сервером нет, или сертификат свой. */
  get domain(): DnsView | null {
    if (!this.want || this.d.ownCert) return null;
    const { ip, a, now, caa } = this.dns;
    return { ip, a, now, caa };
  }

  view(): LinkView {
    return { stage: this.stage, since: this.since, said: this.said, certUntil: this.cert.until, url: null };
  }
}

/** Причина словами из строки ssh -v; прочие строки — null. */
export function sshTrouble(s: string): string | null {
  if (/^debug|^Authenticated|^OpenSSH/i.test(s)) return null;
  if (/REMOTE HOST IDENTIFICATION|Host key verification failed|host key is known/i.test(s)) return "Ключ сервера не тот, что в строке связи: соединение не открыто";
  if (/Permission denied/i.test(s)) return "Сервер не принял ключ этого компьютера";
  if (/remote port forwarding failed/i.test(s)) return "Порт на сервере ещё занят прежней связью";
  if (/Could not resolve hostname/i.test(s)) return "Нет интернета, или имя сервера не находится";
  if (/timed? ?out|refused|unreachable|reset|not responding|closed by/i.test(s)) return "Сервер не отвечает";
  if (/UNPROTECTED PRIVATE KEY|bad permissions/i.test(s)) return "Файл ключа открыт другим пользователям Windows, и ssh его не берёт";
  return null;
}

export interface CertTrouble {
  /** dns — имени ещё нет в DNS; caa — запись CAA не пускает; limit — центр просит подождать. */
  kind: "dns" | "caa" | "limit";
  said: string;
}
/** Отказ центра сертификатов из строки лога Caddy; прочие строки — null. */
export function certTrouble(s: string): CertTrouble | null {
  const kind = /urn:ietf:params:acme:error:(dns|caa|rateLimited)\b/.exec(s)?.[1];
  if (kind === "dns" && !/CAA/.test(s)) return { kind, said: "Центр сертификатов ещё не видит запись домена: обычно это проходит за несколько минут, Jarvis повторит сам" };
  if (kind === "caa") return { kind, said: "Запись CAA домена не пускает этот компьютер: сверь её со строкой в настройках, «Доступ издалека»" };
  if (kind === "rateLimited") return { kind: "limit", said: "Центр сертификатов просит подождать: попыток было слишком много. Обычно это проходит за час, Jarvis повторит сам" };
  return null;
}
