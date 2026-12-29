// Программа связи (Caddy) для доступа издалека. Официальная сборка закреплённой версии с GitHub, сумма SHA-512 сверяется с
// записанной здесь. Ставит кнопка в настройках, запасной путь — `npm run remote:caddy`. Программа ложится в папку данных
// Jarvis, в Windows ничего не меняется: ни службы, ни автозапуска.
// Новая версия: строка в BUILDS первой, прежние остаются — по ним узнаётся стоящая программа. Сумма архива — из
// caddy_<версия>_checksums.txt выпуска, его подпись сверяется с сертификатом рядом (.sig, .pem); сумма программы — SHA-256
// caddy.exe из этого архива.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fail, failCode } from "../errors.ts";

/** Все версии, которые ставил Jarvis: первая — нынешняя. */
const BUILDS: { version: string; zip: string; exe: string }[] = [
  {
    version: "2.11.9",
    zip: "98753d5d42650383d00619ac70917a217141f9e92314185bf6c1b8b439cfcfdf8393da0ebb4675c8cb3b23d29a19aabe99dc5aca64fa1bfc3a1ba22509b06871",
    exe: "2622e239c79df700b0eb92cbd950d1edee365e155a7859f358f0e55f002df591",
  },
];
export const VERSION = BUILDS[0]!.version;
const NAME = `caddy_${VERSION}_windows_amd64.zip`;

export interface Source {
  url: string;
  sha512: string;
}
const OFFICIAL: Source = { url: `https://github.com/caddyserver/caddy/releases/download/v${VERSION}/${NAME}`, sha512: BUILDS[0]!.zip };

/** Столько молчит сеть — скачивание оборвано. Медленная, но живая связь докачает. */
const QUIET_MS = 30e3;
/** Архив около 18 МБ: больше этого — уже не он. */
const MAX = 64 * 1024 * 1024;

export const caddyExe = (dir: string) => path.join(dir, "bin", "caddy.exe");

const seen = new Map<string, { mark: string; version: string | null }>();
/** Какая версия стоит — по сумме самой программы. null — её нет или это не та, что ставил Jarvis: такую не запускать. */
export function caddyVersion(dir: string): string | null {
  const exe = caddyExe(dir), st = fs.statSync(exe, { throwIfNoEntry: false });
  if (!st) return null;
  // Состояние панель спрашивает часто, а программа весит 50 МБ: пересчёт — только когда файл сменился
  const mark = `${st.size} ${st.mtimeMs} ${st.ctimeMs}`, was = seen.get(exe);
  if (was?.mark === mark) return was.version;
  let version: string | null = null;
  try {
    const sum = createHash("sha256").update(fs.readFileSync(exe)).digest("hex");
    version = BUILDS.find((b) => b.exe === sum)?.version ?? null;
  } catch {
    return null; // занята антивирусом: спросят ещё раз
  }
  seen.set(exe, { mark, version });
  return version;
}

/** Архив целиком в память: на диск попадает только сверенный. */
async function download(url: string, stop: AbortSignal | undefined, got: (n: number, total: number) => void): Promise<Buffer> {
  const quiet = new AbortController();
  const t = setTimeout(() => quiet.abort(), QUIET_MS);
  try {
    const r = await fetch(url, { signal: stop ? AbortSignal.any([quiet.signal, stop]) : quiet.signal });
    if (!r.ok || !r.body) throw fail(`GitHub не отдал файл (ответ ${r.status}). Попробуй ещё раз через несколько минут`, 502);
    const total = Number(r.headers.get("content-length")) || 0, parts: Uint8Array[] = [];
    let n = 0;
    for await (const part of r.body) {
      t.refresh();
      n += part.length;
      if (Math.max(n, total) > MAX) throw fail("Вместо программы пришёл другой файл: он не сохранён. Попробуй ещё раз, а если повторится — скажи Джарвису", 502);
      parts.push(part);
      got(n, total);
    }
    return Buffer.concat(parts);
  } catch (e) {
    throw failCode(e) ? e : fail("Скачивание оборвалось: проверь интернет и попробуй ещё раз", 502);
  } finally {
    clearTimeout(t);
    quiet.abort();
  }
}

/** Скачать, сверить, поставить. zip — уже скачанный архив: сумма сверяется и у него. */
export async function installCaddy(dir: string, o: { zip?: string; source?: Source; stop?: AbortSignal; got?: (n: number, total: number) => void } = {}): Promise<string> {
  const { url, sha512 } = o.source ?? OFFICIAL;
  const body = o.zip ? fs.readFileSync(o.zip) : await download(url, o.stop, o.got ?? (() => undefined));
  if (createHash("sha512").update(body).digest("hex") !== sha512) throw fail("Файл не совпал с официальным: он не сохранён и не запущен. Попробуй ещё раз, а если повторится — скажи Джарвису", 502);
  const exe = caddyExe(dir), fresh = `${exe}.new`, old = `${exe}.old`;
  let box: string | null = null;
  try {
    box = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-caddy-"));
    fs.writeFileSync(path.join(box, NAME), body);
    await promisify(execFile)(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", NAME, "caddy.exe"], { cwd: box, windowsHide: true, timeout: 60e3 });
    o.stop?.throwIfAborted();
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    // Ядро ждёт появления файла: он должен появиться целым
    fs.copyFileSync(path.join(box, "caddy.exe"), fresh);
    // Работающую программу Windows заменить не даёт, а переименовать — даёт: прежняя дорабатывает под другим именем
    fs.rmSync(old, { force: true });
    const had = fs.existsSync(exe);
    if (had) fs.renameSync(exe, old);
    try {
      fs.renameSync(fresh, exe);
    } catch (e) {
      if (had) fs.renameSync(old, exe);
      throw e;
    }
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    throw fail(
      code === "ENOSPC" ? "На диске не хватает места: освободи 100 МБ и попробуй ещё раз"
        : code === "EBUSY" || code === "EPERM" || code === "EACCES" ? "Windows не дала записать программу: её держит антивирус, или она уже работает. Подожди минуту и попробуй ещё раз"
          : `Программа скачалась, но не встала (${code ?? (e as Error).message}). Попробуй ещё раз, а если повторится — скажи Джарвису`,
      500,
    );
  } finally {
    for (const p of [fresh, box]) if (p) fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  return exe;
}

/** Как часто панель перечитывает ход скачивания. */
const TELL_MS = 400;

/** Установка и замена кнопкой: идёт одна, ход и причина сбоя видны в состоянии. */
export class CaddyInstall {
  private readonly d: { dir: string; changed: () => void; done: () => void; source?: Source };
  private going: AbortController | null = null;
  private got = 0;
  private total = 0;
  private problem: string | null = null;
  private toldAt = 0;

  constructor(d: { dir: string; changed: () => void; done: () => void; source?: Source }) {
    this.d = d;
  }

  get ready(): boolean {
    return fs.existsSync(caddyExe(this.d.dir));
  }

  /** Менять нечего. Свой источник в проверках отдаёт выдуманную программу: её сумма неизвестна. */
  private get fine(): boolean {
    return this.ready && (!!this.d.source || caddyVersion(this.d.dir) === VERSION);
  }

  /** Не ждёт конца: ход виден в состоянии. Второе нажатие и нынешняя версия ничего не начинают. */
  start(): void {
    if (this.going || this.fine) return;
    const mine = (this.going = new AbortController());
    this.got = this.total = 0;
    this.problem = null;
    this.d.changed();
    const got = (n: number, total: number) => {
      this.got = n;
      this.total = total;
      if (n !== total && Date.now() - this.toldAt < TELL_MS) return;
      this.toldAt = Date.now();
      this.d.changed();
    };
    void installCaddy(this.d.dir, { source: this.d.source, stop: mine.signal, got })
      .then(() => this.d.done(), (e: Error) => {
        if (mine.signal.aborted) return;
        console.error("[remote]", e.message);
        this.problem = e.message;
      })
      .finally(() => {
        // Остановленная скачка новой не помеха
        if (this.going !== mine) return;
        this.going = null;
        this.d.changed();
      })
      .catch((e: Error) => console.error("[remote]", e.message));
  }

  stop(): void {
    if (!this.going) return;
    this.going.abort();
    this.going = null;
    this.d.changed();
  }

  view() {
    // version null при ready — программа не та, что ставил Jarvis: её заменяет та же кнопка
    return { ready: this.ready, fine: this.fine, version: caddyVersion(this.d.dir), latest: VERSION, going: this.going ? { got: this.got, total: this.total } : null, problem: this.problem };
  }
}
