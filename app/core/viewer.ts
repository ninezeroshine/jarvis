// Просмотр файлов с диска в панели: найти файл по тому, как его назвал агент, проверить, что его можно показать, и отдать —
// текстом, байтами (с перемоткой) или страницей в изолированной рамке. Только чтение и только владельцу: ни один инструмент
// модели содержимого отсюда не получает, show_files (core/tools/files.ts) берёт у модуля только проверку. Что открыто и что
// закрыто — docs/boundaries/security.md, раздел «Просмотр файлов».
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeText, imageSize, sizeText, sniff } from "./attachments.ts";
import { toNativePath } from "./commands.ts";
import { fail } from "./errors.ts";
import type { FileRights } from "./file-rights.ts";
import { ARG_BAD, launchDetached, projectDirAt, projectPlaces, showInExplorer, type Launch } from "./folders.ts";
import { repoRoots } from "./owned.ts";
import { aroundClosed, closedPlaces, closedToView, fullPath, insideDir, paths, placeKey } from "./paths.ts";
import { PLANS_DIR, isSecretPath, isTokenPath, isVaultName } from "./policy.ts";
import { maskVault } from "./redact.ts";
import type { ShownFile } from "./run-types.ts";
import { ASK_MAX, PART_PROBE, TEXT_SHOWN, framePage, pageHeaders, textKind, type DiskFile, type ViewKind } from "./view-rules.ts";

const MB = 1024 * 1024;
/** Текст отдаётся под маскировкой, для этого он читается в память целиком. */
const TEXT_WHOLE = 64 * MB;
const TICKETS = 200;
/** Билет, выданный издалека, живёт столько после последнего обращения; домашний — пока не вытеснят. */
const AWAY_TICKET_MS = 10 * 60e3;
/** Кому выдан билет: домашней панели или сессии входа издалека (её id). */
const HOME_HOLDER = "home";
/**
 * Вторая половина билета издалека. Адрес страница знает и может вынести наружу, а эту cookie её скриптам не прочитать: без
 * неё адрес бесполезен. SameSite=None — рамка без источника для браузера чужая. Partitioned нельзя: такую cookie браузер
 * кладёт в отсек панели, а части страницы просит из отсека рамки, и туда она не доходит (Edge 159, 2026-12-28).
 */
const PAGE_COOKIE = "__Secure-jarvis-page";
/** Дольше суток открытую страницу не держат; без срока cookie копились бы и вытеснили бы из браузера cookie входа. */
const PAGE_COOKIE_S = 24 * 3600;

interface Found extends DiskFile {
  mime: string;
}

/** Откуда спрашивают: от этого зависит, от какой папки считать относительный путь и что ещё открыто. */
export interface Origin {
  /** Папка запуска, сессии или проекта. */
  cwd?: string | null;
  /** Права из ленты запуска: файл, приложенный или названный в ней полным путём, открывается и вне папок проектов. Есть только у запуска. */
  rights?: () => FileRights;
  /** Документ, из которого ведёт ссылка: относительный путь считается от его папки. */
  base?: string;
  /** Исполнитель, о котором речь в ленте ведущего: короткий путь ищется сначала от его папки, полный — и по его правам. */
  via?: Origin;
}

const lower = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
/** Рабочие копии проектов: дом у них с точкой, а внутри обычный код. Открыты на общих правах — копия своего проекта или названный файл. */
const COPIES = path.join(paths.home, ".worktrees");
const isText = (kind: ViewKind) => !["image", "video", "audio", "pdf", "other"].includes(kind);

/** Двоичные форматы, которые браузер умеет, а подпись в первых байтах не называет или называет не до конца. */
const BY_EXT: Record<string, [ViewKind, string]> = {
  avif: ["image", "image/avif"], bmp: ["image", "image/bmp"], ico: ["image", "image/x-icon"],
  m4a: ["audio", "audio/mp4"], aac: ["audio", "audio/aac"], mp3: ["audio", "audio/mpeg"], opus: ["audio", "audio/ogg"], ogv: ["video", "video/ogg"],
  mov: ["video", "video/mp4"], mpg: ["video", "video/mpeg"], mpeg: ["video", "video/mpeg"],
};
const PAGE_MIME: Record<string, string> = { css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf" };

const extOf = (p: string) => path.extname(p).slice(1).toLowerCase();

/** Вид файла по первым байтам, а не по имени: текст с расширением .png — текст, и уходит под маскировкой. */
export function kindOf(head: Buffer, ext: string): { kind: ViewKind; mime: string } {
  const bom = (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff);
  const s = sniff(head);
  if (!s || "reject" in s) {
    if (!s && (bom || !head.some((b) => b < 9 || (b > 13 && b < 32 && b !== 27)))) {
      const kind = textKind(ext);
      return { kind, mime: kind === "svg" ? "image/svg+xml" : "text/plain; charset=utf-8" };
    }
    const [kind, mime] = BY_EXT[ext] ?? ["other", "application/octet-stream"];
    return { kind, mime };
  }
  if (s.kind === "image") return s;
  if (s.kind === "pdf") return { kind: "pdf", mime: "application/pdf" };
  const known = /^(video|audio)\//.exec(s.mime);
  if (!known) return { kind: "other", mime: "application/octet-stream" };
  if (BY_EXT[ext] && BY_EXT[ext][0] !== "image") return { kind: BY_EXT[ext][0], mime: BY_EXT[ext][1] };
  return { kind: known[1] as ViewKind, mime: s.mime };
}

/** «core/x.ts:42», «core/x.ts:42-50», «x.ts#L42» — путь и строка. */
export function splitLine(raw: string): { path: string; line?: number } {
  const m = /^(.{2,}?)(?::(\d{1,7})(?:[:–-]\d+)*|#L(\d{1,7})(?:-L?\d+)?)$/.exec(raw);
  return m ? { path: m[1]!, line: Number(m[2] ?? m[3]) } : { path: raw };
}

/**
 * Путь можно спрашивать у диска. Сетевой путь — нет: одно обращение к \\сервер отдаёт ему учётку Windows, а пути берутся из
 * текста модели. Двоеточие после диска — поток NTFS: «.env::$DATA» прочитал бы .env под другим именем.
 */
const askable = (abs: string) => fullPath(abs) && !/^[\\/]{2}/.test(abs) && !/[:*?"<>|\u0000-\u001f]/.test(process.platform === "win32" ? abs.slice(2) : "") && abs.length < 1000;

/** Путь, как его пишут агенты (file:///, ~, Git Bash), — в записи Windows; null — такого файла не бывает. */
function nativePath(raw: string): string | null {
  const p = raw.trim();
  if (/^file:\/\/\//i.test(p)) {
    try {
      return fileURLToPath(p);
    } catch {
      return null;
    }
  }
  const at = /^~[\\/]/.test(p) ? path.join(paths.home, p.slice(2)) : toNativePath(p);
  // «c:имя» — от текущей папки диска: у ядра она своя
  return !at || (/^[a-z]:/i.test(at) && !path.isAbsolute(at)) ? null : at;
}

const NO_RIGHTS: FileRights = { allows: () => false, shown: () => undefined };
const BAD_PATH = "Такой путь панель не открывает: нужен файл на диске этого компьютера.";
const SECRET = "Это файл с ключами или служебный файл программ: панель такие не показывает.";
const OUTSIDE = "Файл лежит вне открытых панели мест: это папки проектов, временная папка и файлы, которые агент приложил к ответу или назвал в разговоре полным путём.";

export interface PageReply {
  headers: Record<string, string>;
  body?: Buffer;
  file?: string;
}

/**
 * Что достижимо из места: считается один раз на запрос. Рабочие копии и ссылки в путях папок одинаковы для всех путей
 * одного ответа, а их бывает 80.
 */
interface Reach {
  /** От каких папок считать относительный путь. */
  bases: string[];
  /** Своя папка и рабочие копии того же репозитория, кроме закрытых; здесь и ниже — ключами placeKey. */
  near: string[];
  /** Папки, где открыто всё, кроме секретов и служебных мест. */
  areas: string[];
  /** Закрыто, даже если названо в ленте. */
  closed: (key: string) => boolean;
}

interface Ticket {
  root: string;
  /** Только файлы рядом с корнем, без вложенных папок. */
  alone: boolean;
  /** Сама страница. */
  page: string;
  key: string;
  from: Origin;
  holder: string;
  until: number;
  /** Значение cookie, без которой билет издалека не действует. */
  secret: string;
}

/**
 * Служебное проекта, а не часть страницы: .git, .env.local, .claude — всё, что начинается с точки. Страница бывает и сама в
 * такой папке (.out/index.html): тогда её соседи открыты, а .git закрыт и там. Внутри node_modules точка — кухня менеджера пакетов.
 */
function service(t: Ticket, file: string): boolean {
  const from = [path.dirname(t.page), t.root].find((d) => insideDir(file, d));
  const parts = path.relative(from ?? path.parse(file).root, file).split(path.sep), packages = parts.indexOf("node_modules");
  return parts.slice(0, packages < 0 ? undefined : packages).some((x) => x.startsWith(".")) || file.toLowerCase().split(path.sep).includes(".git");
}

export class Viewer {
  private readonly tickets = new Map<string, Ticket>();
  /** Origin живёт один запрос, и посчитанное по нему — столько же. */
  private readonly reached = new WeakMap<Origin, Reach>();
  private readonly launch: Launch;

  constructor(launch: Launch = launchDetached) {
    this.launch = launch;
  }

  private reach(from: Origin): Reach {
    const was = this.reached.get(from);
    if (was) return was;
    const own = from.cwd ? [...new Set([from.cwd, ...repoRoots(from.cwd)])] : [];
    const projects = projectPlaces();
    const closed = closedPlaces();
    const keys = own.filter(fullPath).map(placeKey);
    // Свою папку запуск видит и внутри закрытого места (копия в ~/.codex/worktrees). Другим копиям его репозитория там веры
    // нет: их список лежит в .git, а туда пишет и агент
    const at = from.rights && from.cwd ? placeKey(from.cwd) : null;
    const mine = at ? keys.filter((d) => insideDir(at, d) && !aroundClosed(d)) : [];
    const near = keys.filter((d) => mine.includes(d) || !closed(d));
    const work = [...projects, paths.memory].map(placeKey), free = [os.tmpdir(), PLANS_DIR].map(placeKey);
    const r: Reach = {
      bases: [...own, ...projects], near, closed: closedToView([...work.filter((d) => !closed(d)), ...free, placeKey(COPIES), ...mine]),
      areas: [...new Set([...work, ...free, ...near])],
    };
    this.reached.set(from, r);
    return r;
  }

  /** Где искать названное: полный путь — он сам, относительный — от папки документа, запуска, его рабочих копий и папок проектов. */
  private async guesses(raw: string, from: Origin): Promise<string[]> {
    const p = nativePath(raw);
    if (!p) return [];
    if (path.isAbsolute(p)) return [path.resolve(p)];
    const base = from.base ? [path.dirname((await this.open(from.base, { ...from, base: undefined })).path)] : [];
    return [...new Set([...base, ...this.reach(from).bases].map((d) => path.resolve(d, p)))];
  }

  /** Проверить один полный путь; отказ — исключение словами: можно ли файл показать и есть ли на него право из этого места. */
  private async check(abs: string, from: Origin): Promise<Found> {
    const { real, st } = await this.showable(abs, from);
    const key = lower(real);
    // Право судит настоящий путь: ссылка наружу никуда не выводит, даже названная
    if (!this.reach(from).areas.some((d) => insideDir(key, d)) && !(key === lower(abs) && from.rights?.().allows(abs))) throw fail(OUTSIDE, 403);
    return this.found(real, st);
  }

  /**
   * Можно ли показать файл вообще — без вопроса, кто и откуда спрашивает: путь на диске этого компьютера, не ключи, не
   * служебное место, обычный файл. Проходят все: и панель, и show_files.
   */
  private async showable(abs: string, from: Origin): Promise<{ real: string; st: Stats }> {
    if (!askable(abs)) throw fail(BAD_PATH);
    if (isSecretPath(abs) || isTokenPath(abs)) throw fail(SECRET, 403);
    let real: string, st: Stats;
    try {
      real = await fsp.realpath(abs);
      st = await fsp.stat(real);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") throw fail("Файла нет: его удалили, перенесли или ещё не создали.", 404);
      throw fail(`Windows не даёт открыть файл (${code ?? "ошибка чтения"}).`, 403);
    }
    if (isSecretPath(real) || isTokenPath(real) || isVaultName(real) || this.reach(from).closed(lower(real))) throw fail(SECRET, 403);
    if (!st.isFile()) throw fail("Это папка, а не файл.");
    return { real, st };
  }

  private async found(real: string, st: Stats): Promise<Found> {
    const head = await readHead(real, 8192).catch((e: NodeJS.ErrnoException) => {
      throw fail(`Файл не читается (${e.code ?? "ошибка чтения"}): возможно, его держит другая программа.`, 409);
    });
    return { path: real, name: path.basename(real), size: st.size, mtime: st.mtimeMs, ...kindOf(head, extOf(real)) };
  }

  /** Файл, который назвали raw. Мест несколько — первое, где он есть; нет нигде — отказ про первое. */
  private async open(raw: string, from: Origin): Promise<Found> {
    let first: unknown;
    const { via } = from;
    const own = await this.guesses(raw, from), their = via ? await this.guesses(raw, via) : [];
    // Короткий путь в рассказе об исполнителе считается от его папки, а не от первой, где нашлось такое же имя
    for (const abs of new Set(from.base ? [...own, ...their] : [...their, ...own])) {
      for (const place of via ? [from, via] : [from]) {
        try {
          return await this.check(abs, place);
        } catch (e) {
          first ??= e;
        }
      }
    }
    throw first ?? fail(BAD_PATH);
  }

  /**
   * Файл, который агент прикладывает к ответу (show_files): короткий путь — от папки запуска, права не нужно — его даст сам
   * элемент ленты. Возвращается настоящий путь: подменить файл ссылкой после показа нельзя.
   */
  async toShow(raw: string, cwd: string): Promise<Omit<ShownFile, "caption">> {
    const p = nativePath(raw);
    if (!p) throw fail(BAD_PATH);
    const { real, st } = await this.showable(path.resolve(cwd, p), { cwd, rights: () => NO_RIGHTS });
    const { mime, ...f } = await this.found(real, st);
    // Заголовок JPEG лежит за миниатюрой и сведениями камеры
    const size = f.kind === "image" && mime ? imageSize(await readHead(real, 512 * 1024), mime) : null;
    return { ...f, ...size };
  }

  async info(raw: string, from: Origin): Promise<DiskFile & { line?: number }> {
    const { line, path: p } = splitLine(raw);
    const { mime: _mime, ...f } = await this.open(p, from);
    return { ...f, line };
  }

  /** Какие из названных в тексте путей ведут к файлам, которые можно показать. Остальных в ответе нет. */
  async known(raws: readonly string[], from: Origin): Promise<Record<string, DiskFile & { line?: number }>> {
    const list = await Promise.all([...new Set(raws)].slice(0, ASK_MAX).map(async (raw) => [raw, await this.info(raw, from).catch(() => null)] as const));
    return Object.fromEntries(list.flatMap(([raw, f]) => (f ? [[raw, f]] : [])));
  }

  /** Текст для экрана: до TEXT_SHOWN, по целую строку, значения хранилища ключей закрыты до обрезки. */
  async text(raw: string, from: Origin): Promise<{ text: string; cut: boolean; encoding: string }> {
    const f = await this.open(raw, from);
    if (!isText(f.kind)) throw fail("Это не текст.", 415);
    const { text: all, encoding } = decode(await readHead(f.path, TEXT_SHOWN + 64 * 1024), f.path);
    const text = maskVault(all);
    if (f.size <= TEXT_SHOWN) return { text, cut: false, encoding };
    const end = text.lastIndexOf("\n", TEXT_SHOWN);
    return { text: text.slice(0, end > 0 ? end : TEXT_SHOWN), cut: true, encoding };
  }

  /** Байты файла: для <img>, <video> и скачивания. Страницей в адресе ядра не открывается ничего. */
  async raw(raw: string, from: Origin, download: boolean): Promise<PageReply> {
    const f = await this.open(raw, from);
    const headers: Record<string, string> = {
      "content-type": f.mime,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      "cross-origin-resource-policy": "same-origin",
      // Текст уходит под маскировкой, и метка файла о ней не знает: он не остаётся в браузере никогда
      "cache-control": isText(f.kind) ? "no-store" : "private, no-cache",
    };
    if (download || f.kind === "other" || (isText(f.kind) && f.kind !== "svg")) headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`;
    if (!isText(f.kind)) return { headers, file: f.path };
    const masked = await this.masked(f);
    // Ключей в файле нет — уходят его собственные байты, в своей кодировке
    return masked.clean ? { headers, file: f.path } : { headers, body: Buffer.from(masked.text, "utf8") };
  }

  private async masked(f: Found): Promise<{ text: string; clean: boolean }> {
    if (f.size > TEXT_WHOLE) throw fail(`Текст ${sizeText(f.size)} целиком панель не отдаёт: открой его из Проводника.`, 413);
    const { text } = decode(await fsp.readFile(f.path), f.path);
    const safe = maskVault(text);
    return { text: safe, clean: safe === text };
  }

  // ---------- HTML в рамке ----------

  /**
   * Адрес страницы для рамки. У рамки нет своего источника (sandbox), поэтому заголовков панели её запросы не несут, и
   * соседние файлы страницы (стили, картинки, скрипты) открывает случайный билет в адресе. Он даёт только чтение того же,
   * что и панель, и живёт в памяти ядра. Действует только у того, кому выдан: session — сессия входа издалека, дома её нет.
   * Издалека к адресу нужна ещё cookie (PAGE_COOKIE): панель получает её вместе с адресом.
   */
  async site(raw: string, from: Origin, session: string | null = null): Promise<{ url: string; cookie?: string }> {
    const f = await this.open(raw, from);
    if (f.kind !== "html") throw fail("Это не страница HTML.", 415);
    const key = lower(f.path);
    // Корень — проект страницы или рабочая копия, где она лежит; у остальных (временные файлы, память, названные в ленте) —
    // своя папка. Папка, где лежит всё подряд (временная, корень проектов), открывает только файлы рядом, без вложенных папок
    const crowd = [os.tmpdir(), ...projectPlaces().filter((d) => !projectDirAt(d))].map(placeKey);
    const project = projectDirAt(f.path);
    const home = [...(project ? [placeKey(project)] : []), ...this.reach(from).near]
      .filter((d) => d !== key && insideDir(key, d) && !crowd.some((c) => insideDir(c, d)))
      .sort((a, b) => b.length - a.length)[0];
    const root = home ? f.path.slice(0, home.length).replace(/[\\/]+$/, "") : path.dirname(f.path);
    const alone = !home && this.reach(from).areas.includes(lower(root));
    const holder = session ?? HOME_HOLDER;
    const id = `${holder}\n${key}\n${root}`;
    let [ticket, was] = [...this.tickets].find(([, t]) => t.key === id && t.until > Date.now()) ?? [];
    if (!ticket) {
      ticket = randomBytes(16).toString("hex");
      // Вытесняются билеты своей стороны: просмотр издалека не закрывает страниц, открытых дома
      const mine = [...this.tickets].filter(([, t]) => (t.holder === HOME_HOLDER) === !session);
      if (mine.length >= TICKETS) this.tickets.delete(mine[0]![0]);
    }
    const secret = was?.secret ?? randomBytes(16).toString("hex");
    this.tickets.set(ticket, { root, alone, page: f.path, key: id, from, holder, until: session ? Date.now() + AWAY_TICKET_MS : Infinity, secret });
    const at = `/api/files/site/${ticket}/`;
    return {
      url: at + path.relative(root, f.path).split(path.sep).map(encodeURIComponent).join("/"),
      ...(session ? { cookie: `${PAGE_COOKIE}=${secret}; Path=${at}; Secure; HttpOnly; SameSite=None; Max-Age=${PAGE_COOKIE_S}` } : {}),
    };
  }

  /** Сессия входа издалека, которой выдан живой билет; null — билет домашний, вышел срок или такого нет. */
  awayHolder(ticket: string): string | null {
    const t = this.tickets.get(ticket);
    return t && t.holder !== HOME_HOLDER && t.until > Date.now() ? t.holder : null;
  }

  /** Эти сессии входа закрылись или заперлись: их страницы по прежним адресам больше не открываются. */
  endSessions(ids: string[]): void {
    for (const [ticket, t] of this.tickets) if (ids.includes(t.holder)) this.tickets.delete(ticket);
  }

  /** Страница или её сосед по билету. origin — проверенный адрес самого ядра: им ограничены запросы рамки; cookies — заголовок запроса. */
  async page(ticket: string, rel: string, origin: string, session: string | null = null, cookies = ""): Promise<PageReply> {
    const t = this.tickets.get(ticket);
    // Вынесенный страницей адрес без cookie — тот же отказ, что у несуществующего билета
    const whole = !session || cookies.split(/;\s*/).includes(`${PAGE_COOKIE}=${t?.secret}`);
    if (!t || !whole || t.holder !== (session ?? HOME_HOLDER) || t.until <= Date.now()) throw fail("Просмотр страницы закончился: открой файл заново.", 404);
    if (rel === PART_PROBE) return { headers: { "content-type": PAGE_MIME.js!, ...pageHeaders() }, body: Buffer.alloc(0) };
    const abs = path.resolve(t.root, decodeURIComponent(rel));
    if (!insideDir(abs, t.root) || (t.alone && lower(path.dirname(abs)) !== lower(t.root))) throw fail(OUTSIDE, 403);
    if (service(t, abs)) throw fail(SECRET, 403);
    // Билет живёт долго, а посчитанное по месту — один запрос
    const f = await this.check(abs, { ...t.from });
    if (service(t, f.path)) throw fail(SECRET, 403);
    // Страницей пользуются — билет продлевается; дальше своей сессии он не живёт: вход проверяет её раньше (core/remote/gate.ts)
    if (session) t.until = Date.now() + AWAY_TICKET_MS;
    const headers: Record<string, string> = {
      "content-type": f.kind === "html" ? "text/html; charset=utf-8" : (PAGE_MIME[extOf(f.path)] ?? f.mime),
      ...pageHeaders(`${origin}/api/files/site/${ticket}/`, session ? "" : "https:"),
    };
    if (!isText(f.kind)) return { headers, file: f.path };
    const { text } = await this.masked(f);
    return { headers, body: Buffer.from(f.kind === "html" ? framePage(text) : text, "utf8") };
  }

  // ---------- Проводник ----------

  /** Показать файл в Проводнике выделенным. Сам файл не запускается: explorer.exe получает /select. */
  async reveal(raw: string, from: Origin): Promise<{ ok: true }> {
    const { path: p } = await this.open(raw, from);
    if (ARG_BAD.test(p)) throw fail("В пути файла есть знак, который Проводник разберёт иначе (запятая, %, & и подобные). Скопируй путь.");
    await showInExplorer(p, "file", this.launch);
    return { ok: true };
  }
}

async function readHead(file: string, max: number): Promise<Buffer> {
  const h = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(max, (await h.stat()).size));
    let at = 0;
    while (at < buf.length) {
      const { bytesRead } = await h.read(buf, at, buf.length - at, at);
      if (!bytesRead) break;
      at += bytesRead;
    }
    return buf.subarray(0, at);
  } finally {
    await h.close();
  }
}

/** Обрезанный посреди буквы хвост и редкие битые байты текстом быть не мешают: они станут знаком «�». */
function decode(buf: Buffer, file: string): { text: string; encoding: string } {
  // Хвост неполной буквы UTF-8 (до трёх байтов) не должен превращать весь файл в windows-1251
  for (let cut = 0; cut < 4; cut++) {
    const r = decodeText(buf.subarray(0, buf.length - cut), "");
    if (r) return r;
  }
  return decodeText(buf, extOf(file)) ?? { text: buf.toString("utf8"), encoding: "UTF-8 с ошибками" };
}
