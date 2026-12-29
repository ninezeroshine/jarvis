// Разбор изменений: что сделал исполнитель, что случится при возврате и сам возврат. Журнал правок ведёт core/changes.ts.
//
// Возврат никогда не пишет «до» поверх файла: отличие исполнителя снимается с нынешнего содержимого (core/line-carry.ts).
// Не снимается однозначно — отказ словами, файл не тронут. Подтверждение владельца действует только на показанное ему
// состояние (stamp), сама запись — core/change-write.ts. Прерванный возврат ядро не доводит, а говорит, чем он кончился.
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { placeProblem, rootsOf } from "./change-place.ts";
import { apply, look, outcomeOf, stage, stepsOf, sweepSteps, type Op, type Outcome, type State } from "./change-write.ts";
import { carryBody, changed, onDisk, refOf, same, textOf, type Changes, type FileRec, type Ref, type ReturnRec, type Saved } from "./changes.ts";
import type { ChangesView, FileChange, HunkLine, HunkView, ReturnPreview } from "./changes-types.ts";
import { fail } from "./errors.ts";
import { carry, eolOf, hunks, linesNow, parseUnified, split, without, type Hunk } from "./line-carry.ts";
import { insideDir, placeKey } from "./paths.ts";
import { redact } from "./redact.ts";
import { rightsOf } from "./roles.ts";
import type { Run } from "./runner.ts";
import { noPoint, rewindPlan } from "./rewind.ts";

/** Строк в показанном фрагменте и длина строки: сжатый файл в одну строку на полмегабайта панель не удержит. */
const SHOW = { lines: 600, line: 2000 } as const;

const WHY = {
  lost: "Прежний вид этого файла ядро не сохранило: он слишком большой.",
  gone: "Файла уже нет на этом месте: после правки его удалили или переименовали.",
  back: "Файл снова появился после удаления: возврат стёр бы его новое содержимое.",
  grown: "Файл создал исполнитель, а потом его дописали: возврат удалил бы и эти правки.",
  binary: "Двоичный файл поменяли после исполнителя: возврат стёр бы новую версию.",
  lines: "Эти строки или соседние поменяли позже, и место уже не узнать однозначно: возврат мог бы затереть свежую правку.",
  loose: "Ядро не видело, когда эта правка закончилась (так бывает у субагентов Codex и при обрыве хода): сюда могли попасть и чужие строки.",
  whole: "Часть строк поменяли позже: файл целиком не вернуть. Остальные фрагменты возвращаются по одному.",
  eol: "В файле сменились только переводы строк, и потом его правили: вернуть их отдельно нельзя.",
  other: "Файл изменила команда или кто-то ещё, а не инструмент правки: прежнего вида у ядра нет.",
  mixed: "Файл был изменён ещё до этой работы: показано всё отличие от последнего коммита. Прежнего вида у ядра нет.",
  old: "Прежнего вида у ядра нет: правка сделана до того, как ядро начало его запоминать, или журнал правок уже убран (срок 30 дней, а при нехватке места раньше).",
} as const;

interface Host {
  changes: Changes;
  get: (id: string) => Run;
  runs: () => Iterable<Run>;
}
interface Body {
  /** Почему файл на диске не читается и не пишется: ссылка, чужое место, секрет. disk тогда пуст. */
  bad?: string;
  /** undefined — на месте файла папка. */
  disk: ReturnType<typeof onDisk>;
  /** Нынешний текст; null — файла нет или это не текст. */
  now: string | null;
  /** Виды по отрезкам: null — файла не было, undefined — байты не сохранились. texts — нет у нетекстовых. */
  parts: { before: Buffer | null | undefined; after: Buffer | null | undefined; texts: { before: string; after: string; hunks: Hunk[] } | null }[];
}
interface Plan {
  label: string;
  what?: string;
  files: { path: string; key: string; was: Buffer | null; now: Buffer | null }[];
  /** Запись журнала после возврата и новые виды файла, которые она называет. */
  next: FileRec;
  keep: Buffer[];
}

const idOf = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/** Строки для экрана и цитаты замечания: похожее на ключи скрыто. Правило видит весь фрагмент — значение бывает и строкой ниже имени. */
function veil(lines: readonly HunkLine[]): HunkLine[] {
  const raw = lines.map((l) => cut(l.text, SHOW.line * 2));
  const all = redact(raw.join("\n")).split("\n");
  const safe = all.length === raw.length ? all : raw.map(redact);
  return lines.map((l, i) => ({ ...l, text: cut(safe[i]!, SHOW.line) }));
}

const shown = (id: string, h: Pick<Hunk, "lines">, extra: { why?: string } = {}): HunkView => ({
  id, lines: veil(h.lines.slice(0, SHOW.lines)), ...(h.lines.length > SHOW.lines ? { cut: h.lines.length - SHOW.lines } : {}), ...extra,
});
const tally = (list: { lines: { op: string }[] }[], op: string) => list.reduce((n, h) => n + h.lines.filter((l) => l.op === op).length, 0);
const span = (nums: (number | undefined)[]) => {
  const has = nums.filter((n): n is number => n !== undefined);
  if (!has.length) return "";
  const [a, b] = [Math.min(...has), Math.max(...has)];
  return a === b ? `строка ${a}` : `строки ${a}–${b}`;
};

export class ChangesDesk {
  private readonly d: Host;
  constructor(d: Host) {
    this.d = d;
  }

  // ---------- кто мешает ----------

  /** Почему возвращать сейчас нельзя: запуск работает или файл лежит в папке другого, который пишет. */
  private busy(r: Run, files: readonly string[]): string | null {
    if (r.job && r.job.data.phase !== "finished") return "Долгая работа может продолжиться. Для возврата файлов дождись её завершения или останови её.";
    if (r.isActive) return "Исполнитель ещё работает. Дождись конца хода или прерви его: возврат под его руками испортил бы файл.";
    if (r.status === "queued") return "Исполнитель стоит в очереди и скоро продолжит. Верни правки после его хода.";
    if (r.hasBackground) return "Дождись завершения фоновой команды или останови её.";
    if (r.action?.busy) return "Дождись завершения запроса к программе.";
    const keys = files.map(placeKey);
    for (const o of this.d.runs()) {
      if (o === r || o.kind !== "worker" || !((o.job && o.job.data.phase !== "finished") || o.isActive || o.hasBackground || o.status === "queued" || (o.status === "idle" && o.openSurvey()))) continue;
      if (o.mode === "plan" || (o.role !== null && rightsOf(o.role) === "inspect")) continue;
      const place = placeKey(o.cwd);
      if (!keys.some((k) => insideDir(k, place) || insideDir(place, k) || this.d.changes.touched(o.id, k))) continue;
      if (o.job?.data.phase === "paused") return `Долгая работа «${o.title}» на паузе. Продолжи или останови её перед возвратом файлов.`;
      return `В этой папке сейчас работает другой исполнитель — «${o.title}». Верни правки, когда он закончит.`;
    }
    return null;
  }

  // ---------- показ ----------

  private saved(id: string): Saved | null {
    try {
      return this.d.changes.load(id);
    } catch (e) {
      throw fail(`${(e as Error).message}. Лента запуска цела, правки видны в ней по шагам.`, 409);
    }
  }

  private name = (r: Run, file: string) => (insideDir(file, r.cwd) ? path.relative(r.cwd, file).replaceAll("\\", "/") : file);

  count(id: string): { files: number } {
    const r = this.d.get(id);
    const s = this.saved(id);
    return { files: (s?.files.filter(changed).length ?? 0) + (s?.others.length ?? 0) + this.unread(r, s).length };
  }

  async view(id: string): Promise<ChangesView> {
    const r = this.d.get(id);
    await this.d.changes.settled(id);
    const stuck = this.resume(r);
    const s = this.saved(id);
    const mine = (s?.files ?? []).filter(changed);
    const closed = this.busy(r, mine.length ? mine.map((f) => f.path) : [r.cwd]) ?? stuck;
    const notes: string[] = s?.resumed ? [s.resumed] : [];
    if (s?.git === false) notes.push("Папка не под git: если исполнитель менял файлы командами, здесь этого не видно.");
    if (s?.othersMore) notes.push(`Ещё ${s.othersMore} изменённых мимо инструмента правки файлов не показаны.`);
    return {
      files: [
        ...mine.map((f) => this.fileView(r, f)),
        ...(s?.others ?? []).map((o): FileChange => {
          const list = parseUnified(o.text ?? "");
          const full = path.join(r.cwd, o.path);
          return {
            id: idOf(`other:${o.path}`), path: o.path, full, ...(o.from ? { from: o.from } : {}), kind: o.kind, ...(o.closed ? { hidden: true as const } : o.text === undefined ? { binary: true as const } : {}),
            add: tally(list, "+"), del: tally(list, "-"), hunks: list.map((h, i) => shown(`o${i}`, h)), why: o.closed ?? (o.mixed ? WHY.mixed : WHY.other), notes: [],
          };
        }),
        ...this.unread(r, s),
      ],
      returns: (s?.returns ?? []).filter((x) => !x.undone).reverse().map(({ id: rid, at, label, ended }) => ({ id: rid, at, label, ...(ended === "half" || ended === "changed" ? { ended } : {}) })),
      ...(closed ? { closed } : {}),
      notes,
    };
  }

  /**
   * Правки без снимков: работа прежней сборки, убранный журнал, файл, который ядро не читает. Начало диффа есть в ленте; у
   * файлов с ключами не показывается и оно.
   */
  private unread(r: Run, s: Saved | null): FileChange[] {
    const known = new Set(s?.files.flatMap((f) => f.fromKey ? [f.key, f.fromKey] : [f.key]));
    for (const o of s?.others ?? []) {
      known.add(placeKey(path.join(r.cwd, o.path)));
      if (o.from) known.add(placeKey(path.join(r.cwd, o.from)));
    }
    const out = new Map<string, FileChange>();
    const roots = rootsOf(r.cwd);
    const blank = (full: string, kind: FileChange["kind"], why: string): FileChange => ({ id: idOf(`old:${full}`), path: this.name(r, full), full, kind, hidden: true, add: 0, del: 0, hunks: [], why, notes: [] });
    for (const c of s?.closed ?? []) if (!known.has(c.key)) out.set(c.path, blank(c.path, c.kind, c.why));
    // Снимка нет: общий для панели и приёмщика запасной дифф переживает обрезку ленты.
    const extra = new Set<string>();
    for (const part of r.review?.changes.snapshot().parts ?? []) {
      const full = part.moved ?? part.file;
      const key = placeKey(full);
      if (known.has(key) || known.has(placeKey(part.file))) continue;
      extra.add(key);
      extra.add(placeKey(part.file));
      const bad = placeProblem(full, roots);
      const from = part.moved ? placeProblem(part.file, roots) : null;
      const f = out.get(full) ?? blank(full, part.moved ? "rename" : "modify", bad?.why ?? WHY.old);
      out.set(full, f);
      if (bad?.secret || from?.secret || s?.closed?.some(c => c.key === key)) continue;
      if (part.step) f.step = part.step;
      if (part.moved) f.from = this.name(r, part.file);
      delete f.hidden;
      const list = parseUnified(part.body);
      const n = f.hunks.length;
      f.hunks.push(...list.map((h, i) => shown(`s${n + i}`, h)));
      f.add += tally(list, "+");
      f.del += tally(list, "-");
    }
    for (const it of r.items) {
      if (it.k !== "tool" || !it.diff || it.status !== "ok" || (!it.file && (known.size || extra.size))) continue;
      const text = it.diff.text ?? "";
      const parts = text.startsWith("=== ") ? text.split(/^=== /m).slice(1).map((t) => ({ file: t.slice(0, t.indexOf("\n")), body: t.slice(t.indexOf("\n") + 1) })) : [{ file: it.file ?? it.target, body: text }];
      for (const p of parts) {
        const full = path.resolve(r.cwd, p.file);
        const key = placeKey(full);
        if (known.has(key) || extra.has(key)) continue;
        const bad = placeProblem(full, roots);
        const f: FileChange = out.get(full) ?? blank(full, "modify", bad?.why ?? WHY.old);
        out.set(full, f);
        if (bad?.secret) continue;
        delete f.hidden;
        const list = parseUnified(p.body);
        f.hunks.push(...list.map((h, i) => shown(`s${f.hunks.length + i}`, h)));
        f.add += parts.length > 1 ? tally(list, "+") : it.diff.add;
        f.del += parts.length > 1 ? tally(list, "-") : it.diff.del;
        if (it.diff.cut) f.step = it.id;
      }
    }
    return [...out.values()];
  }

  /** Файл, его сохранённые виды и нынешнее содержимое — один раз на показ или возврат. */
  private body(r: Run, f: FileRec): Body {
    const read = (x: Ref) => (x ? (this.d.changes.bytes(r.id, x) ?? undefined) : null);
    const text = (b: Buffer | null | undefined) => (b === undefined ? null : b === null ? "" : textOf(b));
    const roots = rootsOf(r.cwd);
    const bad = (placeProblem(f.path, roots, f.key) ?? (f.from ? placeProblem(f.from, roots, f.fromKey) : null))?.why;
    const disk = bad ? undefined : onDisk(f.path);
    return {
      ...(bad ? { bad } : {}), disk, now: disk?.bytes ? textOf(disk.bytes) : null,
      parts: f.parts.map((p) => {
        const [before, after] = [read(p.before), read(p.after)];
        const [a, b] = [text(before), text(after)];
        return { before, after, texts: a === null || b === null ? null : { before: a, after: b, hunks: hunks(a, b) } };
      }),
    };
  }

  private fileView(r: Run, f: FileRec): FileChange {
    const first = f.parts[0]!.before;
    const last = f.parts.at(-1)!.after;
    const kind: FileChange["kind"] = f.from ? "rename" : !last ? "delete" : !first ? "create" : "modify";
    const x = this.body(r, f);
    const list: HunkView[] = [];
    const notes: string[] = [];
    for (const [n, { texts: t }] of x.parts.entries()) {
      if (!t) continue;
      const [was, is] = [eolOf(split(t.before)), eolOf(split(t.after))];
      if (was && is && was !== is) notes.push(`Переводы строк сменились: было ${was === "\n" ? "LF" : "CRLF"}, стало ${is === "\n" ? "LF" : "CRLF"}.`);
      else if (!t.hunks.length && t.before !== t.after) notes.push("Строки те же, отличаются только переводы строк.");
      // Номера — по файлу, каким он лежит сейчас: исчезнувшая строка остаётся без номера
      const at = !x.disk || x.disk.ref?.lost ? null : x.now === null ? [] : linesNow(t.after, x.now);
      for (const [i, raw] of t.hunks.entries()) {
        const h = at ? { lines: raw.lines.map((l) => (l.op === "-" ? l : { ...l, at: at[l.now! - 1] ?? null })) } : raw;
        const id = `${n}.${i}`;
        // Новый и удалённый файл — одно целое: его возвращают кнопкой файла
        const plan = kind === "create" || kind === "delete" ? null : this.plan(r, f, x, id);
        list.push(shown(id, h, plan && "why" in plan ? { why: plan.why } : {}));
        if (list.at(-1)!.lines.some((l, k) => l.text !== cut(h.lines[k]!.text, SHOW.line))) notes.push("Похожее на ключи скрыто: в самом файле значения прежние.");
      }
    }
    if (x.disk && !same(x.disk.ref, last)) notes.push(x.disk.ref ? "После исполнителя файл меняли ещё раз." : "Файла уже нет на этом месте.");
    const whole = this.plan(r, f, x);
    return {
      id: idOf(f.key), path: this.name(r, f.path), full: f.path, ...(f.from ? { from: this.name(r, f.from) } : {}), kind, ...(x.parts.every((p) => !p.texts) ? { binary: true as const } : {}),
      add: tally(list, "+"), del: tally(list, "-"), hunks: list, ...("why" in whole ? { why: whole.why } : {}), notes: [...new Set(notes)],
    };
  }

  // ---------- возврат ----------

  /** Два запроса: показ и подтверждение. После последнего await проверки и запись синхронны. */
  async rewind(id: string, item: string, stamp?: string) {
    const { changes } = this.d;
    const r = this.d.get(id);
    const msg = r.items.find(i => i.id === item);
    if (msg?.k !== "user" || msg.longService || !msg.uuid || msg.miss || !r.view().can?.includes("rewindFiles")) throw fail(noPoint, 409);
    const uuid = msg.uuid;
    const check = () => {
      const why = this.busy(r, [r.cwd]);
      if (why) throw fail(why, 409);
      if (r.isAlive && r.status !== "idle") throw fail("Дождись завершения хода.", 409);
      if (this.saved(id)?.points?.[uuid] === undefined) throw fail(noPoint, 409);
    };
    check();
    const roots = rootsOf(r.cwd);
    const unlock = changes.reserve(roots);
    if (!unlock) throw fail("В папке уже идёт возврат файлов.", 409);
    try {
      await changes.settled(id);
      const stuck = this.resume(r);
      if (stuck) throw fail(stuck, 409);
      check();
      const session = r.sessionId;
      // Сон и восстановление с диска не требуют ни процесса, ни сообщения модели.
      let paths: string[] | undefined;
      if (r.isAlive && r.fileCheckpoints !== false) {
        const preview = await r.live(q => q.rewindFiles?.(uuid, { dryRun: true }));
        if ("no" in preview) throw fail(preview.no, 409);
        if (!preview.ok.canRewind) throw fail(noPoint, 409);
        if (preview.ok.skippedForFailedBackup) throw fail("Claude не сохранил все файлы. Открой «Изменения».", 409);
        paths = preview.ok.filesChanged ?? [];
      }
      check();
      const currentRoots = rootsOf(r.cwd);
      if (session !== r.sessionId || currentRoots.length !== roots.length || currentRoots.some(root => !roots.includes(root)))
        throw fail("Запуск или папки изменились. Проверь список заново.", 409);
      const plan = rewindPlan(r, this.saved(id)!, changes, uuid, roots, paths);
      const { rec, rows } = plan;
      const why = this.busy(r, rec?.files.map(f => f.path) ?? []);
      if (why) throw fail(why, 409);
      if (stamp === undefined) return { rows, stamp: plan.stamp, journalOnly: !paths };
      if (!stamp || stamp !== plan.stamp || !rec) throw fail("После просмотра файлы или разговор изменились. Проверь список заново.", 409);
      const op: Op = { v: 1, kind: "return", rec, steps: stepsOf(rec.files) };
      let issue: string | undefined;
      try {
        this.carryOut(r, op);
      } catch (e) {
        issue = (e as Error).message;
      }
      const states = look(op.steps, roots);
      const saved = this.saved(id)?.returns.find(x => x.id === rec.id && !x.undone);
      let i = 0;
      return { rows: rows.map(row => row.skip ? row : { ...row, result: states[i++]!.at }), issue, undo: saved?.id };
    } finally { unlock(); }
  }

  /** Что получится, если вернуть файл целиком или фрагмент hunk; why — почему нельзя. На диск ничего не пишется. */
  private plan(r: Run, f: FileRec, x: Body, hunk?: string): Plan | { why: string } {
    if (x.bad) return { why: x.bad };
    const { disk } = x;
    if (!disk) return { why: "На этом месте теперь папка." };
    if (disk.ref?.lost || x.parts.some((p) => p.before === undefined || p.after === undefined)) return { why: WHY.lost };
    const name = this.name(r, f.path);
    if (hunk !== undefined) return planHunk(f, x, hunk, name);

    if (f.parts.some((p) => p.loose)) return { why: WHY.loose };
    const last = f.parts.at(-1)!.after;
    const target = f.parts[0]!.before;
    if (last && !disk.ref) return { why: WHY.gone };
    if (!last && disk.ref) return { why: WHY.back };
    if (!target && !same(disk.ref, last)) return { why: WHY.grown };
    // Снимается отрезок за отрезком с конца: чужая правка между ними остаётся
    let now = disk.bytes;
    for (const p of [...x.parts].reverse()) {
      const next = carryBody(now, p.after!, p.before!);
      if (next === undefined) {
        if ((disk.bytes && x.now === null) || x.parts.some((q) => !q.texts)) return { why: WHY.binary };
        return { why: x.parts.every((q) => !q.texts!.hunks.length) ? WHY.eol : WHY.whole };
      }
      now = next;
    }
    const next: FileRec = { ...f, parts: f.parts.map((p) => ({ before: p.before, after: p.before })) };
    if (f.from) {
      const back = this.name(r, f.from);
      if (onDisk(f.from)?.ref !== null) return { why: `Прежнее имя ${back} уже занято другим файлом.` };
      // На новом месте файла больше нет: запись остаётся только ради отмены
      next.parts = [{ before: target, after: null }];
      return { label: `${name} → ${back}`, what: `Файл получит прежнее имя: ${back}.`, files: [{ path: f.from, key: f.fromKey!, was: null, now }, { path: f.path, key: f.key, was: disk.bytes, now: null }], next, keep: [] };
    }
    const what = !now ? "Файл будет удалён: до исполнителя его не было." : !disk.ref ? "Файл появится снова, каким был до удаления." : textOf(now) === null ? "Файл заменится прежней версией." : undefined;
    return { label: `${name}, файл целиком`, ...(what ? { what } : {}), files: [{ path: f.path, key: f.key, was: disk.bytes, now }], next, keep: [] };
  }

  private find(id: string, file: string): { r: Run; s: Saved; f: FileRec } {
    const r = this.d.get(id);
    const s = this.saved(id);
    const f = s?.files.find((x) => idOf(x.key) === file && changed(x));
    if (!s || !f) throw fail("Этой правки в списке уже нет: он обновился. Посмотри его ещё раз.", 409);
    return { r, s, f };
  }

  private stamp = (f: FileRec, p: Plan, hunk?: string) => createHash("sha256").update(JSON.stringify([f.parts, hunk ?? null, p.files.map((x) => [x.path, refOf(x.was), refOf(x.now)])])).digest("hex");

  private ready(id: string, file: string, hunk?: string) {
    if (this.d.changes.reserved(this.d.get(id).cwd)) throw fail("В папке идёт возврат файлов.", 409);
    const stuck = this.resume(this.d.get(id));
    if (stuck) throw fail(stuck, 409);
    const x = this.find(id, file);
    const why = this.busy(x.r, [x.f.path, ...(x.f.from ? [x.f.from] : [])]);
    if (why) throw fail(why, 409);
    const plan = this.plan(x.r, x.f, this.body(x.r, x.f), hunk);
    if ("why" in plan) throw fail(plan.why, 409);
    return { ...x, plan, stamp: this.stamp(x.f, plan, hunk) };
  }

  /** Показать, что именно изменится на диске: нынешний файл против того, каким он станет. */
  preview(id: string, file: string, hunk?: string): ReturnPreview {
    const { plan, stamp } = this.ready(id, file, hunk);
    // У переименования два файла: владелец видит содержимое старого против нового, а не удаление и создание
    const was = plan.files.find((x) => x.was)?.was ?? null;
    const now = plan.files.find((x) => x.now)?.now ?? null;
    const [a, b] = [was ? textOf(was) : "", now ? textOf(now) : ""];
    const list = a === null || b === null ? [] : hunks(a, b);
    return { stamp, label: plan.label, ...(plan.what ? { what: plan.what } : {}), hunks: list.map((h, i) => shown(`p${i}`, h)) };
  }

  giveBack(id: string, file: string, hunk: string | undefined, stamp: string): ReturnRec {
    const { r, f, plan, stamp: now } = this.ready(id, file, hunk);
    if (stamp !== now) throw fail("Файл за это время изменился. Посмотри ещё раз, что вернётся.", 409);
    const { changes } = this.d;
    const keep = (b: Buffer | null): Ref => changes.put(id, refOf(b), b);
    const files = plan.files.map((x) => ({ path: x.path, key: x.key, was: keep(x.was), now: keep(x.now) }));
    if ([...files.flatMap((x) => [x.was, x.now]), ...plan.keep.map(keep)].some((x) => x?.lost)) throw fail("Журнал правок этого запуска заполнен: отменить возврат было бы нечем, поэтому он не сделан.", 409);
    const rec: ReturnRec = { id: randomUUID(), at: Date.now(), label: plan.label, files, was: structuredClone(f), now: plan.next };
    this.carryOut(r, { v: 1, kind: "return", rec, steps: stepsOf(files) });
    return rec;
  }

  /** Отменить возврат: вернуть правку исполнителя на место, не трогая того, что поменяли после возврата. */
  undo(id: string, ret: string): ReturnRec {
    const r = this.d.get(id);
    if (this.d.changes.reserved(r.cwd)) throw fail("В папке идёт возврат файлов.", 409);
    const stuck = this.resume(r);
    if (stuck) throw fail(stuck, 409);
    const rec = this.saved(id)?.returns.find((x) => x.id === ret && !x.undone);
    if (!rec) throw fail("Этот возврат уже отменён.", 409);
    const why = this.busy(r, rec.files.map((f) => f.path));
    if (why) throw fail(why, 409);
    const { changes } = this.d;
    const roots = rootsOf(r.cwd);
    const files = rec.files.map((f) => {
      const name = this.name(r, f.path);
      const bad = placeProblem(f.path, roots, f.key);
      if (bad) throw fail(`${name}: ${bad.why} Возврат не отменён.`, 409);
      const disk = onDisk(f.path);
      if (!disk) throw fail(`${name}: на этом месте теперь папка. Возврат не отменён.`, 409);
      const [now, was] = [changes.bytes(id, f.now), changes.bytes(id, f.was)];
      const to = (f.now && !now) || (f.was && !was) || disk.ref?.lost ? undefined : carryBody(disk.bytes, now, was);
      if (to === undefined) throw fail(`${name}: после возврата это место снова поменяли. Отмена затёрла бы свежую правку, поэтому файл не тронут.`, 409);
      return { path: f.path, key: f.key, was: changes.put(id, disk.ref, disk.bytes), now: changes.put(id, refOf(to), to) };
    });
    if (files.some((f) => f.was?.lost || f.now?.lost)) throw fail("Журнал правок этого запуска заполнен: прежний вид файла сохранить негде, поэтому возврат не отменён.", 409);
    this.carryOut(r, { v: 1, kind: "undo", rec, steps: stepsOf(files) });
    return rec;
  }

  // ---------- запись ----------

  /** Операция: запись о ней → временные файлы → замена → журнал правок. Чем кончилась оборванная, скажет resume. */
  private carryOut(r: Run, op: Op) {
    const { changes } = this.d;
    const roots = rootsOf(r.cwd);
    let made = 0;
    const states = () => op.steps.map((s, i): State => ({ path: s.path, at: i < made ? "made" : "kept" }));
    try {
      changes.saveOp(r.id, op);
      for (const s of op.steps) stage(s, changes.bytes(r.id, s.now), roots);
      for (const s of op.steps) {
        apply(s, roots);
        made++;
      }
    } catch (e) {
      const actual = op.rec.batch ? look(op.steps, roots) : states();
      const half = made || op.rec.batch ? this.ending(r, op, actual) : undefined;
      this.finish(r, op, actual, half);
      // У отказов ядра code — число (ответ панели), у сбоя диска — слово
      const raw: unknown = (e as NodeJS.ErrnoException).code;
      const code = typeof raw === "string" ? raw : "";
      const what = code ? `Файл не записался (${code}): его, похоже, держит другая программа.` : (e as Error).message;
      throw fail(`${what} ${half ?? (code ? "Ничего не изменилось, попробуй ещё раз." : "")}`.trim(), 409);
    }
    if (!this.finish(r, op, states())) throw fail("Файл записан, а журнал правок — нет: проверь место на диске и открой эту страницу ещё раз.", 409);
  }

  /** Чем кончилась прерванная операция — словами для владельца. */
  private ending(r: Run, op: Op, states: readonly State[]): string {
    const back = op.kind === "return";
    const each = states.map((s) => `${this.name(r, s.path)} — ${{ made: "записан", kept: "не тронут", changed: "изменён позже" }[s.at]}`).join("; ");
    if (op.rec.batch) return `${back ? "Возврат" : "Отмена возврата"} к реплике прервались. ${each}.`;
    const what = {
      done: back ? "файл возвращён" : "правка снова на месте",
      none: "файл не тронут",
      changed: "файл изменён позже, проверь его сам",
      half: `из двух файлов записан один (${each}). ${back ? "Сделанное снимет «Отменить возврат»" : "Повтори отмену"}`,
    }[outcomeOf(states)];
    return `${back ? "Возврат" : "Отмена возврата"} «${op.rec.label}» ${back ? "прервался" : "прервалась"}: ${what}.`;
  }

  /** Записать исход и убрать за собой. said — операция прервалась. false — журнал не записался, запись об операции остаётся. */
  private finish(r: Run, op: Op, states: readonly State[], said?: string): boolean {
    try {
      sweepSteps(op.steps, rootsOf(r.cwd));
      const out = outcomeOf(states);
      if (said || out === "done") this.commit(r, op, out, said, states);
      this.d.changes.clearOp(r.id);
      return true;
    } catch (e) {
      console.warn("[changes] возврат не закончен:", (e as Error).message);
      return false;
    }
  }

  /** Исход — в журнал правок и исполнителю. Повторный вызов с той же операцией ничего не меняет. */
  private commit(r: Run, op: Op, out: Outcome, said?: string, states: readonly State[] = []) {
    const { changes } = this.d;
    const { rec } = op;
    const s = structuredClone(this.saved(r.id));
    if (!s) return;
    delete s.resumed;
    if (said) s.resumed = said;
    const made = new Set(states.filter(x => x.at === "made").map(x => x.path));
    // Только подтверждённые записи, с фактическими байтами шага (отмена могла перенести правку).
    const operation = op.kind + ":" + rec.id;
    const written = op.steps.filter(step => made.has(step.path) &&
      !s.edits?.some(e => e.operation === operation && e.key === step.key));
    if (s.points) for (const step of written)
      (s.edits ??= []).push({ key: step.key, before: step.was, after: step.now, operation });
    if (rec.batch) {
      const pairs = [rec, ...rec.batch].filter(x => made.has(x.was.path));
      const back = op.kind === "return";
      const old = s.returns.find(x => x.id === rec.id);
      if (back && !old && pairs.length) {
        const [first, ...batch] = pairs;
        s.returns = [...s.returns, { ...rec, was: first!.was, now: first!.now, batch, files: rec.files.filter(x => made.has(x.path)), ended: out }].slice(-100);
      } else if (!back && old && !old.undone) {
        const left = [old, ...(old.batch ?? [])].filter(p => !made.has(p.was.path));
        if (!left.length) old.undone = Date.now();
        else {
          old.was = left[0]!.was;
          old.now = left[0]!.now;
          old.batch = left.slice(1);
          old.files = old.files.filter(x => !made.has(x.path));
        }
      }
      for (const pair of pairs) {
        const current = s.files.find(f => f.key === pair.was.key);
        const expected = back ? pair.was : pair.now;
        if (current && JSON.stringify(current.parts) === JSON.stringify(expected.parts))
          current.parts = structuredClone((back ? pair.now : pair.was).parts);
      }
      changes.save(r.id, s);
      if (written.length) {
        const marker = `Возврат к реплике [${rec.id}]`;
        const pending = r.carry.findIndex(line => line.startsWith(marker));
        const names = written.map(step => this.name(r, step.path)).join(", ");
        if (back) r.carry.push(`${marker}. Владелец вернул файлы: ${names}. Перечитай их с диска. Не восстанавливай изменения без просьбы.`);
        else if (pending >= 0 && old?.undone) r.carry.splice(pending, 1);
        else r.carry.push(`Владелец отменил возврат к реплике [${rec.id}]: ${names}. Перечитай эти файлы с диска.`);
      }
      if (said || written.length) r.note(said ?? (back ? "Файлы возвращены к реплике." : "Возврат файлов отменён."));
      return;
    }
    const old = s.returns.find((x) => x.id === rec.id);
    const again = op.kind === "return" ? old : !old || old.undone;
    if (op.kind === "return" && !old) {
      // Несостоявшийся возврат отменять нечем: он остаётся в журнале, но не в списке
      s.returns = [...s.returns, { ...rec, ...(said ? { ended: out } : {}), ...(out === "none" ? { undone: Date.now() } : {}) }].slice(-100);
      if (out === "done") s.files = s.files.map((x) => (x.key === rec.was.key ? rec.now : x));
    }
    if (op.kind === "return" || again || out !== "done") {
      changes.save(r.id, s);
      if (said) r.note(said);
      if (again || out === "none") return;
      r.carry.push(out === "done" ? told(rec) : `${said} Перечитай эти файлы перед следующей правкой.`);
      if (!said) r.note(`Владелец вернул к прежнему виду: ${rec.label}.`);
      return;
    }
    old!.undone = Date.now();
    const cur = s.files.find((x) => x.key === rec.now.key);
    // Возврат, прервавшийся на половине, списка правок не менял
    if (cur && (!old!.ended || old!.ended === "done")) {
      if (JSON.stringify(cur.parts) === JSON.stringify(rec.now.parts)) s.files = s.files.map((x) => (x === cur ? rec.was : x));
      else {
        // Поверх возврата уже что-то сделано: правка возвращается в список отдельным отрезком
        const [i, was] = [rec.was.parts.findIndex((p, k) => !same(p.after, rec.now.parts[k]?.after ?? null)), rec.was.parts];
        const last = cur.parts.at(-1)!;
        const after = i < 0 ? undefined : changes.carryRef(r.id, last.after, rec.now.parts[i]?.after ?? null, was[i]!.after);
        if (after !== undefined) last.after = after;
      }
    }
    changes.save(r.id, s);
    // Исполнитель о возврате ещё не слышал — незачем и об отмене
    const unheard = r.carry.lastIndexOf(told(rec));
    if (unheard >= 0) r.carry.splice(unheard, 1);
    else r.carry.push(`Владелец отменил возврат: ${rec.label}. Правка снова на месте.`);
    r.note(said ?? `Владелец отменил возврат: ${rec.label}.`);
  }

  /** Записать, чем кончилась операция, которую оборвало выключение ядра. Файлы проекта только читаются. Ответ — почему пока не вышло. */
  private resume(r: Run): string | null {
    const { changes } = this.d;
    let op: Op | null;
    try {
      op = changes.op(r.id);
    } catch (e) {
      return `Запись о незаконченном возврате не читается (${(e as Error).message}). Файлы проверь сам, прежний вид цел в журнале правок.`;
    }
    if (!op) return null;
    try {
      const states = look(op.steps, rootsOf(r.cwd));
      if (this.finish(r, op, states, this.ending(r, op, states))) return null;
    } catch (e) {
      console.warn("[changes] прерванный возврат:", (e as Error).message);
    }
    return "Прошлый возврат прервался, и посмотреть, чем он кончился, пока не вышло: файл держит другая программа или на диске нет места. Обнови страницу чуть позже.";
  }

  /** На старте ядра, пока ни один исполнитель не работает. */
  resumeAll() {
    for (const id of this.d.changes.ops()) {
      try {
        this.resume(this.d.get(id));
      } catch (e) {
        console.warn("[changes] незаконченный возврат:", (e as Error).message);
      }
    }
  }
}

/** Что исполнитель узнаёт о возврате — вместе со следующим сообщением: сам возврат модель не будит. */
const told = (rec: ReturnRec) => `Владелец вернул к прежнему виду: ${rec.label}. Не восстанавливай эту правку без его просьбы и перечитай файл перед следующей.`;

function planHunk(f: FileRec, x: Body, hunk: string, name: string): Plan | { why: string } {
  const [n, i] = hunk.split(".").map(Number);
  const part = f.parts[n ?? -1];
  const t = x.parts[n ?? -1]?.texts;
  const h = t?.hunks[i ?? -1];
  if (!part || !t || !h) throw fail("Такого фрагмента уже нет: список обновился. Посмотри его ещё раз.", 409);
  if (part.loose) return { why: WHY.loose };
  if (!part.before || !part.after) return { why: "Этот файл возвращается только целиком." };
  if (!x.disk?.ref) return { why: WHY.gone };
  if (x.now === null) return { why: WHY.binary };
  const undone = without(t.before, t.after, h.edits);
  // Снятое отличие проходит через отрезки, которые были после него, и ложится на нынешний файл
  let from = t.after;
  let to: string | null = undone;
  for (const at of [...x.parts.slice(n! + 1).flatMap((p) => (p.texts ? [p.texts.before, p.texts.after] : [])), x.now]) {
    to = carry(at, from, to);
    if (to === null) return { why: WHY.lines };
    from = at;
  }
  const where = span(h.lines.filter((l) => l.op === "+").map((l) => l.now)) || span(h.lines.filter((l) => l.op === "-").map((l) => l.old));
  const body = Buffer.from(undone, "utf8");
  return {
    label: `${name}, ${where}`, files: [{ path: f.path, key: f.key, was: x.disk.bytes, now: Buffer.from(to, "utf8") }],
    next: { ...f, parts: f.parts.map((p, k) => (k === n ? { before: p.before, after: refOf(body) } : p)) }, keep: [body],
  };
}
