// Способ связи: чем слушатель входа (core/remote/index.ts) выходит в интернет. Граница одна — поднять, погасить, состояние,
// проблема. Способов два: свой сервер (tunnel.ts) и Tailscale Funnel (funnel.ts). Оба держат свои программы под сторожем:
// ядро кончилось любым способом — программ и адреса в интернете нет. Правила — docs/boundaries/remote.md.
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import tls from "node:tls";

export type Via = "server" | "funnel";

/** Сервер, который принимает телефон. key — его открытый ключ: другому серверу по этому адресу ssh не поверит. */
export interface Link {
  user: string;
  host: string;
  port: number;
  /** Порт на 127.0.0.1 сервера, откуда проброс идёт к Caddy. */
  remotePort: number;
  key: string;
}

/**
 * Общие: off — связи нет; connecting — пробую; cert — адрес поднят, сертификата ещё нет; up — телефон дойдёт до панели.
 * Свой сервер: server — сервер не назван; caddy — программы связи нет или она не та; key — ключа этого компьютера ещё нет;
 * dns — сервер на связи, жду запись домена.
 * Tailscale: app — не установлен; login — не вошли в аккаунт; consent — нужно согласие на его странице; busy — порт 443 занят
 * другой настройкой человека; name — компьютер в Tailscale зовут уже иначе, чем в адресе панели.
 */
export type Stage = "off" | "connecting" | "cert" | "up" | "server" | "caddy" | "key" | "dns" | "app" | "login" | "consent" | "busy" | "name";

export interface LinkView {
  stage: Stage;
  since: number;
  /** Последняя причина, почему не вышло, словами. */
  said: string | null;
  certUntil: number | null;
  /** Страница, которую владельцу открыть, чтобы дело пошло дальше. */
  url: string | null;
}

export interface Way {
  /** Поднять связь. to — порт слушателя входа. Прежняя гаснет. */
  start: (name: string, to: number, link: Link | null) => void;
  stop: () => void;
  view: () => LinkView;
  /** Что владельцу надо знать, даже не открывая раздел. */
  readonly problem: string | null;
}

const KEEPER = path.join(import.meta.dirname, "keeper.mjs");

/** Окружение программ связи: ни прокси, ни переменных ядра. Без ProgramData ssh из Windows выходит молча. */
export const ENV = Object.fromEntries(["SystemRoot", "windir", "ProgramData", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].flatMap((n) => (process.env[n] ? [[n, process.env[n]]] : [])));

export interface Kept {
  stop: () => void;
}
/** Программа под сторожем: line — строки её вывода, gone — кончилась (сама или по stop). */
export function keep(argv: string[], input: string, line: (s: string) => void, gone: () => void): Kept {
  const k = spawn(process.execPath, [KEEPER, input, ...argv], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: ENV });
  let pid = 0, over = false;
  const done = () => {
    if (over) return;
    over = true;
    // Сторожа убили раньше программы: гасит её само ядро.
    // ponytail: убиты разом и ядро, и сторож, но не программа — она останется; тогда вести номера на диске
    if (pid)
      try {
        process.kill(pid);
      } catch {
        // уже кончилась
      }
    gone();
  };
  createInterface({ input: k.stdout }).on("line", (s) => {
    const m = /^(pid|end) (\S+)$/.exec(s);
    if (m) pid = m[1] === "pid" ? Number(m[2]) : 0;
    else line(s);
  });
  k.stdin.on("error", () => undefined);
  k.once("error", done).once("close", done);
  return {
    stop() {
      k.stdin.end();
      setTimeout(() => k.kill(), 4000).unref();
    },
  };
}

/** Сертификат, который отдаётся на имя. wrong — почему браузер ему не поверит: цепочка, имя или срок. */
export interface Seen {
  until: number;
  wrong: string | null;
}
/** Корни, которым верит браузер на этом компьютере: свои у Node и хранилище Windows. */
let known: string[] | null = null;
const roots = () => (known ??= [...tls.getCACertificates("default"), ...tls.getCACertificates("system")]);

/** Открыть адрес как браузер и посмотреть на сертификат; null — его не отдают. ca — чему верить вместо обычных корней. */
export function certSeen(name: string, at: { host: string; port: number; ca?: string }): Promise<Seen | null> {
  return new Promise((done) => {
    // Отказ доверия не рвёт соединение: причину надо назвать
    const s = tls.connect({ host: at.host, port: at.port, servername: name, ca: at.ca ?? roots(), rejectUnauthorized: false, timeout: 10e3 });
    const end = (v: Seen | null) => (s.destroy(), done(v));
    s.once("secureConnect", () => {
      const until = Date.parse(s.getPeerCertificate().valid_to);
      end(until ? { until, wrong: s.authorized ? null : String(s.authorizationError) } : null);
    }).once("error", () => end(null)).once("timeout", () => end(null));
  });
}
