// Задачи из TASKS.md в папке памяти. Файл правят и панель, и Джарвис (в десктопе и в панели), поэтому
// строка ищется по тексту, а не по номеру, и правка — короткое чтение-изменение-запись.
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { writeAtomic } from "./files.ts";
import { fail } from "./errors.ts";
import { paths, refuseLost } from "./paths.ts";
import path from "node:path";
import type { SurveyAnswer, SurveyQuestion } from "./survey.ts";
import { emptySaved, readSavedJson, type SavedReview, type Verdict } from "./review.ts";

export const TASKS_FILE = path.join(paths.memory, "TASKS.md");
export const SECTIONS = ["В работе", "Жду", "Когда-нибудь", "Сделано"] as const;
export type Section = (typeof SECTIONS)[number];

export interface TaskLine {
  /** Постоянный адрес и ссылка с проверкой текущей редакции. */
  id: string;
  ref: string;
  section: Section | string;
  text: string; // без «- [ ] »
  title: string; // жирная часть или начало строки
  project: string | null;
  since: string | null;
  due: string | null;
  done: boolean;
  /** Снята как неактуальная: закрытая строка с пометкой «не актуально» перед датой. */
  dropped: boolean;
  /** Варианты ответа пункта «Жду» (лежат рядом, в TASKS-ask.json); есть только у открытого пункта «Жду». */
  ask?: SurveyQuestion[];
  /** Имя помощника, который добавил пункт («от «Пятница»» в строке). Нет поля — пункт Джарвиса или владельца. */
  author?: string;
  /** Сохранённые отметки владельца (TASKS-saved.json): уйдут с его следующим сообщением ведущему lead. */
  saved?: { lead: string; verdict?: Verdict; note?: string; answers?: SurveyAnswer[] };
  /** Пункт ушёл ведущему lead разбором «От тебя» в at и ждёт его хода (TASKS-sent.json); cut — ход оборвался, не разобран. */
  sent?: { lead: string; at: number; cut?: true };
}

/**
 * Автор пункта — имя помощника отдельной частью хвоста строки: «**Пункт** — [[проект]], от «Пятница», с 2026-12-01».
 * Часть начинается после «—» или запятой и кончается запятой или концом строки, поэтому что стоит после неё — срок,
 * «с даты», дата закрытия, приписка — подпись не ломает. Ищется только в хвосте после жирного названия: «от «…»» внутри
 * названия автором не считается. Строка без пометки — пункт Джарвиса, как все строки до помощников.
 */
const AUTHOR = /(?:—|,)\s*от «([^«»\n]{2,24})»(?=\s*(?:,|$))/g;

// Метка в конце открытой строки остаётся частью ключа текстовых черновиков, вариантов и следа.
// Старые строки не меняем при чтении, первый replace закрепляет их вычисленный id.
const TAG = /\s*<!--jarvis:([a-f0-9]{24})-->\s*$/;
const hidden = (id: string) => ` <!--jarvis:${id}-->`;
export const visible = (s: string) => s.replace(TAG, "");
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
const identity = (text: string) => `task:${TAG.exec(text)?.[1] ?? hash(text)}`;

/** Копия метки при ручной правке делает адрес неоднозначным. Не привязываем к ней чужой ответ. */
export function uniqueOpen(lines: TaskLine[]): TaskLine[] {
  const count = new Map<string, number>();
  for (const t of lines) if (!t.done) count.set(t.id, (count.get(t.id) ?? 0) + 1);
  return lines.filter((t) => !t.done && count.get(t.id) === 1);
}

/** Подпись автора в строке: имя и где стоит само имя (без «от «…»»). Последняя подпись хвоста, если их несколько. */
function authorAt(line: string): { name: string; start: number } | null {
  line = visible(line);
  const skip = /^(\s*-\s+\[[ xX]\]\s+)?\*\*.+?\*\*/.exec(line)?.[0].length ?? 0;
  const m = [...line.slice(skip).matchAll(AUTHOR)].at(-1);
  if (!m) return null;
  return { name: m[1]!, start: skip + m.index! + m[0].length - m[1]!.length - 1 };
}
export const authorOf = (text: string): string | null => authorAt(text)?.name ?? null;

/** Та же строка с другим именем в подписи; строка без подписи — как была. Склейкой: «$» в имени не шаблон. */
export function withAuthor(line: string, name: string): string {
  const at = authorAt(line);
  return at ? line.slice(0, at.start) + name + line.slice(at.start + at.name.length) : line;
}

/** Пометка снятой задачи. Строка закрыта, как у «сделано», и кончается датой — уборка при пересменке архивирует обе. */
export const DROPPED = "не актуально";
const DROPPED_TAIL = new RegExp(`,\\s*${DROPPED}, \\d{4}-\\d{2}-\\d{2}\\s*$`);

const pad = (n: number) => String(n).padStart(2, "0");
export const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

export function parse(md: string): TaskLine[] {
  const out: TaskLine[] = [];
  let section = "";
  for (const line of md.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+)/);
    if (h) {
      section = h[1]!.trim();
      continue;
    }
    const m = line.match(/^\s*-\s+\[( |x|X)\]\s+(.+)/);
    if (!m) continue;
    const text = m[2]!.trim();
    const author = authorOf(text);
    const id = identity(text);
    const label = visible(text);
    out.push({
      id, ref: `${id}@${hash(`${section}\n${text}`)}`,
      section,
      text,
      title: (label.match(/\*\*(.+?)\*\*/)?.[1] ?? label).replace(/\s+—.*$/, ""),
      project: text.match(/\[\[([^\]]+)\]\]/)?.[1] ?? null,
      // последняя «с дата»: её ставит addTo в конце строки, а в названии бывает чужая
      since: [...text.matchAll(/(?:^|\s)с (\d{4}-\d{2}-\d{2})/g)].at(-1)?.[1] ?? null,
      due: text.match(/срок (\d{4}-\d{2}-\d{2})/)?.[1] ?? null,
      done: m[1] !== " ",
      dropped: m[1] !== " " && DROPPED_TAIL.test(label),
      ...(author ? { author } : {}),
    });
  }
  return out;
}

/** Задачи файла; к открытым пунктам «Жду» приложены их варианты ответа. */
export function list(file = TASKS_FILE): TaskLine[] {
  let out: TaskLine[];
  try {
    out = parse(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const ask = readAsk(file);
  const saved = new Map(readSaved(file).items.map((i) => [i.text, i]));
  const sent = new Map(readSent(file).map((m) => [m.text, m]));
  for (const t of uniqueOpen(out)) {
    if (t.done || t.section !== "Жду") continue;
    if (ask[t.text]) t.ask = ask[t.text];
    const s = saved.get(t.text);
    if (s) t.saved = { lead: s.lead, ...(s.verdict ? { verdict: s.verdict } : {}), ...(s.note ? { note: s.note } : {}), ...(s.answers ? { answers: s.answers } : {}) };
    // сохранённое новее отправленного: пункт снова разобран и ждёт следующего сообщения
    const m = !s && sent.get(t.text);
    if (m) t.sent = { lead: m.lead, at: m.at, ...(m.cut ? { cut: true as const } : {}) };
  }
  return out;
}

// ---------- Отправленный разбор «От тебя» ----------
// След отправки у пункта: он ушёл ведущему со словами или выбранным вариантом и ждёт его хода. Без следа такой пункт
// после «Отправить» выглядел неразобранным (3.12, владелец: «как будто ничего не произошло»). Ключ — текст строки
// целиком: ведущий закрыл, снял или переписал пункт — ключ больше не совпадает, и пометка пропадает сама. Ход ведущего
// кончился, а пункт тот же — пометка снимается (settleSent): ведущий ответил и оставил пункт. Слов владельца здесь нет.

export interface SentMark {
  text: string;
  lead: string;
  at: number;
  /** Ход ведущего оборвался (ошибка, остановка, перезапуск ядра): пункт не разобран. */
  cut?: true;
}

export const sentPath = (file: string) => path.join(path.dirname(file), "TASKS-sent.json");

/** Пометки отправленных пунктов. Нет файла или он битый — пусто; битая запись выбрасывается одна. */
export function readSent(file: string): SentMark[] {
  try {
    const v = JSON.parse(fs.readFileSync(sentPath(file), "utf8")) as unknown;
    if (!Array.isArray(v)) return [];
    return v.flatMap((x: Record<string, unknown>) =>
      x && typeof x.text === "string" && x.text && typeof x.lead === "string" && x.lead && typeof x.at === "number" ? [{ text: x.text, lead: x.lead, at: x.at, ...(x.cut === true ? { cut: true as const } : {}) }] : [],
    );
  } catch {
    return [];
  }
}

function writeSent(file: string, marks: SentMark[]) {
  const p = sentPath(file);
  if (!marks.length) return void fs.rmSync(p, { force: true });
  writeAtomic(p, `${JSON.stringify(marks, null, 2)}\n`);
}

/**
 * Поправить пометки: drop — тексты, у которых пометка снимается (пункт разобран заново), add — новые пометки (заменяют
 * прежние по тексту). Заодно выбрасываются пометки пунктов, которых нет открытыми в «Жду», и пометки закрытых ведущих
 * (leads — открытые; нет списка — ведущие не сверяются).
 */
export function markSent(file: string, add: SentMark[], drop: Iterable<string> = [], leads?: readonly string[]) {
  const before = readSent(file);
  if (!before.length && !add.length) return;
  const open = fs.existsSync(file) ? new Set(uniqueOpen(parse(fs.readFileSync(file, "utf8"))).filter((t) => t.section === "Жду").map((t) => t.text)) : new Set<string>();
  const gone = new Set([...drop, ...add.map((m) => m.text)]);
  const next = [...before.filter((m) => !gone.has(m.text)), ...add].filter((m) => open.has(m.text) && (!leads || leads.includes(m.lead)));
  if (next.length !== before.length || add.length || next.some((m, i) => m !== before[i])) writeSent(file, next);
}

/**
 * Ход ведущего lead кончился: его пометки, поставленные до конца хода, снимаются (ведущий ответил; пункт, который он
 * закрыл или переписал, уже без пометки), а у оборванного хода остаются с cut — пункт не разобран. Возвращает, менялся ли файл.
 */
export function settleSent(file: string, lead: string | null, cut: boolean, until = Date.now()): boolean {
  const marks = readSent(file);
  const mine = (m: SentMark) => (lead === null || m.lead === lead) && m.at <= until && !m.cut;
  if (!marks.some(mine)) return false;
  writeSent(file, cut ? marks.map((m) => (mine(m) ? { ...m, cut: true as const } : m)) : marks.filter((m) => !mine(m)));
  return true;
}

// ---------- Сохранённый разбор «От тебя» ----------
// Отметки, которые владелец сохранил, а не отправил: уйдут с его следующим сообщением ведущему (core/review.ts,
// SavedReview). Ключ пункта — текст строки целиком, как у вариантов ответа.

export const savedPath = (file: string) => path.join(path.dirname(file), "TASKS-saved.json");

/** Сохранённый разбор. Нет файла или он битый — пусто. */
export function readSaved(file: string): SavedReview {
  try {
    return readSavedJson(JSON.parse(fs.readFileSync(savedPath(file), "utf8")));
  } catch {
    return emptySaved();
  }
}

/** Записать сохранённый разбор; пустой — файл убирается. */
export function writeSaved(file: string, s: SavedReview) {
  const p = savedPath(file);
  if (!s.items.length && !s.closed.length) return void fs.rmSync(p, { force: true });
  writeAtomic(p, `${JSON.stringify(s, null, 2)}\n`);
}

// ---------- Варианты ответа пунктов «Жду» ----------
// Строка TASKS.md остаётся прежней и читается человеком, а вопросы с вариантами лежат рядом, в TASKS-ask.json:
// { "<текст строки целиком>": SurveyQuestion[] }. Ключ — тот же текст, по которому разбор ищет пункт, поэтому варианты
// находятся так же надёжно, как сам пункт. Строку переписали (replace, правка руками) — ключ больше не совпадает, и старые
// варианты к изменившемуся пункту не прилипают: list их не приложит, pruneAsk уберёт при следующей записи ядра.

/** Файл вариантов — рядом с файлом задач: та же папка памяти. */
export const askPath = (file: string) => path.join(path.dirname(file), "TASKS-ask.json");

/** Варианты всех пунктов. Нет файла или он битый — пусто: варианты — подсказка, без них разбор работает как раньше. */
export function readAsk(file: string): Record<string, SurveyQuestion[]> {
  try {
    const v = JSON.parse(fs.readFileSync(askPath(file), "utf8")) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, SurveyQuestion[]> = {};
    for (const [k, qs] of Object.entries(v)) if (Array.isArray(qs) && qs.length && qs.every((q) => q && typeof q.id === "string" && Array.isArray(q.options))) out[k] = qs as SurveyQuestion[];
    return out;
  } catch {
    return {};
  }
}

function writeAsk(file: string, map: Record<string, SurveyQuestion[]>) {
  const p = askPath(file);
  if (!Object.keys(map).length && !fs.existsSync(p)) return;
  writeAtomic(p, `${JSON.stringify(map, null, 2)}\n`);
}

/** Приложить варианты к пункту (text — строка целиком) или снять их (null). */
export function setAsk(file: string, text: string, questions: SurveyQuestion[] | null) {
  if (!uniqueOpen(parse(fs.readFileSync(file, "utf8"))).some((t) => t.text === text))
    throw fail("Пункт изменился или повторяется. Обнови список задач.", 409);
  const map = readAsk(file);
  if (questions?.length) map[text] = questions;
  else delete map[text];
  writeAsk(file, map);
  // ведущий обновил варианты пункта — он пункт разобрал, хоть строка и та же
  markSent(file, [], [text]);
}

/**
 * Убрать варианты, у которых пункта больше нет: закрыт, снят, переписан или ушёл из «Жду». Возвращает убранное — разбор
 * держит его для отмены закрытий. Файла задач нет — ничего не трогается.
 */
export function pruneAsk(file: string): Record<string, SurveyQuestion[]> {
  const map = readAsk(file);
  if (!Object.keys(map).length || !fs.existsSync(file)) return {};
  const open = new Set(parse(fs.readFileSync(file, "utf8")).filter((t) => !t.done && t.section === "Жду").map((t) => t.text));
  const gone: Record<string, SurveyQuestion[]> = {};
  for (const k of Object.keys(map)) if (!open.has(k)) (gone[k] = map[k]!), delete map[k];
  if (Object.keys(gone).length) writeAsk(file, map);
  return gone;
}

/** Открытая строка по фрагменту (те же правила, что у done и replace): раздел и текст целиком. */
export function findText(md: string, fragment: string): { section: string; text: string } {
  const lines = md.split(/\r?\n/);
  return lineAt(lines, findOpen(lines, fragment));
}

/** Раздел строки (ближайший заголовок выше) и её текст без «- [ ] ». */
function lineAt(lines: string[], i: number): { section: string; text: string } {
  let section = "";
  for (let k = i; k >= 0; k--) {
    const h = lines[k]!.match(/^##\s+(.+)/);
    if (h) {
      section = h[1]!.trim();
      break;
    }
  }
  return { section, text: lines[i]!.replace(OPEN, "").trim() };
}

/**
 * Чужой текст (слова исполнителя) для названия задачи: без знаков, по которым строку читают parse и панель. Тире с
 * пробелом режет название, «[[имя]]» читается как проект пункта, «срок дата» — как его срок.
 */
export function plainTitle(s: string): string {
  return visible(s)
    .replace(/\[\[([^\]]*)\]\]/g, "$1")
    .replace(/срок\s+(\d{4}-\d{2}-\d{2})/gi, "до $1")
    .replace(/\s+[—–]+\s*/g, ": ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Текст новой строки задачи — тот же, что вставит addTo. author — имя помощника; у Джарвиса и владельца пометки нет. */
export function lineText(title: string, project: string | null, day = today(), author: string | null = null): string {
  const clean = title.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  if (!clean) throw fail("Пустая задача");
  if (project && /[\r\n\[\]]/.test(project)) throw fail("Укажи название проекта одной строкой без скобок.");
  return `**${clean}** — ${project ? `[[${project}]], ` : ""}${author ? `от «${author}», ` : ""}с ${day}`;
}

/** Вставить строку в конец раздела (раздела нет — создать перед «Сделано»). */
export function addTo(md: string, section: Section, title: string, project: string | null, day = today(), author: string | null = null, id = randomBytes(12).toString("hex")): string {
  const line = `- [ ] ${lineText(title, project, day, author)}${hidden(id)}`;
  const lines = md.split(/\r?\n/);
  let at = lines.findIndex((l) => l.trim() === `## ${section}`);
  if (at === -1) {
    const doneAt = lines.findIndex((l) => l.trim() === "## Сделано");
    const insertAt = doneAt === -1 ? lines.length : doneAt;
    lines.splice(insertAt, 0, `## ${section}`, "", line, "");
    return lines.join("\n");
  }
  // конец раздела — перед следующим заголовком; пустые строки в хвосте раздела пропускаем
  let end = at + 1;
  while (end < lines.length && !/^##\s/.test(lines[end]!)) end++;
  let ins = end;
  while (ins > at + 1 && !lines[ins - 1]!.trim()) ins--;
  if (ins === at + 1) {
    // пустой раздел: заголовок, пустая строка, задача
    if (lines[at + 1] !== undefined && !lines[at + 1]!.trim()) ins = at + 2;
    else lines.splice(at + 1, 0, ""), (ins = at + 2);
  }
  lines.splice(ins, 0, line);
  if (lines[ins + 1] !== undefined && /^##\s/.test(lines[ins + 1]!)) lines.splice(ins + 1, 0, "");
  return lines.join("\n");
}

const OPEN = /^\s*-\s+\[ \]\s+(?=.)/;
const norm = (s: string) => s.replace(/\*\*/g, "").trim().toLowerCase();
const titleOf = (raw: string) => parse(raw.trim())[0]?.title ?? raw.trim();

/**
 * Открытая строка по фрагменту. Сначала точное совпадение названия или всего текста: панель закрывает задачу по полному
 * названию, а оно может быть частью другого. Иначе фрагмент должен встретиться ровно в одной задаче: в «Жду» копятся
 * дубли по одной теме, и молча взять первую — значит закрыть или переписать не ту.
 */
function findOpen(lines: string[], fragment: string): number {
  const needle = norm(fragment);
  if (!needle) throw fail("Пустой текст задачи");
  const parsed = parse(lines.join("\n")).filter((t) => !t.done);
  const open = lines.map((l, i) => ({ l, i })).filter(({ l }) => OPEN.test(l)).map((r, n) => ({ ...r, task: parsed[n]! }));
  const byId = /^task:[a-f0-9]{24}(?:@[a-f0-9]{24})?$/.test(needle);
  const exact = open.filter(({ task }) => norm(task.text) === needle || norm(visible(task.text)) === needle);
  const titles = open.filter(({ task }) => norm(task.title) === needle);
  const hits = byId ? open.filter(({ task }) => task.id === needle || task.ref === needle)
    : exact.length ? exact : titles.length ? titles
    : TAG.test(fragment) ? [] : open.filter(({ l }) => norm(visible(l)).includes(needle));
  if (!hits.length) throw fail(`Открытая задача «${fragment}» не найдена`);
  if (hits.length > 1)
    throw fail(`«${fragment}» подходит к ${hits.length} открытым задачам: ${hits.slice(0, 5).map(({ l }) => `«${titleOf(l)}»`).join("; ")}${hits.length > 5 ? "…" : ""}. Уточни фрагмент.`);
  if (parsed.filter((t) => t.id === hits[0]!.task.id).length !== 1)
    throw fail("В файле несколько пунктов с одной меткой. Исправь копию метки вручную.", 409);
  return hits[0]!.i;
}

/** Закрытая строка: «сделано» — дата закрытия в конце, «снято» — пометка «не актуально» перед датой. */
function closedLine(raw: string, verdict: "done" | "drop", day: string): string {
  // Уходит последняя «с дата» — та, что ставит addTo в конце строки; такая же внутри названия остаётся. У пункта без
  // проекта «— с дата» уходит целиком: иначе строка кончалась бы «—, дата».
  const tag = TAG.exec(raw)?.[0] ?? "";
  const open = visible(raw).replace(/\[ \]/, "[x]");
  const since = [...open.matchAll(/,?\s+с \d{4}-\d{2}-\d{2}/g)].at(-1);
  const base = (since ? open.slice(0, since.index) + open.slice(since.index + since[0].length) : open).replace(/\s+—\s*$/, "");
  return `${base}, ${verdict === "drop" ? `${DROPPED}, ` : ""}${day}${tag}`;
}

/** Строку — в начало «Сделано» (раздела нет — создать в конце). */
function toDone(lines: string[], line: string) {
  let at = lines.findIndex((l) => l.trim() === "## Сделано");
  if (at === -1) {
    lines.push("", "## Сделано", "");
    at = lines.length - 2;
  }
  let ins = at + 1;
  while (ins < lines.length && !lines[ins]!.trim()) ins++;
  lines.splice(ins, 0, line);
}

function closeIn(md: string, fragment: string, verdict: "done" | "drop", day: string): { md: string; title: string } {
  const lines = md.split(/\r?\n/);
  const [raw] = lines.splice(findOpen(lines, fragment), 1);
  toDone(lines, closedLine(raw!, verdict, day));
  return { md: lines.join("\n"), title: titleOf(raw!) };
}

/** Закрыть задачу: найти незакрытую строку по фрагменту текста, отметить и перенести в «Сделано». */
export function completeIn(md: string, fragment: string, day = today()): { md: string; title: string } {
  return closeIn(md, fragment, "done", day);
}

/** Снять задачу как неактуальную: как закрытие, но с пометкой «не актуально» — отличимо от «сделано». */
export function dropIn(md: string, fragment: string, day = today()): { md: string; title: string } {
  return closeIn(md, fragment, "drop", day);
}

/**
 * Заменить текст открытой задачи: жирное название меняется на новое, проект и «с даты» остаются. Строка без жирного
 * получает его вместе с прежними проектом и датой. Новый текст с проектом или датой не разбирается — пишется как есть.
 */
export function replaceIn(md: string, fragment: string, next: string): { md: string; before: string; after: string; line: { section: string; text: string } } {
  const clean = next.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  if (!clean) throw fail("Пустой новый текст");
  const lines = md.split(/\r?\n/);
  const idx = findOpen(lines, fragment);
  const raw = lines[idx]!;
  const head = raw.match(OPEN)![0];
  const body = visible(raw.slice(head.length));
  const t = parse(raw.trim())[0];
  lines[idx] = /^\*\*.+?\*\*/.test(body)
    ? head + body.replace(/^\*\*.+?\*\*/, () => `**${clean}**`) // функцией: «$&» в новом тексте — не шаблон замены
    : `${head}**${clean}** — ${t?.project ? `[[${t.project}]], ` : ""}${t?.author ? `от «${t.author}», ` : ""}с ${t?.since ?? today()}`;
  lines[idx] += hidden(t!.id.slice("task:".length));
  // переписанная строка — по её номеру, а не новым поиском: у названия бывает близнец в том же разделе
  return { md: lines.join("\n"), before: titleOf(raw), after: clean, line: lineAt(lines, idx) };
}

/** Что ядро закрыло по разбору: строка до и после — по ним отмена возвращает пункт на место. */
export interface Closed {
  text: string;
  title: string;
  verdict: "done" | "drop";
  /** Строка до закрытия, как была в файле. */
  raw: string;
  /** Закрытая строка в «Сделано». */
  line: string;
  /** Раздел, где стояла строка, и непустая строка над ней (или заголовок раздела). */
  section: string;
  after: string;
}

/**
 * Закрыть пачку пунктов раздела «Жду» одной записью. Пункт ищется по тексту целиком: владелец отмечал именно эту строку,
 * а пока он разбирал, Джарвис мог её переписать — тогда пункт не найден и не тронут.
 */
export function closeMany(md: string, items: { text: string; verdict: "done" | "drop" }[], day = today()): { md: string; closed: Closed[]; missing: string[] } {
  const lines = md.split(/\r?\n/);
  const want = new Map(items.map((x) => [x.text, x.verdict]));
  const valid = new Set(uniqueOpen(parse(md)).filter((t) => t.section === "Жду").map((t) => t.text));
  const found: { i: number; text: string; verdict: "done" | "drop"; section: string; after: string }[] = [];
  let section = "";
  let prev = "";
  for (const [i, l] of lines.entries()) {
    const h = l.match(/^##\s+(.+)/);
    if (h) (section = h[1]!.trim()), (prev = l);
    const text = OPEN.test(l) ? l.replace(OPEN, "").trim() : null;
    const v = text !== null && section === "Жду" && valid.has(text) ? want.get(text) : undefined;
    if (v && text !== null) {
      found.push({ i, text, verdict: v, section, after: prev });
      want.delete(text);
    }
    if (!h && l.trim()) prev = l;
  }
  const closed: Closed[] = [];
  // снизу вверх: номера строк выше удаляемой не сдвигаются
  for (const f of [...found].reverse()) {
    const [raw] = lines.splice(f.i, 1);
    const line = closedLine(raw!, f.verdict, day);
    toDone(lines, line);
    closed.unshift({ text: f.text, title: titleOf(raw!), verdict: f.verdict, raw: raw!, line, section: f.section, after: f.after });
  }
  return { md: lines.join("\n"), closed, missing: [...want.keys()] };
}

/**
 * Отмена закрытий разбора: закрытая строка уходит из «Сделано», прежняя встаёт под ту же строку раздела, что раньше
 * (её нет — в конец раздела). Порядок — как в файле: соседние пункты встают друг под друга. Закрытую строку успели
 * изменить или убрать — пункт не возвращается, а считается.
 */
export function restoreIn(md: string, closed: Closed[]): { md: string; restored: string[]; restoredKeys: string[]; missing: string[] } {
  const lines = md.split(/\r?\n/);
  const restored: string[] = [];
  const restoredKeys: string[] = [];
  const missing: string[] = [];
  for (const c of closed) {
    const at = lines.findIndex((l) => l === c.line);
    if (at === -1 || lines.lastIndexOf(c.line) !== at || parse(lines.join("\n")).some((t) => !t.done && t.id === identity(c.text))) {
      missing.push(c.title);
      continue;
    }
    lines.splice(at, 1);
    let head = lines.findIndex((l) => l.trim() === `## ${c.section}`);
    if (head === -1) {
      const doneAt = lines.findIndex((l) => l.trim() === "## Сделано");
      lines.splice(doneAt === -1 ? lines.length : doneAt, 0, `## ${c.section}`, "", "");
      head = doneAt === -1 ? lines.length - 3 : doneAt;
    }
    let end = head + 1;
    while (end < lines.length && !/^##\s/.test(lines[end]!)) end++;
    let ins: number;
    const top = c.after.trim() === `## ${c.section}`;
    const under = top ? -1 : lines.slice(head + 1, end).indexOf(c.after);
    if (top) {
      ins = head + 1;
      while (ins < end && !lines[ins]!.trim()) ins++;
    } else if (under !== -1) ins = head + 1 + under + 1;
    else {
      ins = end;
      while (ins > head + 1 && !lines[ins - 1]!.trim()) ins--;
      if (ins === head + 1) (lines.splice(ins, 0, ""), ins++);
    }
    lines.splice(ins, 0, c.raw);
    restoredKeys.push(closedKey(c));
    restored.push(c.title);
  }
  return { md: lines.join("\n"), restored, restoredKeys, missing };
}

// Подпись автора на возвращаемой строке может смениться. Закрытая строка с меткой неизменна.
export const closedKey = (c: Closed) => hash(c.line);

const DONE_NOTE = /^Раньше закрыто и убрано в архив: (\d+)\b.*$/;

/**
 * Убрать из «Сделано» задачи, закрытые больше keepDays дней назад (дата закрытия — в конце строки). На их месте
 * остаётся одна строка-итог со счётчиком; сами строки возвращаются, чтобы вызывающий сложил их в архив.
 * Закрытой строке без даты в конце ставится сегодняшняя (stamped): когда её закрыли, неизвестно, а без даты она
 * осталась бы в «Сделано» навсегда; через keepDays уйдёт и она.
 */
export function pruneDone(md: string, now = new Date(), keepDays = 7): { md: string; removed: string[]; stamped: number } {
  const lines = md.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim() === "## Сделано");
  if (at === -1) return { md, removed: [], stamped: 0 };
  let end = at + 1;
  while (end < lines.length && !/^##\s/.test(lines[end]!)) end++;
  const edge = new Date(now.getTime() - keepDays * 86400e3);
  const cutoff = `${edge.getFullYear()}-${pad(edge.getMonth() + 1)}-${pad(edge.getDate())}`;
  const todayIs = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const removed: string[] = [];
  let before = 0;
  let stamped = 0;
  const section = lines
    .slice(at + 1, end)
    .map((l) => (/^\s*-\s+\[[xX]\]\s/.test(l) && !/\d{4}-\d{2}-\d{2}\s*$/.test(visible(l)) ? (stamped++, `${visible(l).trimEnd()}, ${todayIs}${TAG.exec(l)?.[0] ?? ""}`) : l));
  const kept = section.filter((l) => {
    const note = DONE_NOTE.exec(l.trim());
    if (note) return (before = Number(note[1])), false;
    const day = /^\s*-\s+\[[xX]\]\s.*?(\d{4}-\d{2}-\d{2})\s*$/.exec(visible(l))?.[1];
    if (!day || day >= cutoff) return true;
    removed.push(l);
    return false;
  });
  if (!removed.length) {
    if (!stamped) return { md, removed, stamped };
    lines.splice(at + 1, end - at - 1, ...section);
    return { md: lines.join("\n"), removed, stamped };
  }
  while (kept.length && !kept[0]!.trim()) kept.shift();
  const note = `Раньше закрыто и убрано в архив: ${before + removed.length} — agent/archive/, по месяцам.`;
  lines.splice(at + 1, end - at - 1, "", note, "", ...kept);
  return { md: lines.join("\n"), removed, stamped };
}

/** Возвращаем именно созданный пункт даже после ручного дублирования заголовка раздела. */
export function addEntry(section: Section, title: string, project: string | null, file = TASKS_FILE, day = today(), author: string | null = null) {
  refuseLost(path.dirname(file));
  const md = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "# Задачи\n";
  const id = randomBytes(12).toString("hex");
  const next = addTo(md, section, title, project, day, author, id);
  if (fs.existsSync(file)) writeChanged(file, md, next);
  else fs.writeFileSync(file, next, { flag: "wx" });
  const items = list(file);
  const added = uniqueOpen(items).find((t) => t.id === `task:${id}`);
  if (!added) throw fail("Файл задач изменился после добавления. Проверь новый пункт.", 409);
  return { added, items };
}

export function add(...args: Parameters<typeof addEntry>): TaskLine[] {
  return addEntry(...args).items;
}

/**
 * Помощника переименовали: его открытые пункты переходят на новое имя вместе с вариантами ответа (ключ варианта — текст
 * строки). Иначе разбор не нашёл бы автора среди открытых помощников и отдал бы его пункты Джарвису. Закрытые строки
 * в «Сделано» — история, они остаются под прежним именем. Возвращает число переписанных строк.
 */
export function renameAuthor(file: string, from: string, to: string): number {
  if (!fs.existsSync(file) || from === to) return 0;
  const ask = readAsk(file);
  const saved = readSaved(file);
  const sent = readSent(file);
  let n = 0;
  let askChanged = false;
  let savedChanged = false;
  let sentChanged = false;
  edit(file, (md) =>
    md
      .split(/(\r?\n)/)
      .map((l) => {
        if (!OPEN.test(l)) return l;
        const text = l.replace(OPEN, "").trim();
        if (authorAt(l)?.name !== from) return l;
        const next = withAuthor(l, to);
        const nextText = next.replace(OPEN, "").trim();
        if (ask[text]) (ask[nextText] = ask[text]!), delete ask[text], (askChanged = true);
        // сохранённые отметки пункта едут на новый текст: иначе панель показала бы пункт неразобранным
        for (const s of saved.items) if (s.text === text) (s.text = nextText), (savedChanged = true);
        // и пометка «ушло, ждёт разбора»: переименование — не разбор
        for (const m of sent) if (m.text === text) (m.text = nextText), (sentChanged = true);
        n++;
        return next;
      })
      .join(""),
  );
  if (askChanged) writeAsk(file, ask);
  if (savedChanged) writeSaved(file, saved);
  if (sentChanged) writeSent(file, sent);
  return n;
}

export function complete(fragment: string, file = TASKS_FILE): TaskLine[] {
  return edit(file, (md) => completeIn(md, fragment).md);
}

/** Прочитать, изменить, записать. Правка без изменений файл не трогает. */
export function edit(file: string, change: (md: string) => string): TaskLine[] {
  refuseLost(path.dirname(file));
  const md = fs.readFileSync(file, "utf8");
  const next = change(md);
  if (next !== md) writeChanged(file, md, next);
  return list(file);
}

export function writeChanged(file: string, expected: string, next: string) {
  if (fs.readFileSync(file, "utf8") !== expected)
    throw fail("Файл задач изменился во время разбора. Обнови список.", 409);
  writeAtomic(file, next);
}
