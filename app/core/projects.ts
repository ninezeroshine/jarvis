// Проекты: папки проектов (core/folders.ts) плюс места вне их, где были сессии. Карточка собирается кодом
// из PROJECT.md (разделы «Зачем» и «Где мы»), CLAUDE.md, .git и памяти Claude Code.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readJson, writeAtomic } from "./files.ts";
import { placeAway, projectDirAt, projectId, scanFolders, type FolderScan } from "./folders.ts";
import { insideDir, normPath, paths, placeKey } from "./paths.ts";
import type { SessionRecord } from "./history.ts";
import type { ProjectStatus } from "./schedule.ts";

export interface Project {
  id: string;
  name: string;
  /** Имя страницы в agent/projects/ и проекта в TASKS.md; null — страницы у него не бывает (isTracked). */
  slug: string | null;
  path: string | null;
  kind: "documents" | "external" | "group";
  group: string | null; // подпись места для внешних: work-runs, AppData…
  status: ProjectStatus;
  hasProjectMd: boolean;
  hasClaudeMd: boolean;
  hasMemory: boolean;
  about: string | null;
  where: string | null;
  stage: [number, number] | null;
  git: { branch: string | null; changedAt: number | null } | null;
  sessionIds: string[];
  lastAt: number | null;
  replies: number;
  outputTokens: number;
  /** Ответы модели по неделям, последние 12 недель, самая свежая — последней. */
  weeks: number[];
  /** «Коротко» для владельца: из PROJECT.md (пишет агент проекта) или от Джарвиса, если блока нет. */
  brief: Brief | null;
  /** Названия этапов из нумерованного списка в разделе «Этапы». */
  stages: string[];
  mdChangedAt: number | null;
  /** Карта отстала от работы: столько сессий и коммитов было после последней правки PROJECT.md. */
  stale: { sessions: number; commits: number } | null;
}

/**
 * Проект, который Джарвис ведёт: папка проекта, у которой есть карта, память или хотя бы одна сессия.
 * Остальные папки (игры, программы, загрузки, копии экспериментов) в индекс и в таблицу фактов не попадают.
 */
// sessionIds?. — проект из подменённого списка (проверки ядра) бывает без поля, а подсказка помощника считает по ним страницы
export const isTracked = (p: Project): boolean => p.kind === "documents" && (p.hasProjectMd || p.hasMemory || (p.sessionIds?.length ?? 0) > 0);

export interface Brief {
  now: string | null;
  next: string | null;
  you: string | null;
  source: "project" | "jarvis";
  at: number | null;
}

export interface StoredBrief {
  fp: string;
  now: string;
  next: string;
  you: string;
  at: number;
}

const BRIEF_KEYS: Record<string, "now" | "next" | "you" | "stage"> = { "сейчас": "now", "дальше": "next", "от тебя": "you", "этап": "stage" };

/** Блок «Коротко»: строки «> Сейчас: …», «> Дальше: …», «> От тебя: …», «> Этап: N из M» (жирный — допустим). */
export function parseBrief(md: string): { now: string | null; next: string | null; you: string | null; stage: [number, number] | null } | null {
  const out = { now: null as string | null, next: null as string | null, you: null as string | null, stage: null as [number, number] | null };
  let found = 0;
  for (const raw of md.split(/\r?\n/).slice(0, 60)) {
    const m = raw.match(/^\s*>\s*\**\s*(Сейчас|Дальше|От тебя|Этап)\s*:?\**\s*:?\s*(.+)$/i);
    if (!m) {
      // Блок — первые подряд идущие строки-цитаты: цитаты ниже по тексту его не перетирают.
      if (found && !/^\s*>/.test(raw)) break;
      continue;
    }
    const key = BRIEF_KEYS[m[1]!.toLowerCase()]!;
    const val = plain(m[2]!).replace(/^\**\s*/, "").trim();
    if (!val) continue;
    if (key === "stage") {
      const s = val.match(/(\d+)\s*из\s*(\d+)/);
      if (s && !out.stage) out.stage = [Number(s[1]), Number(s[2])];
    } else if (!out[key]) out[key] = val;
    found++;
  }
  return found ? out : null;
}

/** Короткие названия этапов из нумерованного списка раздела «Этапы». */
export function parseStages(md: string): string[] {
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{2,3}\s+(Этапы|План|Фазы)/i.test(l));
  if (start === -1) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^#{1,3}\s/.test(l)) break;
    const m = l.match(/^\s*\d+[.)]\s+(.+)/);
    if (!m) continue;
    const name = plain(m[1]!).split(/[:.;]|\s[—–-]\s/)[0]!.trim();
    out.push(name.length > 34 ? name.slice(0, 33).replace(/\s+\S*$/, "") + "…" : name);
  }
  return out.slice(0, 12);
}

export interface Commit {
  t: number;
  message: string;
}

/** Автокоммит журнала, а не работа: «OPS_LOG: перезагрузка сервера с дашборда», «logs: …». */
export const LOG_COMMIT = /^(?:ops_log|logs?)\s*:/i;

/**
 * Коммиты из журнала ссылок git (последние 64 КиБ), свежие первыми, без автора и почты. Автозаписи журнала пропущены
 * до счёта limit: иначе тихий проект выглядел бы активным, а за пачкой автозаписей не было бы видно работы.
 */
export function readCommits(dir: string, limit = 50): Commit[] {
  const file = path.join(dir, ".git", "logs", "HEAD");
  try {
    const st = fs.statSync(file);
    const len = Math.min(65536, st.size);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    const out: Commit[] = [];
    for (const l of buf.toString("utf8").split("\n").reverse()) {
      const [meta, action] = l.split("\t");
      if (!action?.startsWith("commit")) continue;
      const ts = meta?.match(/ (\d{9,11}) [+-]\d{4}$/)?.[1];
      if (!ts) continue;
      const message = action.replace(/^commit[^:]*:\s*/, "").trim();
      if (LOG_COMMIT.test(message)) continue;
      out.push({ t: Number(ts) * 1000, message });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

export interface TimelineEvent {
  t: number;
  kind: "session" | "commit";
  title: string;
  detail: string | null;
  href: string | null;
}

const SCRATCH = normPath(paths.scratchWorkspaces);
const TEMP = normPath(os.tmpdir());
const HOME = normPath(paths.home);

const GROUPS: Record<string, string> = {
  "group:scratch": "Черновики десктопа",
  "group:temp": "Временные папки",
  "group:unknown": "Без папки",
};

/**
 * Основной репозиторий рабочей копии git (worktree): у неё .git — файл «gitdir: <репозиторий>/.git/worktrees/<имя>».
 * Не рабочая копия (обычная папка, свой .git-каталог, подмодуль) — null.
 */
export function worktreeMain(dir: string): string | null {
  try {
    const dot = path.join(dir, ".git");
    if (!fs.lstatSync(dot).isFile()) return null;
    const m = fs.readFileSync(dot, "utf8").match(/^gitdir:\s*(.+?)\s*$/m);
    if (!m) return null;
    const gitdir = path.resolve(dir, m[1]!);
    const i = gitdir.replace(/\\/g, "/").toLowerCase().lastIndexOf("/.git/worktrees/");
    return i > 0 ? gitdir.slice(0, i) : null;
  } catch {
    return null;
  }
}

/**
 * Работа в этой папке — правка кода Jarvis: репозиторий, из которого идёт ядро, папка внутри него и другие рабочие копии того
 * же репозитория. Ядро может идти из рабочей копии, и основная папка от этого без запретов не остаётся.
 */
export function inJarvisRepo(dir: string): boolean {
  const repo = (d: string) => placeKey(worktreeMain(d) ?? d);
  return insideDir(placeKey(dir), placeKey(paths.code)) || repo(dir) === repo(paths.code);
}

/** Папка в записи связей: прежние записи — только имена, они о папке «Документы». */
const linkKey = (p: string) => normPath(path.isAbsolute(p) ? p : path.join(paths.documents, p));

/**
 * Чьи рабочие копии ядро видело: папка → папка основного проекта. На диске, потому что связь живёт только в самой
 * копии: после её удаления сессии ушли бы от основного проекта в отдельный проект без папки.
 */
export class Worktrees {
  private file: string;
  private known: Map<string, string> | null = null;
  /** Ответ на минуту: зовётся на каждую сессию. */
  private cache = new Map<string, { at: number; main: string | null }>();

  constructor(file: string) {
    this.file = file;
  }

  private links(): Map<string, string> {
    if (this.known) return this.known;
    try {
      const saved = Object.entries((readJson(this.file) ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string");
      this.known = new Map(saved.map(([copy, main]) => [linkKey(copy), linkKey(main)]));
    } catch (e) {
      // Живые копии опознаются заново, потеряны только удалённые
      console.warn("[projects]", (e as Error).message);
      this.known = new Map();
    }
    return this.known;
  }

  /**
   * Папка основного проекта, если dir — рабочая копия его репозитория (сейчас или до удаления). Копия, из которой идёт
   * само ядро, — это и есть Jarvis, а не часть другого проекта.
   */
  mainOf(dir: string): string | null {
    const key = normPath(dir);
    if (key === normPath(paths.code)) return null;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < 60e3) return hit.main;
    const main = this.look(key);
    this.cache.set(key, { at: Date.now(), main });
    return main;
  }

  private look(dir: string): string | null {
    const links = this.links();
    if (!fs.existsSync(dir)) return links.get(dir) ?? null;
    const repo = worktreeMain(dir);
    const owner = repo && projectDirAt(repo);
    const main = owner && normPath(owner) !== dir ? normPath(owner) : null;
    if (main === (links.get(dir) ?? null)) return main;
    if (main) links.set(dir, main);
    else links.delete(dir); // под прежним именем теперь обычная папка
    try {
      writeAtomic(this.file, JSON.stringify(Object.fromEntries(links), null, 2));
    } catch (e) {
      console.warn("[projects] связь рабочей копии не записана:", (e as Error).message);
    }
    return main;
  }
}

const worktrees = new Worktrees(path.join(paths.data, "worktrees.json"));

/** Папка проекта, которому принадлежит путь: у рабочей копии git — папка основного проекта. null — вне папок проектов. */
function ownerDir(cwd: string): string | null {
  const dir = projectDirAt(cwd);
  return dir && (worktrees.mainOf(dir) ?? dir);
}

/** К какому проекту относится сессия по её рабочей папке. */
export function projectIdFor(cwd: string | null): string {
  if (!cwd) return "group:unknown";
  const n = normPath(cwd);
  const dir = ownerDir(cwd);
  if (dir) return projectId(dir);
  if (n.startsWith(SCRATCH)) return "group:scratch";
  if (n.startsWith(TEMP)) return "group:temp";
  return "ext:" + n;
}

function memoryKey(dir: string): string {
  return dir.replace(/[^a-zA-Z0-9]/g, "-");
}

function section(md: string, heading: RegExp): string | null {
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{2,3}\s/.test(l) && heading.test(l));
  if (start === -1) return null;
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,3}\s/.test(lines[i]!)) break;
    body.push(lines[i]!);
  }
  return summarize(body.join("\n"));
}

/**
 * Однострочное описание раздела. Таблицы, код и HTML пропускаются. Короткие сноски («Посчитано
 * скриптом…») не годятся, а вводная фраза с двоеточием («Коротко:») склеивается со следующим абзацем.
 */
export function summarize(text: string): string | null {
  const blocks = text.trim().split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const prose = (b: string) => !b.startsWith("|") && !b.startsWith("```") && !b.startsWith("<") && !!plain(b);
  let i = blocks.findIndex((b) => prose(b) && plain(b).length >= 40);
  if (i === -1) i = blocks.findIndex(prose);
  if (i === -1) return null;
  let out = plain(blocks[i]!);
  while (out.endsWith(":") && i + 1 < blocks.length) {
    const next = blocks[++i]!;
    if (next.startsWith("|")) {
      // Хронологическая таблица после «Коротко:» — её последняя строка и есть текущее состояние.
      const rows = next.split("\n").filter((r) => r.startsWith("|") && !/^\|[\s:|-]+\|?$/.test(r));
      const last = rows.length > 1 ? rows.at(-1)! : null;
      if (last) out = `${out} ${last.split("|").map((c) => plain(c)).filter(Boolean).join(" — ")}`;
      break;
    }
    if (prose(next)) out = `${out} ${plain(next)}`;
  }
  return out;
}

function plain(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, "$1")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(s: string | null, n: number): string | null {
  if (!s) return null;
  return s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…" : s;
}

function readGit(dir: string): Project["git"] {
  const git = path.join(dir, ".git");
  try {
    const head = fs.readFileSync(path.join(git, "HEAD"), "utf8").trim();
    const branch = head.startsWith("ref:") ? head.replace(/^ref:\s*refs\/heads\//, "") : head.slice(0, 7);
    let changedAt: number | null = null;
    try {
      changedAt = fs.statSync(path.join(git, "logs", "HEAD")).mtimeMs;
    } catch {
      // репозиторий без журнала ссылок
    }
    return { branch, changedAt };
  } catch {
    return null;
  }
}

function describe(dir: string): Pick<Project, "hasProjectMd" | "hasClaudeMd" | "hasMemory" | "about" | "where" | "stage" | "git" | "brief" | "stages" | "mdChangedAt"> {
  const pm = path.join(dir, "PROJECT.md");
  const hasProjectMd = fs.existsSync(pm);
  let about: string | null = null, where: string | null = null, stage: [number, number] | null = null;
  let brief: Brief | null = null, stages: string[] = [], mdChangedAt: number | null = null;
  if (hasProjectMd) {
    try {
      const md = fs.readFileSync(pm, "utf8");
      mdChangedAt = fs.statSync(pm).mtimeMs;
      about = clip(section(md, /Зачем|Что это|О проекте|Цель/i), 220);
      const w = section(md, /Где мы|Статус|Сейчас/i);
      where = clip(w, 260);
      const b = parseBrief(md);
      if (b && (b.now || b.next || b.you)) brief = { now: b.now, next: b.next, you: b.you, source: "project", at: mdChangedAt };
      stages = parseStages(md);
      const m = (w ?? md).match(/Этап\s+(\d+)\s+из\s+(\d+)/i);
      stage = b?.stage ?? (m ? [Number(m[1]), Number(m[2])] : null);
    } catch {
      // файл заблокирован или битая кодировка — карточка без описания
    }
  }
  return {
    hasProjectMd,
    hasClaudeMd: fs.existsSync(path.join(dir, "CLAUDE.md")),
    hasMemory: fs.existsSync(path.join(paths.projects, memoryKey(dir), "memory")),
    about, where, stage, brief, stages, mdChangedAt,
    git: readGit(dir),
  };
}

/** Итог сессии для человека: без разметки и служебного статуса в начале (DONE, BLOCKED…). */
export function outcomeText(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\*\*|__|`|^#+\s*|^>\s*|\|/gm, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(DONE_WITH_CONCERNS|DONE|BLOCKED|NEEDS_CONTEXT)\s*[—:-]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Лента проекта для человека: сессии с итогом и коммиты, свежие сверху. */
export function projectTimeline(p: Project, sessions: SessionRecord[], titleOf: (r: SessionRecord) => string, limit = 8): TimelineEvent[] {
  const ev: TimelineEvent[] = [];
  for (const r of sessions) {
    if (!r.lastAt) continue;
    ev.push({ t: r.lastAt, kind: "session", title: titleOf(r), detail: r.lastReply ? clip(outcomeText(r.lastReply), 220) : null, href: `#/s/${r.id}` });
  }
  if (p.path) for (const c of readCommits(p.path, 20)) ev.push({ t: c.t, kind: "commit", title: c.message, detail: null, href: null });
  return ev.sort((a, b) => b.t - a.t).slice(0, limit);
}

const WEEK = 7 * 24 * 3600e3;

/** Имя файла страницы из имени папки. Подчёркивания сохраняются: «blue_lake» и «Blue Lake» — разные проекты. */
export function slug(name: string): string {
  return name.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9а-яё_-]+/gi, "-").replace(/^-+|-+$/g, "") || "project";
}

/** Страницы, которые уже есть: имя → папка проекта из служебного блока страницы. */
export type PagePins = Map<string, string>;

export function readPins(pagesDir: string): PagePins {
  const pins: PagePins = new Map();
  if (!fs.existsSync(pagesDir)) return pins;
  for (const f of fs.readdirSync(pagesDir)) {
    if (!f.endsWith(".md")) continue;
    const dir = fs.readFileSync(path.join(pagesDir, f), "utf8").match(/^- Папка: `([^`]+)`/m)?.[1];
    if (dir) pins.set(f.slice(0, -3), dir);
  }
  return pins;
}

/**
 * Имена страниц проектов. За проектом остаётся имя страницы, где записана его папка: иначе появление тёзки сдвигало бы
 * суффиксы, и заметки ведущего переезжали бы к чужому проекту. Остальные по алфавиту id берут имя папки, а занятое —
 * с номером; занятым считается и имя страницы, чья папка на месте или на отключённом диске, хотя проекта у неё сейчас нет.
 */
export function assignSlugs(items: { id: string; name: string; path?: string | null }[], pins: PagePins = new Map()): Map<string, string> {
  const out = new Map<string, string>();
  const sorted = [...items].sort((a, b) => a.id.localeCompare(b.id));
  const owner = new Map(sorted.filter((it) => it.path).map((it) => [normPath(it.path!), it.id]));
  const used = new Set<string>();
  // Короткое имя раньше: у проекта с двумя страницами настоящая — без номера
  for (const [s, dir] of [...pins].sort((a, b) => a[0].length - b[0].length)) {
    const id = owner.get(normPath(dir));
    if (id && !out.has(id)) out.set(id, s);
    if (id || fs.existsSync(dir) || placeAway(dir)) used.add(s);
  }
  for (const it of sorted) {
    if (out.has(it.id)) continue;
    const base = slug(it.name);
    let s = base;
    for (let k = 2; used.has(s); k++) s = `${base}-${k}`;
    used.add(s);
    out.set(it.id, s);
  }
  return out;
}

/** Проект по ключу из TASKS.md: имя страницы, затем имя проекта, затем id. Имя страницы главнее — оно у каждого своё. */
export function projectByKey<P extends { id: string; name: string; slug?: string | null }>(list: P[], key: string): P | undefined {
  const k = key.toLowerCase();
  return list.find((p) => p.slug === k) ?? list.find((p) => p.name.toLowerCase() === k) ?? list.find((p) => p.id === k || p.id === `doc:${k}`);
}

type FolderFacts = ReturnType<typeof describe> & { commits: Commit[] };

function folderFacts(dir: string): FolderFacts {
  const facts = describe(dir);
  return { ...facts, commits: facts.git ? readCommits(dir, 40) : [] };
}

/** Что прошлая сборка прочитала с диска: папки проектов, факты каждой и имена страниц. */
export interface FolderCache extends FolderScan {
  facts: Map<string, FolderFacts>;
  pins: PagePins;
}

export interface BuildOptions {
  now?: number;
  /** Факты прошлой сборки; с only диск читается только для названных проектов и папок, которых в кэше ещё нет. */
  cache?: FolderCache;
  only?: Set<string>;
  /** Папка страниц Джарвиса, подмена в проверках. */
  pagesDir?: string;
}

/** Сколько недель назад был день (0 — последние семь дней, считая сегодня целиком). День из будущего — отрицательное. */
export function weekAge(day: string, now: number): number {
  const end = new Date(now);
  end.setHours(24, 0, 0, 0);
  return Math.floor((end.getTime() - Date.parse(day + "T12:00:00")) / WEEK);
}

export async function buildProjects(
  sessions: Iterable<SessionRecord>,
  briefs: Record<string, StoredBrief> = {},
  statuses: Record<string, Exclude<ProjectStatus, "active">> = {},
  o: BuildOptions = {},
): Promise<Project[]> {
  const now = o.now ?? Date.now();
  const cache: FolderCache = o.cache ?? { dirs: [], roots: [], single: [], facts: new Map(), pins: new Map() };
  if (!o.only) {
    cache.facts.clear();
    try {
      cache.pins = readPins(o.pagesDir ?? path.join(paths.memory, "projects"));
    } catch (e) {
      // Одна страница занята — имена по прошлому чтению: без закрепления тёзки обменялись бы страницами
      console.warn("[projects] страницы:", (e as Error).message);
    }
    Object.assign(cache, await scanFolders());
  }
  const factsOf = (id: string, dir: string): FolderFacts => {
    const hit = o.only?.has(id) ? undefined : cache.facts.get(dir);
    if (hit) return hit;
    const facts = folderFacts(dir);
    cache.facts.set(dir, facts);
    return facts;
  };
  const commitsOf = new Map<string, Commit[]>();
  const learn = (p: Project, dir: string) => {
    const { commits, ...facts } = factsOf(p.id, dir);
    Object.assign(p, facts);
    commitsOf.set(p.id, commits);
  };
  const map = new Map<string, Project>();
  const started = new Map<string, number[]>(); // проект → времена начала сессий, для детектора устаревания
  const blank = (id: string, name: string, p: string | null, kind: Project["kind"], group: string | null): Project => ({
    id, name, slug: null, path: p, kind, group, status: statuses[id] ?? "active", hasProjectMd: false, hasClaudeMd: false, hasMemory: false,
    about: null, where: null, stage: null, git: null, sessionIds: [], lastAt: null, replies: 0, outputTokens: 0,
    weeks: new Array(12).fill(0), brief: null, stages: [], mdChangedAt: null, stale: null,
  });

  // Тёзки из разных папок проектов различаются и для глаз, и для Джарвиса, который ищет проект по имени
  const named = (id: string, dir: string) => (id.slice(4) === path.basename(dir).toLowerCase() ? path.basename(dir) : `${path.basename(dir)} (${path.basename(path.dirname(dir))})`);
  for (const dir of cache.dirs) {
    // Рабочая копия git — не проект: её сессии идут основному (projectIdFor), а своей страницы и карточки у неё нет
    if (worktrees.mainOf(dir)) continue;
    const id = projectId(dir);
    const p = blank(id, named(id, dir), dir, "documents", null);
    learn(p, dir);
    map.set(p.id, p);
  }

  for (const r of sessions) {
    const id = projectIdFor(r.cwd);
    let p = map.get(id);
    if (!p) {
      if (id.startsWith("group:")) p = blank(id, GROUPS[id] ?? id, null, "group", null);
      else if (id.startsWith("doc:")) {
        // Папки уже нет, осталась история. Имя и путь — папка проекта, а не подпапка, где шла первая сессия
        const dir = ownerDir(r.cwd!)!;
        p = blank(id, named(id, dir), dir, "documents", null);
        if (fs.existsSync(dir)) learn(p, dir);
      } else {
        const cwd = r.cwd ?? "";
        const parent = normPath(path.dirname(cwd));
        const group = parent.startsWith(HOME) ? path.dirname(cwd).slice(paths.home.length + 1) || "~" : path.dirname(cwd);
        p = blank(id, path.basename(cwd) || cwd, cwd, "external", group);
        if (fs.existsSync(cwd)) learn(p, cwd);
      }
      map.set(id, p);
    }
    p.sessionIds.push(r.id);
    if (r.startedAt) {
      const list = started.get(id) ?? [];
      list.push(r.startedAt);
      started.set(id, list);
    }
    p.replies += r.replies;
    p.outputTokens += r.tokens.output;
    if (r.lastAt && (!p.lastAt || r.lastAt > p.lastAt)) p.lastAt = r.lastAt;
    for (const [day, n] of Object.entries(r.days)) {
      const age = weekAge(day, now);
      if (age >= 0 && age < 12) p.weeks[11 - age]! += n;
    }
  }
  for (const p of map.values()) {
    const commits = commitsOf.get(p.id) ?? [];
    const touched = commits[0]?.t ?? null;
    if (touched && (!p.lastAt || touched > p.lastAt)) p.lastAt = touched;
    // Карта устарела, если после последней правки PROJECT.md было 3+ сессий и коммитов.
    if (p.mdChangedAt && p.path) {
      const sessionsSince = (started.get(p.id) ?? []).filter((t) => t > p.mdChangedAt! + 60e3).length;
      const commitsSince = commits.filter((c) => c.t > p.mdChangedAt! + 60e3).length;
      if (sessionsSince + commitsSince >= 3) p.stale = { sessions: sessionsSince, commits: commitsSince };
    }
    const jb = briefs[p.id];
    if (!p.brief && jb) p.brief = { now: jb.now, next: jb.next, you: jb.you, source: "jarvis", at: jb.at };
  }
  const slugs = assignSlugs([...map.values()].filter(isTracked), cache.pins);
  for (const p of map.values()) p.slug = slugs.get(p.id) ?? null;
  const rank = (s: ProjectStatus) => (s === "pinned" ? 0 : s === "archived" ? 2 : 1);
  return [...map.values()].sort((a, b) => rank(a.status) - rank(b.status) || (b.lastAt ?? 0) - (a.lastAt ?? 0));
}

/**
 * Отпечаток проекта для подсказок Джарвиса: если он не изменился, модель не вызывается.
 * Берётся из уже собранных времён — без чтения файлов и без хешей.
 */
export function briefFingerprint(p: Project, lastCommitAt: number | null): string {
  return `${Math.round(p.mdChangedAt ?? 0)}|${Math.round(p.lastAt ?? 0)}|${Math.round(lastCommitAt ?? 0)}`;
}

/** Полный текст PROJECT.md для страницы проекта. */
export async function readProjectMd(p: Project): Promise<string | null> {
  if (!p.path || !p.hasProjectMd) return null;
  try {
    return await fsp.readFile(path.join(p.path, "PROJECT.md"), "utf8");
  } catch {
    return null;
  }
}
