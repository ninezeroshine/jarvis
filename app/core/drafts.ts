// Черновики правок от консультанта. Консультант возвращает список правок данными и файлов не касается; здесь —
// всё детерминированное вокруг этого списка: проверка пути, применение правок к содержимому копии проекта,
// дифф для владельца, пометки опасных файлов, хранение черновика и запись в настоящий проект по клику владельца.
//
// Черновик хранит для каждого файла текст «до» (каким его видел консультант в копии) и «после». Запись в проект —
// всё или ничего: каждый затронутый файл должен совпадать с «до» знак в знак, иначе не пишется ни один файл.
// Так работа владельца, сделанная после снимка, молча не затирается, и git для применения не нужен.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { diff as listDiff } from "node:util";
import { fail } from "./errors.ts";
import { writeAtomic } from "./files.ts";
import { AGENTS_NAMES, RESERVED_NAME, insideDir } from "./paths.ts";
import { secretName } from "./secrets.ts";
import { CLOSED_DIRS } from "./snapshot.ts";

export const DRAFT = {
  /** Правок в одном ответе консультанта и файлов в одном черновике. */
  edits: 200,
  files: 40,
  /** Знаков в одном файле (до и после) и во всех файлах «после» вместе. */
  fileChars: 400_000,
  totalChars: 1_500_000,
  path: 240,
  summary: 2000,
  /** Сколько черновик лежит в папке данных ядра. */
  keepMs: 30 * 86400e3,
} as const;

/** Одна правка, как её возвращает консультант. Поля проверяет ядро: это данные от модели. */
export interface DraftEdit {
  path: string;
  action: string;
  find?: string;
  replace?: string;
  content?: string;
}

/** Файл черновика: null — файла нет (до — «создать», после — «удалить»). */
export interface DraftFile {
  path: string;
  before: string | null;
  after: string | null;
}

/**
 * Путь правки: только относительный, внутри проекта, через «/». Отказ: абсолютный путь и путь с диском или
 * сетевым именем, «..» и «.», знаки, запрещённые в именах Windows (двоеточие — это ещё и поток файла), звено
 * с точкой или пробелом на конце (Windows их отбрасывает: «.git.» — это .git), короткое имя вида GIT~1,
 * имена устройств, закрытые папки (.git, .claude, node_modules и остальные из копии) и файлы секретов.
 * Новое правило — только с примером в core/check.ts в обе стороны.
 */
export function editPath(raw: unknown): { path: string } | { problem: string } {
  if (typeof raw !== "string" || !raw.trim()) return { problem: "путь пустой" };
  const p = raw.trim().replaceAll("\\", "/");
  const shown = `«${p.slice(0, 80)}»`;
  if (p.length > DRAFT.path) return { problem: `путь длиннее ${DRAFT.path} знаков` };
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(p)) return { problem: "в пути управляющий знак" };
  if (p.startsWith("/") || p.startsWith("~") || /^[a-z]:/i.test(p)) return { problem: `${shown} — не путь от корня проекта: нужен относительный, без диска и начального слэша` };
  const parts = p.split("/");
  for (const s of parts) {
    if (!s || s === "." || s === "..") return { problem: `в пути ${shown} есть пустое звено, «.» или «..»` };
    if (/[<>:"|?*]/.test(s)) return { problem: `в пути ${shown} знак, запрещённый в именах файлов Windows` };
    if (/[. ]$/.test(s)) return { problem: `в пути ${shown} звено кончается точкой или пробелом` };
    if (/~\d/.test(s)) return { problem: `в пути ${shown} короткое имя Windows (~1): назови файл полным именем` };
    if (RESERVED_NAME.test(s)) return { problem: `в пути ${shown} имя устройства Windows` };
    if (CLOSED_DIRS.has(s.toLowerCase())) return { problem: `${shown} лежит в закрытой папке «${s}»: служебные и сборочные папки черновик не трогает` };
  }
  if (secretName(parts.at(-1)!)) return { problem: `${shown} — файл секретов: такие файлы черновик не создаёт и не правит` };
  return { path: parts.join("/") };
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Текст файла, если это текст в UTF-8; иначе null. Знак BOM остаётся частью текста и вернётся при записи. */
function readText(file: string): string | null {
  try {
    const text = utf8.decode(fs.readFileSync(file));
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

function count(text: string, piece: string): number {
  let n = 0;
  for (let i = text.indexOf(piece); i !== -1; i = text.indexOf(piece, i + piece.length)) n++;
  return n;
}

const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");

/**
 * Применить правки консультанта к содержимому копии проекта и получить для каждого затронутого файла «до» и «после».
 * Набор целиком или никак: первая же правка, которая не ложится, — отказ со словами, что поправить. Сама копия
 * при этом не меняется: она одноразовая, а результат — данные черновика.
 */
export function buildDraft(copyDir: string, edits: unknown): { files: DraftFile[] } | { problem: string } {
  if (!Array.isArray(edits) || !edits.length) return { problem: "список правок пуст" };
  if (edits.length > DRAFT.edits) return { problem: `правок ${edits.length}, а в одном черновике их до ${DRAFT.edits}: раздели задачу` };
  const state = new Map<string, DraftFile>();
  for (const [i, raw] of edits.entries()) {
    const e = (raw && typeof raw === "object" ? raw : {}) as Partial<DraftEdit>;
    const n = `Правка ${i + 1}`;
    const checked = editPath(e.path);
    if ("problem" in checked) return { problem: `${n}: ${checked.problem}.` };
    const rel = checked.path;
    let f = state.get(rel.toLowerCase());
    if (!f) {
      const full = path.join(copyDir, ...rel.split("/"));
      let st: fs.Stats | null = null;
      try {
        st = fs.lstatSync(full);
      } catch {
        // файла в копии нет
      }
      let before: string | null = null;
      if (st) {
        if (!st.isFile()) return { problem: `${n}: ${rel} в проекте — папка, а не файл.` };
        before = readText(full);
        if (before === null) return { problem: `${n}: ${rel} — не текст в UTF-8, такие файлы черновик не правит.` };
        if (before.length > DRAFT.fileChars) return { problem: `${n}: в ${rel} больше ${DRAFT.fileChars} знаков, такой файл черновик не правит.` };
      }
      f = { path: rel, before, after: before };
      state.set(rel.toLowerCase(), f);
    }
    if (e.action === "replace") {
      if (f.after === null) return { problem: `${n}: файла ${rel} в копии проекта нет — заменять нечего. Файлы секретов, служебные папки и закрытое .gitignore в копию не попадают.` };
      if (typeof e.find !== "string" || !e.find || typeof e.replace !== "string") return { problem: `${n}: у замены в ${rel} нужны find (непустой фрагмент файла) и replace.` };
      // Файл с переводами строк Windows, а модель вернула фрагмент с обычными: ищем и пишем в переводах самого файла
      const windows = f.after.includes("\r\n") && !/(^|[^\r])\n/.test(f.after);
      let find = e.find;
      if (windows && count(f.after, find) === 0) find = crlf(find);
      const found = count(f.after, find);
      const head = JSON.stringify(e.find.slice(0, 80));
      if (found === 0) return { problem: `${n}: в ${rel} нет фрагмента find (начало: ${head}). Фрагмент должен совпадать с текстом файла знак в знак.` };
      if (found > 1) return { problem: `${n}: фрагмент find встречается в ${rel} ${found} раза (начало: ${head}). Расширь его соседними строками, чтобы он был один.` };
      const at = f.after.indexOf(find);
      f.after = f.after.slice(0, at) + (windows ? crlf(e.replace) : e.replace) + f.after.slice(at + find.length);
    } else if (e.action === "create") {
      if (f.after !== null) return { problem: `${n}: файл ${rel} уже есть — его нельзя создать, только заменить фрагмент (replace).` };
      if (typeof e.content !== "string") return { problem: `${n}: у создания ${rel} нужен content — весь текст файла.` };
      f.after = e.content;
    } else if (e.action === "delete") {
      if (f.after === null) return { problem: `${n}: файла ${rel} в копии проекта нет — удалять нечего.` };
      f.after = null;
    } else return { problem: `${n}: действие «${String(e.action).slice(0, 20)}» неизвестно. Есть replace, create и delete.` };
    if (f.after !== null && f.after.length > DRAFT.fileChars) return { problem: `${n}: ${rel} после правки больше ${DRAFT.fileChars} знаков.` };
  }
  const files = [...state.values()].filter((f) => f.before !== f.after);
  if (!files.length) return { problem: "правки ничего не меняют: текст файлов после них тот же" };
  if (files.length > DRAFT.files) return { problem: `правки задевают ${files.length} файлов, а в одном черновике их до ${DRAFT.files}: раздели задачу` };
  if (files.reduce((sum, f) => sum + (f.after?.length ?? 0), 0) > DRAFT.totalChars) return { problem: `файлы после правок вместе больше ${DRAFT.totalChars} знаков: раздели задачу` };
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

// ---------- дифф и пометки ----------

function lines(text: string | null): string[] {
  if (text === null || text === "") return [];
  const out = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (out.at(-1) === "") out.pop();
  return out;
}

/**
 * Дифф одного файла в виде unified diff с тремя строками окружения. Он для чтения владельцем, Джарвисом
 * и исполнителем: проект по нему не меняется — запись идёт по текстам «до» и «после».
 */
export function fileDiff(f: DraftFile): { text: string; added: number; removed: number } {
  const CONTEXT = 3;
  // util.diff помечает единицей то, что есть только в первом списке: первым идёт текст «после»
  const ops = listDiff(lines(f.after), lines(f.before)) as [number, string][];
  const rows: { op: number; line: string; old: number; now: number }[] = [];
  let old = 1;
  let now = 1;
  for (let i = 0; i < ops.length; ) {
    if (ops[i]![0] === 0) {
      rows.push({ op: 0, line: ops[i]![1], old: old++, now: now++ });
      i++;
      continue;
    }
    // Внутри одной перемены сначала удалённые строки, потом добавленные
    let j = i;
    while (j < ops.length && ops[j]![0] !== 0) j++;
    const run = ops.slice(i, j);
    for (const [, line] of run.filter(([op]) => op === -1)) rows.push({ op: -1, line, old: old++, now });
    for (const [, line] of run.filter(([op]) => op === 1)) rows.push({ op: 1, line, old, now: now++ });
    i = j;
  }
  const keep = new Array<boolean>(rows.length).fill(false);
  rows.forEach((r, i) => {
    if (r.op !== 0) for (let k = Math.max(0, i - CONTEXT); k <= Math.min(rows.length - 1, i + CONTEXT); k++) keep[k] = true;
  });
  const out = [f.before === null ? "--- /dev/null" : `--- a/${f.path}`, f.after === null ? "+++ /dev/null" : `+++ b/${f.path}`];
  for (let i = 0; i < rows.length; i++) {
    if (!keep[i]) continue;
    let j = i;
    while (j < rows.length && keep[j]) j++;
    const part = rows.slice(i, j);
    const olds = part.filter((r) => r.op <= 0).length;
    const news = part.filter((r) => r.op >= 0).length;
    out.push(`@@ -${olds ? part[0]!.old : part[0]!.old - 1},${olds} +${news ? part[0]!.now : part[0]!.now - 1},${news} @@`);
    for (const r of part) out.push(`${r.op === 0 ? " " : r.op === 1 ? "+" : "-"}${r.line}`);
    i = j;
  }
  const added = rows.filter((r) => r.op === 1).length;
  const removed = rows.filter((r) => r.op === -1).length;
  // Строки те же, а текст другой: владелец должен видеть, что файл всё равно будет переписан
  if (!added && !removed && f.before !== null && f.after !== null) out.push("\\ Строки те же: меняются только переводы строк или конец файла");
  return { text: out.join("\n"), added, removed };
}

/** Файлы, которые что-то запускают или управляют агентами: подсказка владельцу по имени файла, а не разбор содержимого. */
const FLAGS: [RegExp, string][] = [
  [/(^|\/)package\.json$/i, "скрипты и зависимости"],
  [/(^|\/)(\.husky|\.githooks)\//i, "хуки git"],
  [/^\.github\//i, "автоматика GitHub"],
  [/(^|\/)\.git(attributes|modules)$/i, "настройки git"],
  [/(^|\/)(claude|agents|gemini)\.md$/i, "инструкции агентам"],
  [/(^|\/)(\.mcp\.json|\.cursorrules)$/i, "настройки агентов"],
  [new RegExp(`(^|/)(${[...AGENTS_NAMES, ".cursor"].join("|").replaceAll(".", "\\.")})/`, "i"), "настройки агентов"],
  [/(^|\/)(makefile|dockerfile|docker-compose\.ya?ml|procfile)$/i, "сборка и запуск"],
  [/\.(cmd|bat|ps1|sh|bash|vbs)$/i, "скрипт"],
  [/(^|\/)(netlify\.toml|vercel\.json|wrangler\.(toml|jsonc?)|firebase\.json)$/i, "выкладка"],
];

export function fileFlag(rel: string): string | undefined {
  return FLAGS.find(([re]) => re.test(rel))?.[1];
}

// ---------- запись в настоящий проект ----------

/**
 * Записать файлы черновика в папку проекта (undo — вернуть как было до применения). Сначала проверяется всё:
 * путь ещё раз, каждая папка на пути — настоящая папка проекта, а не ссылка или соединение наружу, и каждый
 * файл совпадает с тем, от чего считался черновик. Не совпало хоть что-то — не пишется ничего.
 */
export function writeFiles(projectDir: string, files: DraftFile[], undo = false): { written: number } | { problem: string } {
  let root: string;
  try {
    root = fs.realpathSync(projectDir);
    if (!fs.statSync(root).isDirectory()) throw new Error("не папка");
  } catch {
    return { problem: "папки проекта больше нет на диске" };
  }
  const plan: { rel: string; full: string; from: string | null; to: string | null }[] = [];
  const problems: string[] = [];
  for (const f of files) {
    const from = undo ? f.after : f.before;
    const to = undo ? f.before : f.after;
    const checked = editPath(f.path);
    if ("problem" in checked) {
      problems.push(checked.problem);
      continue;
    }
    const parts = checked.path.split("/");
    const full = path.join(root, ...parts);
    let bad = "";
    for (let k = 1; k < parts.length && !bad; k++) {
      const dir = path.join(root, ...parts.slice(0, k));
      let st: fs.Stats;
      try {
        st = fs.lstatSync(dir);
      } catch {
        break; // папки ещё нет: ядро создаст её само, глубже проверять нечего
      }
      if (st.isSymbolicLink()) bad = `${parts.slice(0, k).join("/")} в проекте — ссылка или соединение: запись через неё ушла бы за пределы проекта`;
      else if (!st.isDirectory()) bad = `${parts.slice(0, k).join("/")} в проекте — файл, а не папка`;
      else if (!insideDir(fs.realpathSync(dir), root)) bad = `${parts.slice(0, k).join("/")} ведёт за пределы проекта`;
    }
    if (bad) {
      problems.push(bad);
      continue;
    }
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(full);
    } catch {
      // файла нет
    }
    if (st && !st.isFile()) problems.push(`${f.path} в проекте — ${st.isSymbolicLink() ? "ссылка" : "папка"}, а не файл`);
    else if (from === null && st) problems.push(undo ? `${f.path} снова появился в проекте` : `${f.path} уже есть в проекте (в копии его не было: он закрыт .gitignore или появился после снимка)`);
    else if (from !== null && !st) problems.push(undo ? `${f.path} удалён после применения` : `${f.path} удалён или перенесён после снимка`);
    else if (from !== null && readText(full) !== from) problems.push(undo ? `${f.path} изменён после применения` : `${f.path} изменён после снимка`);
    else plan.push({ rel: f.path, full, from, to });
  }
  if (problems.length) return { problem: `${problems.slice(0, 5).join("; ")}${problems.length > 5 ? `; и ещё ${problems.length - 5}` : ""}` };
  const put = (full: string, text: string | null) => {
    if (text !== null) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      return fs.writeFileSync(full, text, "utf8");
    }
    fs.rmSync(full);
    // Папка, опустевшая после удаления файла, тоже уходит: откат созданного файла возвращает проект к прежнему виду
    for (let dir = path.dirname(full); insideDir(dir, root) && dir.length > root.length; dir = path.dirname(dir))
      try {
        fs.rmdirSync(dir);
      } catch {
        break; // папка не пуста
      }
  };
  const done: typeof plan = [];
  for (const p of plan) {
    try {
      put(p.full, p.to);
      done.push(p);
    } catch (e) {
      // Запись сорвалась посередине (файл занят, нет прав): возвращаем уже записанное, чтобы не оставить полдела
      let restored = true;
      for (const d of done.reverse())
        try {
          put(d.full, d.from);
        } catch {
          restored = false;
        }
      const code = (e as NodeJS.ErrnoException).code ?? "сбой";
      return { problem: `запись ${p.rel} не удалась (${code}): ${restored ? "уже записанные файлы возвращены, проект в прежнем виде" : "часть файлов вернуть не удалось — проверь git status"}` };
    }
  }
  return { written: done.length };
}

// ---------- хранение ----------

export type DraftState = "ready" | "applied" | "reverted" | "declined";

export interface DraftFileView {
  path: string;
  kind: "create" | "modify" | "delete";
  added: number;
  removed: number;
  /** Файл что-то запускает или управляет агентами — чем именно. */
  flag?: string;
}

export interface DraftRecord {
  id: string;
  created: number;
  /** Кто предложил: id и название консультанта. */
  consultant: string;
  title: string;
  projectId: string;
  project: string;
  /** Настоящая папка проекта, куда ляжет черновик. */
  dir: string;
  task: string;
  summary: string;
  files: (DraftFile & DraftFileView & { diff: string })[];
  state: DraftState;
  /** Патч целиком текстовым вложением: его читает Джарвис и может получить исполнитель по карточке владельца. */
  patch?: string;
}

const ID = /^[a-f0-9]{16}$/;
export const validDraftId = (id: unknown): id is string => typeof id === "string" && ID.test(id);
/** Идентификатор будущего черновика: карточка в ленте появляется раньше, чем консультант ответил. */
export const newDraftId = () => randomBytes(8).toString("hex");

/** Черновики в папке данных ядра: по файлу на черновик. Исполнителям папка данных закрыта целиком. */
export class Drafts {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private file(id: string) {
    return path.join(this.dir, `${id}.json`);
  }

  create(a: Pick<DraftRecord, "id" | "consultant" | "title" | "projectId" | "project" | "dir" | "task" | "summary"> & { files: DraftFile[] }): DraftRecord {
    if (!validDraftId(a.id)) throw fail("Идентификатор черновика не того вида.");
    const files = a.files.map((f) => {
      const d = fileDiff(f);
      const flag = fileFlag(f.path);
      return { ...f, kind: f.before === null ? ("create" as const) : f.after === null ? ("delete" as const) : ("modify" as const), added: d.added, removed: d.removed, ...(flag ? { flag } : {}), diff: d.text };
    });
    const record: DraftRecord = { ...a, created: Date.now(), summary: a.summary.slice(0, DRAFT.summary), files, state: "ready" };
    this.save(record);
    return record;
  }

  save(r: DraftRecord) {
    writeAtomic(this.file(r.id), JSON.stringify(r));
  }

  get(id: unknown): DraftRecord | null {
    if (!validDraftId(id)) return null;
    try {
      const r = JSON.parse(fs.readFileSync(this.file(id), "utf8")) as DraftRecord;
      return r && r.id === id && Array.isArray(r.files) ? r : null;
    } catch {
      return null;
    }
  }

  /** Патч целиком одним текстом: шапка и диффы всех файлов. */
  static patchText(r: DraftRecord): string {
    const head = [`# Черновик правок от ${r.title} для проекта ${r.project}`, `# Задача: ${r.task.replace(/\s+/g, " ").slice(0, 300)}`, `# ${r.summary.replace(/\s+/g, " ")}`, "# Применяет владелец кликом по карточке в панели Jarvis.", ""];
    return `${head.join("\n")}\n${r.files.map((f) => f.diff).join("\n")}\n`;
  }

  /** Для панели: всё, что видит владелец до клика. Текстов файлов «до» и «после» здесь нет — только дифф. */
  view(id: unknown) {
    const r = this.get(id);
    if (!r) throw fail("Черновик не найден: он хранится 30 дней, потом ядро его убирает.", 404);
    return { id: r.id, created: r.created, title: r.title, project: r.project, dir: r.dir, task: r.task, summary: r.summary, state: r.state, files: r.files.map(({ before: _b, after: _a, ...f }) => f) };
  }

  /**
   * Записать черновик в проект (apply) или вернуть проект к виду до применения (revert). Только из маршрута панели
   * по клику владельца: у Джарвиса такого инструмента нет. Не легло — запись не сделана, состояние прежнее.
   */
  write(id: unknown, how: "apply" | "revert"): { record: DraftRecord } | { problem: string } {
    const r = this.get(id);
    if (!r) throw fail("Черновик не найден: он хранится 30 дней, потом ядро его убирает.", 404);
    if (how === "apply" && r.state !== "ready" && r.state !== "reverted") throw fail(r.state === "applied" ? "Черновик уже применён." : "Черновик отклонён: применить его нельзя.", 409);
    if (how === "revert" && r.state !== "applied") throw fail("Откатить можно только применённый черновик.", 409);
    const done = writeFiles(r.dir, r.files, how === "revert");
    if ("problem" in done) return done;
    r.state = how === "apply" ? "applied" : "reverted";
    this.save(r);
    return { record: r };
  }

  decline(id: unknown): DraftRecord {
    const r = this.get(id);
    if (!r) throw fail("Черновик не найден: он хранится 30 дней, потом ядро его убирает.", 404);
    if (r.state === "applied") throw fail("Черновик уже применён: его можно только откатить.", 409);
    r.state = "declined";
    this.save(r);
    return r;
  }

  /** Сводка файлов для карточки в ленте: без текстов и без диффа. */
  static fileViews(r: DraftRecord): DraftFileView[] {
    return r.files.map((f) => ({ path: f.path, kind: f.kind, added: f.added, removed: f.removed, ...(f.flag ? { flag: f.flag } : {}) }));
  }

  /** Убрать черновики старше срока хранения. */
  sweep(now = Date.now()) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (!n.endsWith(".json") || !ID.test(n.slice(0, -5))) continue;
      const r = this.get(n.slice(0, -5));
      if (!r || now - r.created > DRAFT.keepMs) fs.rmSync(path.join(this.dir, n), { force: true });
    }
  }
}

export type DraftAction = "apply" | "revert" | "decline";
