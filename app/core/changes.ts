// Журнал правок исполнителя: байты файла прямо перед правкой и сразу после неё. Из ленты и транскрипта вернуть файл нельзя
// (там начало диффа, под маской), git знает только коммит, а не то, что лежало в файле минуту назад. Поэтому «до» снимает
// само ядро в перехвате перед инструментом: он один у Claude Code, Codex и Antigravity.
//
// Правка файла — цепочка отрезков «до → после». Между шагами файл мог поменять кто-то другой: его правка переносится и на
// «до», и тогда в отличиях остаётся только работа исполнителя; не перенеслась (те же строки) — начинается новый отрезок.
// Показ и возврат — core/changes-desk.ts, правила — docs/boundaries/panel.md, «Разбор изменений».
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DamagedFile, keepBroken, readJson, writeAtomic } from "./files.ts";
import { placeProblem, rootsOf } from "./change-place.ts";
import type { Op, Outcome } from "./change-write.ts";
import type { ChangeKind } from "./changes-types.ts";
import { gitBase, gitSince, type GitBase, type GitChange } from "./git-changes.ts";
import { alike, carry } from "./line-carry.ts";
import { insideDir, placeKey } from "./paths.ts";
import { rightsOf } from "./roles.ts";
import type { Run } from "./runner.ts";

export const CHANGES = {
  /** Файл больше этого целиком не хранится: правка видна, возврата нет. */
  file: 8 * 1024 * 1024,
  /** Прежние и новые виды файлов одного запуска вместе. */
  run: 300 * 1024 * 1024,
  /** Все журналы вместе: сверх этого уходят самые старые. */
  total: 2 * 1024 ** 3,
  /** Сколько журнал правок лежит после последней правки. */
  keepMs: 30 * 86400e3,
} as const;

/** Вид файла: null — файла нет. lost — байты не сохранены (слишком велик), есть только отпечаток. */
export type Ref = { sha: string; size: number; lost?: true } | null;
export interface Part {
  before: Ref;
  after: Ref;
  /** Конца правки ядро не видело (субагент Codex, оборванный ход): в «после» могли попасть чужие строки, возврата нет. */
  loose?: true;
}
export interface FileRec {
  path: string;
  key: string;
  from?: string;
  /** Настоящий путь прежнего имени, как key у нынешнего. */
  fromKey?: string;
  parts: Part[];
}
export interface ReturnRec {
  id: string;
  at: number;
  label: string;
  files: { path: string; key: string; was: Ref; now: Ref }[];
  /** Запись файла в журнале до возврата и после: отмена возвращает прежнюю. */
  was: FileRec;
  now: FileRec;
  /** Остальные файлы одной операции возврата к реплике. */
  batch?: { was: FileRec; now: FileRec }[];
  undone?: number;
  /** Возврат прервался, и вот чем кончилось (core/change-write.ts). У half и changed список правок остался прежним. */
  ended?: Outcome;
}
/** Файл, который исполнитель правил, а ядро не читает: секреты, ссылка, место вне папки работы. */
export interface Closed {
  path: string;
  key: string;
  kind: ChangeKind;
  why: string;
}
export interface Saved {
  v: 1;
  files: FileRec[];
  returns: ReturnRec[];
  /** Позиции начала ходов в последовательности точных снимков. Байты общие с разбором правок. */
  points?: Record<string, number>;
  edits?: (Part & { key: string; sub?: true; operation?: string; closed?: Closed })[];
  /** Изменилось за время ходов мимо инструментов правки (core/git-changes.ts). */
  others: GitChange[];
  othersMore?: number;
  /** Папка запуска под git: изменения командами видны. */
  git?: boolean;
  closed?: Closed[];
  /** Чем кончился возврат, который оборвало выключение ядра. */
  resumed?: string;
}

const EDITS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "CodexDeleteFile"]);
const ID = /^[\w-]{1,100}$/;
export const same = (a: Ref, b: Ref) => (a?.sha ?? null) === (b?.sha ?? null);
export const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
export const changed = (f: FileRec) => f.from !== undefined ? !same(f.parts.at(-1)!.after, null) : f.parts.some((p) => !same(p.before, p.after));

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Текст в UTF-8 (BOM остаётся в тексте и вернётся при записи); иначе null: такой файл — только целиком. */
export function textOf(bytes: Buffer): string | null {
  try {
    const t = utf8.decode(bytes);
    return t.includes("\0") ? null : t;
  } catch {
    return null;
  }
}

/** Перенести отличие «from → to» на содержимое now (null — файла нет); undefined — не ложится. */
export function carryBody(now: Buffer | null, from: Buffer | null, to: Buffer | null): Buffer | null | undefined {
  const eq = (a: Buffer | null, b: Buffer | null) => (a && b ? a.equals(b) : a === b);
  if (eq(now, from)) return to;
  if (eq(now, to)) return now;
  const texts = [now, from, to].map((b) => b && textOf(b));
  if (texts.some((t) => t === null)) return undefined;
  const out = carry(texts[0]!, texts[1]!, texts[2]!);
  return out === null ? undefined : Buffer.from(out, "utf8");
}

export const refOf = (b: Buffer | null): Ref => b && { sha: sha(b), size: b.length };

/** Файл на диске: байты и вид. undefined — на этом месте папка. */
export function onDisk(file: string): { ref: Ref; bytes: Buffer | null } | undefined {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  if (!st) return { ref: null, bytes: null };
  if (!st.isFile()) return undefined;
  if (st.size > CHANGES.file) return { ref: { sha: `big-${st.size}-${st.mtimeMs}`, size: st.size, lost: true }, bytes: null };
  const bytes = fs.readFileSync(file);
  return { ref: { sha: sha(bytes), size: bytes.length }, bytes };
}

interface Pending {
  sub?: true;
  path: string;
  key: string;
  ref: Ref;
  bytes: Buffer | null;
  /** Файл не читается: видно только, что он сменился (размер и время). */
  closed?: { why: string; sign: string };
}

const signOf = (file: string) => {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  return st ? `${st.size}-${st.mtimeMs}` : "";
};

/** Правки пишет исполнитель и ручная сессия; разведка и приёмка только читают. */
const tracks = (r: Run) => r.kind === "worker" && (r.role === null || rightsOf(r.role) !== "inspect");

export class Changes {
  private readonly writing = new Set<string>();

  reserved(cwd: string) {
    if (!this.writing.size) return false;
    const here = placeKey(cwd);
    return [...this.writing].some(root => insideDir(root, here) || insideDir(here, root));
  }

  reserve(roots: readonly string[]) {
    if (roots.some(root => this.reserved(root))) return null;
    const keys = roots.map(placeKey);
    for (const key of keys) this.writing.add(key);
    return () => { for (const key of keys) this.writing.delete(key); };
  }

  point(id: string, uuid: string) {
    this.quiet(() => {
      const s = this.open(id);
      (s.points ??= {})[uuid] = s.edits?.length ?? 0;
      this.save(id, s);
    });
  }

  private readonly dir: string;
  private readonly cache = new Map<string, Saved>();
  private readonly pending = new Map<string, Map<string, Pending[]>>();
  /** Идущие ходы: состояние папки в начале хода. */
  private readonly turns = new Map<string, Promise<GitBase | null>>();
  /** Подсчёт изменений папки после конца хода: показ его дожидается. */
  private readonly tails = new Map<string, Promise<void>>();
  /** Сколько занимает журнал запуска и когда он менялся: считается один раз, дальше — счётчиком. */
  private readonly used = new Map<string, { files: number; index: number; at: number }>();
  /** Все папки журнала посчитаны (sweep): до этого общий потолок не проверяется. */
  private counted = false;
  private readonly cap: { run: number; total: number };

  constructor(dir: string, cap: { run: number; total: number } = CHANGES) {
    this.dir = dir;
    this.cap = cap;
  }

  private file = (id: string) => path.join(this.dir, id, "index.json");
  private opFile = (id: string) => path.join(this.dir, id, "op.json");

  load(id: string): Saved | null {
    if (!ID.test(id)) return null;
    const known = this.cache.get(id);
    if (known) return known;
    const raw = readJson(this.file(id)) as Saved | null;
    if (!raw) return null;
    if (raw.v !== 1 || !Array.isArray(raw.files) || !Array.isArray(raw.returns)) throw new DamagedFile("Журнал правок этого запуска повреждён");
    this.cache.set(id, { ...raw, others: raw.others ?? [] });
    return this.cache.get(id)!;
  }

  /** Журнал для записи: повреждённый откладывается копией, а не затирается. */
  private open(id: string): Saved {
    try {
      const s = this.load(id);
      if (s) return s;
    } catch (e) {
      if (!(e instanceof DamagedFile)) throw e;
      keepBroken(this.file(id));
    }
    const s: Saved = { v: 1, files: [], returns: [], others: [] };
    this.cache.set(id, s);
    return s;
  }

  save(id: string, s: Saved) {
    const text = JSON.stringify(s);
    writeAtomic(this.file(id), text);
    this.cache.set(id, s);
    Object.assign(this.usage(id), { index: Buffer.byteLength(text), at: Date.now() });
  }

  // ---------- незавершённый возврат (core/change-write.ts) ----------

  op(id: string): Op | null {
    return ID.test(id) ? (readJson(this.opFile(id)) as Op | null) : null;
  }
  saveOp = (id: string, op: Op) => writeAtomic(this.opFile(id), JSON.stringify(op));
  clearOp = (id: string) => fs.rmSync(this.opFile(id), { force: true });
  /** Запуски, у которых возврат оборван. */
  ops = (): string[] => (fs.existsSync(this.dir) ? fs.readdirSync(this.dir).filter((id) => ID.test(id) && fs.existsSync(this.opFile(id))) : []);

  // ---------- место на диске ----------

  private usage(id: string) {
    let u = this.used.get(id);
    if (!u) {
      const dir = path.join(this.dir, id, "files");
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).reduce((n, f) => n + (fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.size ?? 0), 0) : 0;
      const st = fs.statSync(this.file(id), { throwIfNoEntry: false });
      this.used.set(id, (u = { files, index: st?.size ?? 0, at: st?.mtimeMs ?? Date.now() }));
    }
    return u;
  }

  /** Журнал, который сейчас нельзя убрать: запуск работает, считает папку или возврат не закончен. */
  private held = (id: string) => this.turns.has(id) || this.tails.has(id) || fs.existsSync(this.opFile(id));

  private remove(id: string) {
    this.cache.delete(id);
    this.used.delete(id);
    fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
  }

  /** Освободить место под need байт: самые старые журналы уходят первыми. false — убирать больше нечего. */
  private fit(need: number, keep?: string): boolean {
    if (!this.counted) return true;
    let total = [...this.used.values()].reduce((n, u) => n + u.files + u.index, 0);
    if (total + need <= this.cap.total) return true;
    for (const [id, u] of [...this.used].sort((a, b) => a[1].at - b[1].at)) {
      if (id === keep || this.held(id)) continue;
      this.remove(id);
      total -= u.files + u.index;
      if (total + need <= this.cap.total) return true;
    }
    return false;
  }

  /** Сохранить вид файла. Сверх предела запуска остаётся отпечаток: правка видна, вернуть её нельзя. */
  put(id: string, ref: Ref, bytes: Buffer | null): Ref {
    if (!ref || ref.lost || !bytes) return ref;
    const dir = path.join(this.dir, id, "files");
    const file = path.join(dir, ref.sha);
    if (fs.existsSync(file)) return ref;
    const usage = this.usage(id);
    if (usage.files + bytes.length > this.cap.run || !this.fit(bytes.length, id)) return { ...ref, lost: true };
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, bytes, { flush: true });
    fs.renameSync(tmp, file);
    usage.files += bytes.length;
    return ref;
  }

  /** Байты сохранённого вида; null — не сохранён или испорчен на диске. */
  bytes(id: string, ref: Ref): Buffer | null {
    if (!ref || ref.lost) return null;
    try {
      const b = fs.readFileSync(path.join(this.dir, id, "files", ref.sha));
      return sha(b) === ref.sha ? b : null;
    } catch {
      return null;
    }
  }

  /** То же для сохранённых видов: результат сразу кладётся в журнал. */
  carryRef(id: string, now: Ref, from: Ref, to: Ref): Ref | undefined {
    if (same(now, from)) return to;
    const list = [now, from, to].map((r) => ({ r, b: this.bytes(id, r) }));
    if (list.some(({ r, b }) => r && !b)) return undefined;
    const out = carryBody(list[0]!.b, list[1]!.b, list[2]!.b);
    if (out === undefined) return undefined;
    const ref = this.put(id, refOf(out), out);
    return ref?.lost ? undefined : ref;
  }

  // ---------- запись по ходу работы ----------

  /**
   * Перед правкой: запомнить файл как он есть. Второй вызов с тем же id (карточку разрешили) снимает заново: пока карточка
   * ждала, файл мог поправить владелец. Сбой журнала правку не держит.
   */
  before(r: Run, callId: string, name: string, input: Record<string, unknown>, sub = false) {
    const raw = input.file_path ?? input.notebook_path;
    if (!EDITS.has(name) || typeof raw !== "string" || !raw || !callId || !tracks(r)) return;
    this.quiet(() => {
      const file = path.resolve(r.cwd, raw);
      const bad = placeProblem(file, rootsOf(r.cwd));
      const key = placeKey(file);
      const calls = this.pending.get(r.id) ?? new Map<string, Pending[]>();
      this.pending.set(r.id, calls);
      const id = callId.replace(/#\d+$/, "");
      // Ответа на прошлую правку того же файла ядро не видело: нынешний вид — её «после» вместе со всем чужим
      for (const [other, list] of [...calls]) if (other !== id && list.some((p) => p.key === key)) this.after(r, other, false);
      const now = bad ? { ref: null, bytes: null, closed: { why: bad.why, sign: signOf(file) } } : onDisk(file);
      const prior = calls.get(id) ?? [];
      if (now) calls.set(id, [...prior.filter(p => p.key !== key), { path: file, key, ...now,
        ...(sub || prior.some(p => p.key === key && p.sub) ? { sub: true as const } : {}) }]);
    });
  }

  /** Правка не состоялась: ядро или владелец отказали. */
  drop(r: Run, callId: string) {
    this.pending.get(r.id)?.delete(callId.replace(/#\d+$/, ""));
  }

  /**
   * Инструмент ответил: что стало с файлами. Ответ-ошибка тоже сверяется — файл мог измениться наполовину. exact: false —
   * самого ответа не было, правка закрывается задним числом.
   */
  after(r: Run, callId: string, exact = true) {
    const calls = this.pending.get(r.id);
    const list = calls?.get(callId.replace(/#\d+$/, ""));
    if (!list) return;
    calls!.delete(callId.replace(/#\d+$/, ""));
    this.quiet(() => {
      const roots = rootsOf(r.cwd);
      const shut = list.flatMap((p): Closed[] => {
        const sign = signOf(p.path);
        // Пока инструмент работал, файл мог стать ссылкой: читать его уже нельзя
        const why = p.closed?.why ?? placeProblem(p.path, roots, p.key)?.why;
        if (!why || p.closed?.sign === sign) return [];
        const was = p.closed ? !!p.closed.sign : !!p.ref;
        return [{ path: p.path, key: p.key, kind: !was ? "create" : sign ? "modify" : "delete", why }];
      });
      const done = list.flatMap((p) => {
        if (p.closed || shut.some((x) => x.key === p.key)) return [];
        const now = onDisk(p.path);
        if (!now) return [];
        if (!same(now.ref, p.ref)) return [{ p, now }];
        if (exact && !now.ref?.lost) r.review?.changes.unchanged(callId, p.key);
        return [];
      });
      if (!done.length && !shut.length) return;
      const s = this.open(r.id);
      for (const x of shut) s.closed = [...(s.closed ?? []).filter((c) => c.key !== x.key), { ...x, kind: s.closed?.some((c) => c.key === x.key && c.kind === "create") && x.kind === "modify" ? "create" : x.kind }];
    if (s.points) for (const closed of shut)
      (s.edits ??= []).push({ key: closed.key, before: null, after: null, closed });
      for (const { p, now } of done) this.record(r.id, s, p, this.put(r.id, p.ref, p.bytes), this.put(r.id, now.ref, now.bytes), !exact);
      // Перенос одним вызовом (Move to у Codex): удалённый и созданный файл с похожим содержимым — одно переименование
      for (const gone of done.filter((x) => !x.now.ref)) {
        const text = gone.p.bytes && textOf(gone.p.bytes);
        const to = done.find((x) => !x.p.ref && x.now.ref && (x.now.ref.sha === gone.p.ref?.sha || (typeof text === "string" && x.now.bytes && alike(text, textOf(x.now.bytes) ?? "") >= 0.5)));
        if (to) this.moved(s, gone.p.key, to.p.key);
      }
      this.save(r.id, s);
    });
  }

  private record(id: string, s: Saved, p: Pending, was: Ref, now: Ref, loose: boolean) {
    const rec = s.files.find((f) => f.key === p.key);
    const part: Part = { before: was, after: now, ...(loose ? { loose: true } : {}) };
    if (s.points) (s.edits ??= []).push({ ...part, key: p.key, ...(p.sub ? { sub: true } : {}) });
    if (!rec) return void s.files.push({ path: p.path, key: p.key, parts: [part] });
    const last = rec.parts.at(-1)!;
    // Неточный отрезок стоит отдельно: соседние точные остаются возвратными
    if (loose || last.loose) return void rec.parts.push(part);
    if (!same(last.after, was)) {
      const before = this.carryRef(id, last.before, last.after, was);
      if (before === undefined) return void rec.parts.push(part);
      last.before = before;
    }
    last.after = now;
  }

  private moved(s: Saved, fromKey: string, toKey: string) {
    const from = s.files.find((f) => f.key === fromKey)!;
    const to = s.files.find((f) => f.key === toKey)!;
    if (to.parts.length > 1 || to.parts[0]!.before) return;
    s.files = s.files.filter((f) => f !== from);
    // Файл, который исполнитель сам создал и перенёс, для владельца просто новый
    const origin = from.from ? { from: from.from, fromKey: from.fromKey } : from.parts[0]!.before ? { from: from.path, fromKey: from.key } : {};
    const last = from.parts.at(-1)!;
    to.parts = [...from.parts.slice(0, -1), { ...to.parts[0]!, ...(last.loose ? { loose: true } : {}), before: last.before }];
    Object.assign(to, origin);
  }

  /** Состояние запуска сменилось: начало хода запоминает папку, конец — собирает, что изменилось мимо инструментов. */
  turn(r: Run) {
    if (!tracks(r) || r.isActive === this.turns.has(r.id)) return;
    if (r.isActive) return void this.turns.set(r.id, gitBase(r.cwd).catch(() => null));
    const base = this.turns.get(r.id)!;
    this.turns.delete(r.id);
    for (const id of [...(this.pending.get(r.id)?.keys() ?? [])]) this.after(r, id, false);
    this.pending.delete(r.id);
    r.review?.changes.clearUnchanged();
    const tail = this.sweepFolder(r, base).catch((e: Error) => console.warn("[changes] изменения папки:", e.message));
    this.tails.set(r.id, tail);
    void tail.then(() => this.tails.get(r.id) === tail && this.tails.delete(r.id));
  }

  private async sweepFolder(r: Run, started: Promise<GitBase | null>) {
    const base = await started;
    if (!base) {
      const s = this.load(r.id);
      if (s && s.git !== false) this.save(r.id, { ...s, git: false });
      return;
    }
    const known = this.load(r.id);
    const own = new Set([...(known?.files ?? []), ...(known?.closed ?? [])].map((f) => f.key));
    // Показывает git только папку запуска: соседние рабочие копии — не его
    const got = await gitSince(r.cwd, base, (rel) => own.has(placeKey(path.join(r.cwd, rel))), (rel) => placeProblem(path.join(r.cwd, rel), [r.cwd])?.why ?? null);
    const s = this.load(r.id);
    if (!got.files.length && !s) return;
    const next = s ?? this.open(r.id);
    const fresh = new Set(got.files.map((f) => f.path));
    next.others = [...next.others.filter((f) => !fresh.has(f.path)), ...got.files];
    next.othersMore = got.more || undefined;
    next.git = true;
    this.save(r.id, next);
  }

  settled = (id: string) => this.tails.get(id) ?? Promise.resolve();

  /** Правил ли запуск этот файл: рядом с работающим исполнителем возврат закрыт. */
  touched = (id: string, key: string): boolean => {
    try {
      return !!this.load(id)?.files.some((f) => f.key === key);
    } catch {
      return false;
    }
  };

  private quiet(fn: () => void) {
    try {
      fn();
    } catch (e) {
      console.warn("[changes] журнал правок:", (e as Error).message);
    }
  }

  /** Убрать журналы, где правок не было дольше срока, и посчитать место. Долгое — по одному файлу, ядро не держится. */
  async sweep(now = Date.now()) {
    for (const id of fs.existsSync(this.dir) ? fs.readdirSync(this.dir) : []) {
      const dir = path.join(this.dir, id);
      const st = fs.statSync(this.file(id), { throwIfNoEntry: false }) ?? fs.statSync(dir, { throwIfNoEntry: false });
      if (!st) continue;
      if (now - st.mtimeMs >= CHANGES.keepMs && !this.held(id)) {
        this.remove(id);
        continue;
      }
      if (this.used.has(id)) continue;
      let files = 0;
      for (const f of await fs.promises.readdir(path.join(dir, "files")).catch(() => [])) files += (await fs.promises.stat(path.join(dir, "files", f)).catch(() => null))?.size ?? 0;
      // Пока считали, запуск мог записать своё: тогда его счёт уже точный
      if (!this.used.has(id) && fs.existsSync(dir)) this.used.set(id, { files, index: st.size, at: st.mtimeMs });
    }
    this.counted = true;
    this.fit(0);
  }
}
