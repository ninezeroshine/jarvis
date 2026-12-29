// Связь через Tailscale Funnel: без своего сервера и домена. Программу Tailscale ставит и открывает сам человек, ядро зовёт
// только её команду. TLS кончается на этом компьютере, узлы Tailscale видят шифрованный поток. Команда funnel идёт на переднем
// плане, без --bg: её настройка живёт, пока жива команда, и чужую настройку Serve не трогает. Правила — docs/boundaries/remote.md.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOST, OWN_PORT, PORT } from "../paths.ts";
import { records } from "./dns.ts";
import { certSeen, ENV, keep, type Kept, type LinkView, type Seen, type Stage, type Way } from "./link.ts";

/** Адрес, открытый через интернет: null — не открылся, unknown — проверить отсюда не вышло. */
export type Outside = Seen | null | "unknown";

export interface FunnelDeps {
  changed: () => void;
  /** В проверках: программа вместо Tailscale (null — её нет), частота осмотра, часы и проверка адреса из интернета. */
  program?: () => string[] | null;
  tickMs?: number;
  now?: () => number;
  outside?: (name: string) => Promise<Outside>;
}

/** Что говорит `tailscale status --json`. ready — в сети, name — имя этого компьютера. */
export type Tail = { ready: true; name: string } | { ready: false; stage: "login" | "connecting"; said: string; url: string | null };

/** Что значит строка вывода команды funnel. */
export type Said = { kind: "open" } | { kind: "busy" } | { kind: "consent"; url: string } | { kind: "why"; said: string };

const TICK_MS = 3e3;
/** Пока всё идёт, Tailscale спрашивают реже: не выключили ли его и не сменилось ли имя компьютера. */
const WATCH_MS = 60e3;
/** Команда кончилась, не открыв адрес: столько до следующей попытки. */
const AGAIN_MS = 10e3;
/** Новый адрес Tailscale появляется в интернете за время до десяти минут. */
const APPEAR_MS = 15 * 60e3, OUTSIDE_MS = 20e3, SEEN_MS = 3600e3;
/** Столько ждать, пока человек поставит Tailscale и войдёт: забытая попытка не должна открыть адрес через неделю. */
const SEEK_MS = 30 * 60e3;

const web = (v: unknown): string | null => (typeof v === "string" && /^https:\/\/[^\s"'<>]+$/.test(v) ? v : null);

const parsed = (text: string) => {
  try {
    return JSON.parse(text) as { BackendState?: unknown; AuthURL?: unknown; Self?: { DNSName?: unknown } | null } | null;
  } catch {
    return null;
  }
};
/** Разобрать ответ `tailscale status --json`. Формат обещан не навсегда, поэтому незнакомое — «непонятно», а не падение. */
export function tailState(text: string): Tail {
  const no = (said: string, stage: "login" | "connecting" = "connecting", url: string | null = null): Tail => ({ ready: false, stage, said, url });
  const s = parsed(text);
  switch (s?.BackendState) {
    case "Running": {
      const name = String(s.Self?.DNSName ?? "").replace(/\.$/, "").toLowerCase();
      return /^(?:[a-z0-9-]+\.)+ts\.net$/.test(name) ? { ready: true, name } : no("Tailscale не дал этому компьютеру имени: включи MagicDNS в его настройках, раздел DNS", "connecting", "https://login.tailscale.com/admin/dns");
    }
    case "NeedsLogin":
    case "NoState":
      return no("Войди в Tailscale на этом компьютере", "login", web(s.AuthURL));
    case "NeedsMachineAuth":
      return no("Tailscale ждёт, когда этот компьютер одобрит владелец сети", "login", "https://login.tailscale.com/admin/machines");
    case "Stopped":
      return no("Tailscale выключен: включи его значком возле часов");
    case "Starting":
      return no("Tailscale соединяется");
    default:
      return no("Tailscale ответил непонятно: обнови его");
  }
}

/** Разобрать строку вывода команды funnel; null — ничего важного. */
export function funnelSays(s: string): Said | null {
  if (/^Available on the internet:/.test(s)) return { kind: "open" };
  // Порт держит настройка самого человека или его команда в другом окне: чужое не трогаем
  if (/already exists for port|already serving/i.test(s)) return { kind: "busy" };
  // Нет MagicDNS, HTTPS или права на Funnel: ссылка при отказе ведёт на страницу, где это включают
  const url = web(/https:\/\/(?:[\w-]+\.)*tailscale\.com\/[^\s"'<>]*/.exec(s)?.[0]?.replace(/[.,;]+$/, ""));
  if (url) return { kind: "consent", url };
  return /^error:|not available|denied|failed/i.test(s) ? { kind: "why", said: s.replace(/^error:\s*/i, "").slice(0, 200) } : null;
}

/** Программа Tailscale: обычное место установки, потом PATH. */
function installed(): string[] | null {
  const dirs = [process.env.ProgramW6432, process.env.ProgramFiles].flatMap((d) => (d ? [path.join(d, "Tailscale")] : []));
  const exe = [...dirs, ...(process.env.PATH ?? "").split(path.delimiter)].filter((d) => path.isAbsolute(d)).map((d) => path.join(d, "tailscale.exe")).find((f) => fs.existsSync(f));
  return exe ? [exe] : null;
}

/** Открыть адрес так, как его откроет телефон: через общий DNS и узел Tailscale, а не напрямую из своей сети. */
async function outside(name: string): Promise<Outside> {
  // Серверы домена названы сразу: вопрос о ещё пустом имени осел бы в общем DNS, и телефон его не нашёл бы
  const { a } = await records(name, "ts.net");
  if (!a) return "unknown";
  return a.length ? certSeen(name, { host: a[0]!, port: 443 }) : null;
}

export class Funnel implements Way {
  private readonly d: FunnelDeps;
  /** name null — адреса ещё нет: ищем имя, found получит его один раз. */
  private want: { name: string | null; to: number; found?: (name: string) => void; until: number } | null = null;
  private run: Kept | null = null;
  private stage: Stage = "off";
  private since = Date.now();
  private said: string | null = null;
  private url: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Когда команда сказала, что адрес открыт; 0 — ещё нет. */
  private openAt = 0;
  private nextRun = 0;
  /** Адрес из интернета: until — срок сертификата (Infinity — проверить нечем), missed — сколько раз подряд он не открылся. */
  private seen = { until: null as number | null, at: 0, missed: 0 };
  /** О каком состоянии панель уже знает. Проблема появляется и от одного хода времени. */
  private told = "";

  constructor(d: FunnelDeps) {
    this.d = d;
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private set(stage: Stage, said: string | null = null, url: string | null = null): void {
    if (stage !== this.stage) this.since = Date.now();
    this.stage = stage;
    this.said = said;
    this.url = url;
    const state = JSON.stringify([this.view(), this.problem]);
    if (state === this.told) return;
    this.told = state;
    this.d.changed();
  }

  start(name: string, to: number): void {
    // Наружу — только слушатель входа: домашний порт входа не спрашивает
    if (to === PORT || to === OWN_PORT) throw new Error("домашний порт наружу не выходит");
    this.begin({ name, to, until: Infinity });
  }

  /** Ждать, пока Tailscale поставят и войдут в него, и назвать имя компьютера. Адрес при этом не открывается. */
  seek(found: (name: string) => void): void {
    this.begin({ name: null, to: 0, found, until: this.now() + SEEK_MS });
  }

  private begin(want: NonNullable<Funnel["want"]>): void {
    this.stop();
    this.want = want;
    this.set("connecting");
    void this.turn();
  }

  stop(): void {
    this.want = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.quit();
    this.nextRun = 0;
    this.set("off");
  }

  /** Погасить команду: вместе с ней Tailscale убирает и адрес. */
  private quit(): void {
    const { run } = this;
    this.run = null;
    run?.stop();
    this.openAt = 0;
    this.seen = { until: null, at: 0, missed: 0 };
  }

  /** Связи сейчас нет и почему: команда погашена, следующий осмотр попробует снова. */
  private halt(stage: Stage, said: string | null, url: string | null): void {
    this.quit();
    this.set(stage, said, url);
  }

  private status(program: string[]): Promise<Tail> {
    return new Promise((done) => {
      const [exe, ...args] = program;
      execFile(exe!, [...args, "status", "--json", "--peers=false"], { windowsHide: true, timeout: 15e3, env: ENV, maxBuffer: 8 * 1024 * 1024 }, (e, out) =>
        // Без входа и выключенный он выходит с ошибкой, а состояние всё равно печатает
        done(e && !out.trim().startsWith("{") ? { ready: false, stage: "connecting", said: "Tailscale не отвечает: открой его из меню «Пуск»", url: null } : tailState(out)));
    });
  }

  /** Один осмотр: что с Tailscale, идёт ли команда, виден ли адрес из интернета. Следующий назначает сам. */
  private async turn(): Promise<void> {
    const { want } = this;
    if (!want) return;
    const program = this.d.program ? this.d.program() : installed();
    const tail = program && (await this.status(program));
    if (this.want !== want) return;
    if (this.now() > want.until) return this.stop();
    if (!program || !tail) this.halt("app", null, "https://tailscale.com/download/windows");
    else if (!tail.ready) this.halt(tail.stage, tail.said, tail.url);
    else if (want.name === null) {
      this.stop();
      return want.found!(tail.name);
    } else if (tail.name !== want.name) this.halt("name", `Компьютер в Tailscale теперь зовут ${tail.name}, а панель подключена как ${want.name}`, null);
    else if (this.openAt) await this.look(want.name);
    else if (!this.run && this.now() >= this.nextRun) this.open(program, want.to);
    if (this.want !== want) return;
    this.timer = setTimeout(() => void this.turn(), this.d.tickMs ?? (this.stage === "up" ? WATCH_MS : TICK_MS)).unref();
  }

  private open(program: string[], to: number): void {
    let last: Said | null = null;
    const mine: Kept = keep(
      [...program, "funnel", "--https=443", `http://${HOST}:${to}`],
      "",
      (s) => {
        const x = this.run === mine && !this.openAt ? funnelSays(s) : null;
        if (!x) return;
        last = x;
        if (x.kind === "open") {
          this.openAt = this.now();
          this.show();
          // Согласие дали на странице — команда продолжает сама
        } else if (x.kind === "consent") this.set("consent", null, x.url);
        else if (x.kind === "busy") this.set("busy", "Порт 443 в Tailscale уже занят другой настройкой Serve или Funnel на этом компьютере. Jarvis её не трогает: освободи порт, и связь поднимется сама");
      },
      () => {
        if (this.run !== mine) return;
        this.quit();
        this.nextRun = this.now() + (this.d.tickMs ?? AGAIN_MS);
        // Просьба о согласии и занятый порт остаются на экране: команда может на них и кончиться
        if (last?.kind === "consent" || last?.kind === "busy") return;
        this.set("connecting", last?.kind === "why" ? `Tailscale отказал: ${last.said}` : last ? "Связь с Tailscale оборвалась" : "Tailscale не открыл адрес");
      },
    );
    this.run = mine;
  }

  /** Команда идёт: адрес открывается из интернета или ещё нет. */
  private show(): void {
    if (this.seen.until) this.set("up");
    else this.set("cert", "Tailscale открывает адрес: в первый раз это занимает до десяти минут");
  }

  private async look(name: string): Promise<void> {
    const at = this.now(), { run, seen: was } = this;
    if (was.at && at - was.at < (was.until && !was.missed ? SEEN_MS : (this.d.tickMs ?? OUTSIDE_MS))) return;
    const got = await (this.d.outside ?? outside)(name);
    if (this.run !== run || !this.openAt) return;
    // Проверить отсюда нечем — верим Tailscale: он сказал, что адрес открыт
    const until = got === "unknown" ? (was.until ?? Infinity) : got && !got.wrong && got.until > at ? got.until : null;
    // Не открылся один раз — спросить ещё, дважды — телефон до панели не дойдёт
    this.seen = until ? { until, at, missed: 0 } : { until: was.missed ? null : was.until, at, missed: was.missed + 1 };
    this.show();
  }

  get problem(): string | null {
    if (this.want?.name && this.stage === "name") return `Доступ издалека не работает. ${this.said}. Возьми новое имя в настройках, «Доступ издалека»`;
    if (this.want?.name && this.stage === "app") return "Доступ издалека включён, но Tailscale на этом компьютере нет: поставь его снова";
    if (this.stage === "cert" && this.now() - this.openAt > APPEAR_MS) return "Адрес Tailscale не открывается из интернета: телефон до панели не дойдёт. Проверь, не мешает ли Tailscale другой VPN на этом компьютере";
    return null;
  }

  view(): LinkView {
    const { until } = this.seen;
    return { stage: this.stage, since: this.since, said: this.said, certUntil: until === Infinity ? null : until, url: this.url };
  }
}
