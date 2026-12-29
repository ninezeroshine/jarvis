// Общий инкрементальный индекс JSONL. Формат строки и расположение файлов задаёт источник.
import { createZstdDecompress } from "node:zlib";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { paths } from "./paths.ts";

import { claudeHistory } from "./history-claude.ts";
import { sourceFiles, sourceFor, sources, type HistorySource, type SessionInfo } from "./history-sources.ts";
export { promptText, contextOf } from "./history-claude.ts";

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };
/** Точка кривой контекста: время и размер запроса в токенах (input + cache read + cache write). */
export type CurvePoint = [number, number];

export interface SessionRecord {
  program?: string;
  messagesOnly?: boolean;
  /** В старом кэше cwd=null скрывает список папок, который ещё не проверяли на запуски консультанта. */
  workspacesChecked?: true;
  archived?: boolean;
  /** Источник с явным родителем ветки и устойчивыми идентификаторами ходов. */
  forkOf?: string;
  forkAt?: number; // граница унаследованной истории в файле родителя
  inherited?: Tokens | null;
  turnIds?: string[];
  window?: number;
  turn?: { state: "working" | "waiting" | "done" | "aborted"; since: number; id?: string };
  pulses?: import("./live.ts").Pulse[];
  id: string;
  file: string;
  projectKey: string; // имя папки в ~/.claude/projects
  size: number;
  mtimeMs: number;
  offset: number; // разобрано до этого байта (конец последней полной строки)
  lastMsgId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  version: string | null;
  entrypoint: string | null;
  customTitle: string | null;
  agentName: string | null;
  aiTitle: string | null;
  summary: string | null;
  firstPrompt: string | null;
  lastPrompt: string | null;
  /** Последний текстовый ответ агента — почти всегда итог сессии. Бесплатно, без модели. */
  lastReply: string | null;
  startedAt: number | null;
  lastAt: number | null;
  prompts: number;
  replies: number;
  tokens: Tokens;
  model: string | null;
  models: Record<string, number>;
  context: number;
  contextPeak: number;
  curve: CurvePoint[];
  compactions: number;
  tools: Record<string, number>;
  days: Record<string, number>;
  /** Ответы по часам «YYYY-MM-DDTHH» за последние HOURS_KEEP_DAYS дней — для ритма дня. */
  hours: Record<string, number>;
  costUSD: number | null;
  subagents: number;
  /** Когда файл появился: из двух сессий с общими ответами исходная — та, чей файл старше. */
  bornMs: number;
  /** Хвосты message.id всех ответов подряд, по ID_TAIL знаков: по ним узнаётся копия сессии. */
  ids: string;
  /** Промптов после последнего ответа: чей это промпт — свой или скопированный, — видно только по ответу. */
  asked: number;
  /** Сессия — копия: из каких она сессий, сколько ответов в ней чужих и до какого времени они идут. В счёте записи их нет. */
  copied: { of: string[]; replies: number; until: number } | null;
}

/**
 * Поднимать, только когда прежняя запись неверна или без нового поля нельзя: каждый подъём перечитывает всю историю, а это
 * гигабайты. Полю, которому хватает значения по умолчанию (emptyRecord), новая версия не нужна.
 */
export const INDEX_VERSION = 8;
/** Случайных знаков в конце message.id: на сотни тысяч ответов совпадений не бывает. */
export const ID_TAIL = 8;
/** Не чаще раза в 5 минут: индекс — кэш транскриптов, потерянное при падении дочитается заново. */
const SAVE_DELAY_MS = 5 * 60e3;
/** Как часто пересборка сохраняет сделанное: погасили ядро посередине — следующее продолжит, а не начнёт сначала. */
const KEEP_MS = 30e3;
/** Сессии новее пересобираются без пауз. */
const REST_AFTER_MS = 86400e3;
const CURVE_MAX = 360;
export const HOURS_KEEP_DAYS = 3;
const CHUNK = 1 << 20;
const NL = 10;

function emptyRecord(id: string, file: string, projectKey: string): SessionRecord {
  return {
    id, file, projectKey, size: 0, mtimeMs: 0, offset: 0, lastMsgId: null,
    cwd: null, gitBranch: null, version: null, entrypoint: null,
    customTitle: null, agentName: null, aiTitle: null, summary: null, firstPrompt: null, lastPrompt: null, lastReply: null,
    startedAt: null, lastAt: null, prompts: 0, replies: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    model: null, models: {}, context: 0, contextPeak: 0, curve: [], compactions: 0,
    tools: {}, days: {}, hours: {}, costUSD: null, subagents: 0,
    bornMs: 0, ids: "", asked: 0, copied: null,
  };
}

export function hourKey(t: number): string {
  return `${dayKey(t)}T${String(new Date(t).getHours()).padStart(2, "0")}`;
}

function pruneHours(rec: SessionRecord) {
  const keep = dayKey(Date.now() - HOURS_KEEP_DAYS * 86400e3);
  for (const k of Object.keys(rec.hours)) if (k < keep) delete rec.hours[k];
}

export function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function pushCurve(rec: SessionRecord, p: CurvePoint) {
  rec.curve.push(p);
  if (rec.curve.length > CURVE_MAX) {
    // Прореживание пар с сохранением пика: кривая не теряет максимумы перед сжатием.
    const out: CurvePoint[] = [];
    for (let i = 0; i < rec.curve.length; i += 2) {
      const a = rec.curve[i]!, b = rec.curve[i + 1];
      out.push(b ? [b[0], Math.max(a[1], b[1])] : a);
    }
    rec.curve = out;
  }
}

/**
 * Строки файла с байта start: поток кусками, пустые пропускаются. Неполную последнюю строку оставляет на следующий раз,
 * ответ — байт, до которого файл разобран. Строка живёт до возврата из onLine: буфер переиспользуется. onLine вернул
 * false — чтение кончено.
 */
export async function eachLine(file: string, start: number, onLine: (line: Buffer, at: number) => boolean | void): Promise<number> {
  let pos = start, lineAt = start;
  let parts: Buffer[] = [];
  function consume(chunk: Buffer) {
    let ls = 0;
    for (let nl = chunk.indexOf(NL); nl !== -1; nl = chunk.indexOf(NL, ls)) {
      const end = chunk.subarray(ls, nl);
      const line = parts.length ? Buffer.concat([...parts, end]) : end;
      parts = [];
      const at = lineAt;
      ls = nl + 1;
      lineAt = pos + ls;
      if (line.length && onLine(line, at) === false) return false;
    }
    if (ls < chunk.length) parts.push(Buffer.from(chunk.subarray(ls))); // буфер переиспользуется — копия обязательна
    pos += chunk.length;
    return true;
  }
  if (file.endsWith(".zst")) {
    if (start) throw new Error("Сжатый журнал читается с начала");
    // Не pipeline: выход из чтения раньше конца он отдаёт как AbortError и прячет за ним ошибку самого onLine
    const packed = fs.createReadStream(file);
    const plain = createZstdDecompress();
    packed.on("error", (e) => plain.destroy(e));
    try {
      for await (const chunk of packed.pipe(plain)) if (!consume(chunk)) break;
    } finally {
      packed.destroy();
    }
    return lineAt;
  }
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      if (!bytesRead || !consume(buf.subarray(0, bytesRead))) return lineAt;
    }
  } finally {
    await fh.close();
  }
}

async function parseFrom(rec: SessionRecord, start: number, source: HistorySource, alien?: ReadonlySet<string>): Promise<void> {
  rec.offset = await eachLine(rec.file, start, (line) => source.index(rec, line, alien));
  pruneHours(rec);
}

/** Хвосты message.id по одному. */
function* tails(ids: string): Generator<string> {
  for (let i = 0; i < ids.length; i += ID_TAIL) yield ids.slice(i, i + ID_TAIL);
}

export async function byteAt(file: string, pos: number): Promise<number> {
  const fh = await fsp.open(file, "r");
  try {
    const b = Buffer.alloc(1);
    const { bytesRead } = await fh.read(b, 0, 1, pos);
    return bytesRead ? b[0]! : -1;
  } finally {
    await fh.close();
  }
}

export interface ScanResult {
  /** Все найденные файлы, в том числе занятые. При ошибке обхода нельзя судить об удалении закреплений. */
  present: ReadonlySet<string> | null;
  changed: SessionRecord[];
  removed: string[];
  ms: number;
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const counters = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every(Number.isFinite);

/** Проверяем весь снимок до показа. И список проектов, и первый ответ панели используют поля записи без подстраховки. */
function validRecord(r: SessionRecord, list: HistorySource[]): boolean {
  if (!r || typeof r.id !== "string" || !r.id || typeof r.file !== "string" || typeof r.projectKey !== "string") return false;
  const source = sourceFor(r.file, list);
  if (!source || source.id(path.relative(source.root, r.file)) !== r.id || (source.accept && !source.accept(r))) return false;
  if (r.archived !== undefined && typeof r.archived !== "boolean") return false;
  if (r.program !== undefined && typeof r.program !== "string") return false;
  if (r.messagesOnly !== undefined && typeof r.messagesOnly !== "boolean") return false;
  if (r.workspacesChecked !== undefined && r.workspacesChecked !== true) return false;
  if (r.forkOf !== undefined && typeof r.forkOf !== "string") return false;
  if (r.forkAt !== undefined && (!Number.isSafeInteger(r.forkAt) || r.forkAt <= 0)) return false;
  if (r.inherited != null && ![r.inherited.input, r.inherited.output, r.inherited.cacheRead, r.inherited.cacheWrite].every(Number.isFinite)) return false;
  if (r.turnIds !== undefined && !strings(r.turnIds)) return false;
  if (r.window !== undefined && !Number.isFinite(r.window)) return false;
  if (r.turn !== undefined && (!r.turn || !["working", "waiting", "done", "aborted"].includes(r.turn.state) ||
    !Number.isFinite(r.turn.since) || (r.turn.id !== undefined && typeof r.turn.id !== "string"))) return false;
  if (r.pulses !== undefined && (!Array.isArray(r.pulses) || !r.pulses.every((p) =>
    p && Number.isFinite(p.t) && typeof p.label === "string" && ["tool", "reply", "prompt"].includes(p.k)))) return false;
  return [r.lastMsgId, r.cwd, r.gitBranch, r.version, r.entrypoint, r.customTitle, r.agentName, r.aiTitle, r.summary,
    r.firstPrompt, r.lastPrompt, r.lastReply, r.model].every((v) => v === null || typeof v === "string") &&
    [r.startedAt, r.lastAt, r.costUSD].every((v) => v === null || Number.isFinite(v)) &&
    [r.size, r.mtimeMs, r.offset, r.prompts, r.replies, r.context, r.contextPeak, r.compactions, r.subagents, r.bornMs, r.asked,
      r.tokens?.input, r.tokens?.output, r.tokens?.cacheRead, r.tokens?.cacheWrite].every(Number.isFinite) &&
    Number.isSafeInteger(r.offset) && r.offset >= 0 && typeof r.ids === "string" &&
    [r.days, r.hours, r.models, r.tools].every(counters) &&
    Array.isArray(r.curve) && r.curve.every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)) &&
    (r.copied === null || (strings(r.copied?.of) && Number.isFinite(r.copied.replies) && Number.isFinite(r.copied.until)));
}

export class HistoryIndex {
  records = new Map<string, SessionRecord>(); // ключ — id сессии
  private skipped = new Map<string, string>();
  private dirty = false;
  /** Кэша этой версии не было, и полный проход ещё не прошёл: сверять копии не с чем. */
  private partial = false;
  /** Полный проход сверяет копии: точечное обновление в это время их не трогает. */
  private scans = 0;
  /** Сессии, про которые ещё не решено, копия ли это: разобраны с начала файла и не сверены с остальными. */
  private unsure = new Set<string>();
  /** Ответы исходных сессий у копий, найденных в этой жизни ядра: начало копии может дописываться не за один раз. */
  private alien = new Map<string, ReadonlySet<string>>();
  private chain: Promise<unknown> = Promise.resolve();
  private saveTimer: NodeJS.Timeout | null = null;

  private saving: Promise<void> = Promise.resolve();
  private cacheFile: string;
  readonly sources: HistorySource[];

  /** Для проверок можно подменить набор источников или передать каталог Claude. */
  constructor(cacheFile = path.join(paths.data, `index-v${INDEX_VERSION}.json`), root: string | HistorySource[] = sources) {
    this.cacheFile = cacheFile;
    this.sources = typeof root === "string" ? [claudeHistory(root)] : root;
  }

  async load(): Promise<void> {
    this.partial = true;
    for (const version of [INDEX_VERSION, INDEX_VERSION - 1]) {
      const current = version === INDEX_VERSION;
      const file = this.cacheFile.replace(`-v${INDEX_VERSION}.`, `-v${version}.`);
      if (!current && file === this.cacheFile) break;
      try {
        const raw = JSON.parse(await fsp.readFile(file, "utf8")) as { version: number; records: SessionRecord[]; partial?: boolean; unsure?: string[] };
        if (raw?.version !== version || !Array.isArray(raw.records) ||
          (raw.partial !== undefined && typeof raw.partial !== "boolean") ||
          (raw.unsure !== undefined && !strings(raw.unsure))) continue;
        // Прежний формат без полей сверки: показываем до фонового прохода, mtimeMs 0 заставит прочитать заново.
        const records = current ? raw.records : raw.records.map((r) => ({ ...r, bornMs: 0, ids: "", asked: 0, copied: null, mtimeMs: 0, offset: 0 }));
        if (!records.every((r) => validRecord(r, this.sources))) continue;
        const ids = new Set(records.map((r) => r.id));
        if (ids.size !== records.length) continue;
        const restore = new Map(this.sources.map((s) => [s, s.restore?.()]));
        for (const r of records) {
          const source = sourceFor(r.file, this.sources)!;
          if (restore.get(source)?.(r) === false) {
            this.dirty = true;
            continue;
          }
          if (source.stale?.(r)) r.mtimeMs = r.offset = 0;
          this.records.set(r.id, r);
        }
        this.unsure = new Set(raw.unsure ?? ids);
        this.partial = !current || !!raw.partial || records.some((r) => !r.mtimeMs);
        return;
      } catch {
        // Нет файла или не JSON. Если прошлой версии тоже нет, начнём с пустого индекса.
      }
    }
  }

  /** Что досчитывает первый проход: first — истории ещё не видно, renew — видна прежняя, пока считается новая; null — всё на месте. */
  get building(): "first" | "renew" | null {
    if (!this.partial) return null;
    return [...this.records.values()].some((r) => !r.mtimeMs) ? "renew" : "first";
  }

  /**
   * Отложенная запись: все изменения за delayMs уходят на диск одной записью. Индекс — кэш в несколько мегабайт, который
   * пишется целиком, а живые сессии дописывают транскрипты каждые секунды; раньше это давало запись раз в 15 с и до
   * гигабайта в час на SSD (замер 2026-12-06). Потеря при падении ядра — только время: изменившиеся файлы дочитаются
   * при следующем проходе. Штатная остановка зовёт save() сразу.
   */
  saveLater(delayMs = SAVE_DELAY_MS): void {
    if (this.saveTimer || !this.dirty) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save().catch((e) => console.error("[index] save:", (e as Error).message));
    }, delayMs);
    this.saveTimer.unref();
  }

  /**
   * Записать сейчас, если есть изменения; отложенная запись при этом снимается. Записи идут по одной: у них общий
   * временный файл, а остановка ядра посреди отложенной записи обязана её дождаться.
   */
  save(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const next = this.saving.then(() => this.write());
    this.saving = next.catch(() => undefined);
    return next;
  }

  private async write(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      await fsp.mkdir(path.dirname(this.cacheFile), { recursive: true });
      const tmp = this.cacheFile + ".tmp";
      await fsp.writeFile(tmp, JSON.stringify({ version: INDEX_VERSION, partial: this.partial, unsure: [...this.unsure], records: [...this.records.values()] }));
      await fsp.rename(tmp, this.cacheFile);
    } catch (e) {
      this.dirty = true; // не записалось — изменения остаются за следующей записью
      throw e;
    }
  }

  /** Последовательный доступ: сканирование и точечные обновления не пересекаются. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Обновить одну сессию по файлу. Возвращает запись, если она изменилась. */
  updateFile(file: string, source = sourceFor(file, this.sources) ?? this.sources[0]!): Promise<SessionRecord | null> {
    return this.serial(async () => {
      const rec = await this.refresh(file, source);
      // Идёт полный проход — копии сверит он сам: иначе живая сессия ждала бы чтения всех остальных
      if (!this.partial && !this.scans) for (const c of this.copies()) await this.recount(c.id, c.from);
      return rec && (this.records.get(rec.id) ?? rec);
    });
  }

  /**
   * Копия сессии (продолжение из панели, ветка, копия в десктопе) начинается с тех же ответов, что исходная: message.id и
   * время те же, пометки о копии Claude Code не ставит (сверено на истории 2026-12-25). Без отсева они шли бы в счёт
   * дважды. Копия — та, чей файл моложе; её запись собирается заново без чужих ответов. Исходную удалили (removed) —
   * её ответы снова считает копия. Сверяются только новые записи: чужое начало у копии есть с первых строк. Ответ — кого
   * пересчитать (recount).
   */
  private copies(): { id: string; from: string[] }[] {
    // У явных веток порядок создания файлов не важен: сравниваем с названным родителем.
    // Он может появиться в следующем проходе, а сама ветка — дописаться после шапки.
    const redo: { id: string; from: string[] }[] = [];
    for (const r of this.records.values()) {
      if (!r.forkOf) continue;
      if (r.forkAt) {
        if (!r.inherited && this.records.has(r.forkOf)) redo.push({ id: r.id, from: [r.forkOf] });
        continue;
      }
      if (!r.turnIds?.length) continue;
      const parent = this.records.get(r.forkOf);
      const shared = parent?.turnIds?.includes(r.turnIds[0]!);
      if (!!shared !== !!r.copied) redo.push({ id: r.id, from: shared ? [r.forkOf] : [] });
    }
    const list = [...this.unsure].map((id) => this.records.get(id)).filter((r): r is SessionRecord => !!r?.ids);
    if (!list.length) return redo;
    // Копию выдают её первые ответы. Не один: первый из них у исходной мог не записаться
    const heads = new Map<string, SessionRecord[]>();
    for (const r of list) for (const t of tails(r.ids.slice(0, 3 * ID_TAIL))) heads.set(t, [...(heads.get(t) ?? []), r]);
    const elders = new Map<SessionRecord, Set<string>>();
    for (const other of this.records.values())
      for (const t of tails(other.ids))
        for (const r of heads.get(t) ?? [])
          if (other.bornMs < r.bornMs || (other.bornMs === r.bornMs && other.id < r.id)) elders.set(r, (elders.get(r) ?? new Set()).add(other.id));
    for (const r of list) {
      const from = [...(elders.get(r) ?? [])];
      // Без чужих ответов или уже собрана без них — перечитывать нечего
      if (new Set([...from, ...(r.copied?.of ?? [])]).size === from.length && from.length === (r.copied?.of.length ?? 0)) this.unsure.delete(r.id);
      else redo.push({ id: r.id, from });
    }
    return redo;
  }

  /** Собрать запись копии заново без ответов сессий from; пустой from — исходных больше нет, все ответы её. */
  private async recount(id: string, sources: readonly string[]): Promise<void> {
    const r = this.records.get(id);
    if (!r) return;
    const from = sources.filter((e) => this.records.has(e)); // исходную могли удалить, пока очередь дошла
    const source = sourceFor(r.file, this.sources) ?? this.sources[0]!;
    if (source.safe && !(await source.safe(r.file))) return;
    if (r.forkAt && r.forkOf && source.inherit) {
      const parent = this.records.get(r.forkOf);
      const origin = parent && sourceFor(parent.file, this.sources);
      if (parent && origin?.safe && await origin.safe(parent.file)) {
        await source.inherit(r, parent.file).catch(() => undefined); // занят — повторим при следующей сверке
        if (r.inherited) this.dirty = true;
      }
      return;
    }
    const alien = new Set(from.flatMap((e) => this.records.get(e)!.turnIds ?? [...tails(this.records.get(e)!.ids)]));
    const rec = emptyRecord(r.id, r.file, r.projectKey);
    if (from.length) rec.copied = { of: from, replies: 0, until: 0 };
    try {
      await parseFrom(rec, 0, source, alien);
    } catch (e) {
      // Файл занят: сверит следующий проход
      console.warn(`[index] ${path.basename(r.file)}: ${(e as Error).message}`);
      return;
    }
    Object.assign(rec, { size: r.size, mtimeMs: r.mtimeMs, bornMs: r.bornMs, subagents: r.subagents });
    if (from.length) this.alien.set(id, alien);
    else this.alien.delete(id);
    this.unsure.delete(id);
    this.records.set(id, rec);
    this.dirty = true;
  }

  /** Сессии удалены: их копии снова под вопросом. Зовётся вместе с удалением записи: сохранись индекс между ними, ответы исходной пропали бы из счёта копии насовсем. */
  private forget(removed: readonly string[]): void {
    if (!removed.length) return;
    const gone = new Set(removed);
    for (const id of gone) {
      this.unsure.delete(id);
      this.alien.delete(id);
    }
    for (const r of this.records.values()) if (r.copied?.of.some((id) => gone.has(id))) this.unsure.add(r.id);
  }

  /**
   * Одна сессия бывает в двух папках: её продолжили из другой папки, и Claude Code завёл там файл с тем же id. Запись
   * ведёт более свежий файл — иначе два файла на каждом проходе вытесняли бы друг друга.
   */
  private async refresh(file: string, source: HistorySource, id = source.id(path.relative(source.root, file)) ?? path.basename(file, ".jsonl"), info?: SessionInfo): Promise<SessionRecord | null> {
    const known = this.records.get(id);
    const prev = known?.file === file ? known : undefined;
    if (source.catalog && !info) {
      // Наблюдателю для знакомого журнала достаточно данных индекса, даже если база сейчас занята.
      info = prev ? { cwd: prev.cwd, aiTitle: prev.aiTitle } : (await source.catalog()).get(file);
      if (!info) return null;
    }
    const stat = source.safe && !(await source.safe(file)) ? null : await fsp.stat(file).catch(() => null);
    if (!stat) {
      if (prev && this.records.delete(id)) {
        this.forget([id]);
        this.dirty = true;
      }
      return null;
    }

    if (known && !prev && fs.existsSync(known.file)) {
      if (file === known.file + ".zst" || (known.file !== file + ".zst" && known.mtimeMs >= stat.mtimeMs)) return null;
    }
    if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
      if (!info || (info.cwd === prev.cwd && info.aiTitle === prev.aiTitle)) return null;
      this.dirty = true;
      return Object.assign(prev, info);
    }
    let rec: SessionRecord;
    if (prev && !file.endsWith(".zst") && stat.size > prev.size && prev.offset > 0 && (await byteAt(file, prev.offset - 1)) === NL) {
      // Дописали в конец — дочитываем. На копии: запись индекса посреди чтения не должна застать счёт впереди места
      rec = structuredClone(prev);
      if (info) Object.assign(rec, info);
      const parent = rec.forkOf && rec.copied ? this.records.get(rec.forkOf) : undefined;
      await parseFrom(rec, rec.offset, source, parent ? new Set(parent.turnIds) : this.alien.get(id));
    } else {
      rec = emptyRecord(id, file, path.basename(path.dirname(file)));
      if (info) Object.assign(rec, info);
      await parseFrom(rec, 0, source);
      if (source.accept && !source.accept(rec)) {
        this.skipped.set(file, stat.size + ":" + stat.mtimeMs);
        if (prev && this.records.delete(id)) this.dirty = true;
        return null;
      }
      this.skipped.delete(file);
      if (source.countSubagents) this.unsure.add(id);
      rec.bornMs = stat.birthtimeMs;
    }
    rec.size = stat.size;
    rec.mtimeMs = stat.mtimeMs;
    rec.subagents = await source.countSubagents?.(rec) ?? 0;
    this.records.set(id, rec);
    this.dirty = true;
    return rec;
  }

  /** Транскрипты на диске, свежие первыми; записи пропавших уходят. */
  private async list() {
    // Если один каталог недоступен, сохраняем его записи до успешного обхода.
    const unavailable = new Set<HistorySource>();
    let files = (await Promise.all(this.sources.map(async (source) => {
      try {
        return await sourceFiles(source);
      } catch (e) {
        unavailable.add(source);
        console.warn("[index] каталог истории недоступен:", (e as NodeJS.ErrnoException).code ?? (e as Error).name);
        return [];
      }
    }))).flat();
    // Свежие файлы первыми: панель быстрее показывает то, что важно сейчас, а из двух файлов сессии остаётся свежий
    files.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
    // При сжатии и восстановлении на диске ненадолго есть обе формы. Как Codex, предпочитаем обычную.
    const plain = new Set(files.map((f) => f.file));
    const seen = new Set<string>();
    files = files.filter((f) => {
      if (f.file.endsWith(".zst") && plain.has(f.file.slice(0, -4))) return false;
      const id = f.id;
      return !seen.has(id) && !!seen.add(id);
    });
    if (unavailable.size) {
      for (const r of this.records.values()) {
        const source = sourceFor(r.file, this.sources);
        if (source && unavailable.has(source)) seen.add(r.id);
      }
    }
    const removed = [...this.records.keys()].filter((id) => !seen.has(id));
    for (const id of removed) this.records.delete(id);
    this.forget(removed);
    if (removed.length) this.dirty = true;
    return { files, removed, present: unavailable.size ? null : seen };
  }

  /**
   * Полный проход: stat всех основных транскриптов, разбор новых и изменившихся. Очередь держит по одному файлу, поэтому
   * живые сессии обновляются и посреди долгой пересборки.
   */
  async scan(onProgress?: (done: number, total: number) => void): Promise<ScanResult> {
    this.scans++;
    try {
      return await this.scanFiles(onProgress);
    } finally {
      this.scans--;
    }
  }

  private async scanFiles(onProgress?: (done: number, total: number) => void): Promise<ScanResult> {
    const t0 = performance.now();
    const { files, removed, present } = await this.serial(() => this.list());
    onProgress?.(0, files.length);
    const changed = new Set<string>();
    const stale = new Set(files.filter(({ id }) => this.records.get(id)?.mtimeMs === 0).map((f) => f.file));
    const rebuild = this.partial || files.some(({ id, file }) => !this.records.has(id) && !this.skipped.has(file));
    let keptAt = t0;
    // Прежняя запись старой сессии уже на экране, спешить некуда: половина времени — остальной машине
    const rest = async (since: number, mtimeMs: number) => {
      if (Date.now() - mtimeMs > REST_AFTER_MS) await new Promise((r) => setTimeout(r, Math.min(2000, performance.now() - since)));
    };
    const keep = async () => {
      if (!rebuild || performance.now() - keptAt < KEEP_MS) return;
      await this.save().catch((e) => console.error("[index] save:", (e as Error).message));
      keptAt = performance.now();
    };
    let done = 0;
    for (const { file, st, source, id, info } of files) {
      const was = this.records.get(id);
      if (this.skipped.get(file) !== st.size + ":" + st.mtimeMs && (was?.file !== file || was.size !== st.size || was.mtimeMs !== st.mtimeMs ||
          (info && (info.cwd !== was.cwd || info.aiTitle !== was.aiTitle)))) {
        const at = performance.now();
        try {
          if (await this.serial(() => this.refresh(file, source, id, info))) changed.add(id);
          else if (was && !this.records.has(id)) removed.push(id);
        } catch (e) {
          // Занятый файл дочитает следующий проход; прерванный проход потерял бы события об остальных
          console.warn(`[index] ${path.basename(file)}: ${(e as Error).message}`);
        }
        if (stale.has(file)) await rest(at, st.mtimeMs);
        await keep();
      }
      done++;
      if (onProgress && done % 25 === 0) onProgress(done, files.length);
    }
    const redo = await this.serial(async () => {
      this.dirty ||= this.partial;
      this.partial = false;
      return this.copies();
    });
    for (const { id, from } of redo) {
      const at = performance.now();
      await this.serial(() => this.recount(id, from));
      changed.add(id);
      if (stale.size) await rest(at, this.records.get(id)?.mtimeMs ?? 0);
      await keep();
    }
    onProgress?.(files.length, files.length);
    return { present, changed: [...changed].flatMap((id) => this.records.get(id) ?? []), removed, ms: Math.round(performance.now() - t0) };
  }
}

/** Заголовок сессии: имя, данное человеком, затем имя из десктопа, затем сгенерированное, затем первый промпт. */
export function sessionTitle(r: SessionRecord): { title: string; source: "custom" | "agent" | "ai" | "summary" | "prompt" | "none" } {
  if (r.program && r.aiTitle) return { title: r.program + " · " + r.aiTitle, source: "ai" };
  if (r.program) return { title: r.program + (r.archived ? " · в архиве · " : " · ") + (r.firstPrompt?.slice(0, 120) || "Без названия"), source: r.firstPrompt ? "prompt" : "none" };
  if (r.customTitle) return { title: r.customTitle, source: "custom" };
  if (r.agentName) return { title: r.agentName, source: "agent" };
  if (r.aiTitle) return { title: r.aiTitle, source: "ai" };
  if (r.summary) return { title: r.summary, source: "summary" };
  if (r.firstPrompt) return { title: r.firstPrompt.slice(0, 120), source: "prompt" };
  return { title: "Без названия", source: "none" };
}
