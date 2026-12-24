// Память ведущего без хлама (план автопересменки, шаг 3, 2026-12-03). Раньше заметки на страницах проектов росли без
// границ: страница мастерской дошла до 50 КБ за два дня, почти всё — пересказы отчётов исполнителей строками [вывод];
// уборка шла только при ручной пересменке и держалась на модели, а в archive/notes/ копилась полная копия на каждую.
// Теперь раздел «Заметки Джарвиса» — три слоя с разными правилами жизни:
// - «Действующие решения» — по возрасту не трогаются никогда: меняет их только ведущий, заменой или снятием;
// - «Сейчас» — короткий перезаписываемый снимок состояния, не журнал; его пишет ведущий;
// - «Хроника» — только дописывается; код режет её по размеру: свежее остаётся, старое уходит в один растущий файл
//   archive/notes/<страница>.md.
// Уборка — код без модели, при пересменке старшего ведущего и с первым ходом дня. Модель просят только о том, что код
// коротким оставить не может: снимок «Сейчас» вырос. Блок jarvis:auto не трогает никто: его пересобирает core/pages.ts.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { maskVault } from "./redact.ts";
import { writeAtomic } from "./files.ts";
import { memoryFrom, paths } from "./paths.ts";
import { pruneDone } from "./tasks.ts";

/**
 * Завести папку памяти: чего в ней нет, копируется из templates/agent, {{CODE}} в заготовке — корень репозитория.
 * Существующий файл не трогается никогда: в памяти правила и заметки владельца, поэтому «создать, если нет» — одно действие
 * (wx), а не проверка перед записью. Папку из настроек завёл её выбор: нет на месте — её перенесли, и новая пустая память
 * выглядела бы пропажей всех заметок, поэтому не заводится ничего (причину говорит pickMemory). Возвращает имена
 * созданных файлов. Зовёт только ядро при старте.
 */
export function seedMemory(dir = paths.memory, from = path.join(paths.code, "templates", "agent")): string[] {
  const made: string[] = [];
  if (memoryFrom === "settings" && dir === paths.memory && !fs.existsSync(dir)) return made;
  for (const e of fs.readdirSync(from, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const src = path.join(e.parentPath, e.name), rel = path.relative(from, src), file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(file, fs.readFileSync(src, "utf8").replaceAll("{{CODE}}", paths.code.replace(/\\/g, "/")), { flag: "wx" });
      made.push(rel);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  return made;
}

/** Индекс, который собрало ядро: строка под заголовком называет сборщик — так её пишут и buildPages, и заготовка. */
const OWN_INDEX = /^\uFEFF?# Индекс проектов\s+.*`app\/core\/pages\.ts`/;
/**
 * В папке памяти лежит чужой INDEX.md (в Windows и index.md: заметки, документация). Ядро его не перезаписывает, поэтому
 * такую папку не выбрать в панели, а если она всё же стала памятью, индекса проектов нет и причина в острове. Не прочитался —
 * тоже не трогаем; пустой терять нечего.
 */
export function foreignIndex(dir = paths.memory): boolean {
  try {
    const text = fs.readFileSync(path.join(dir, "INDEX.md"), "utf8");
    return !!text.trim() && !OWN_INDEX.test(text);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

const AUTO_END = "<!-- /jarvis:auto -->";
export const NOTES_HEAD = "## Заметки Джарвиса";
export const LAYER = { decisions: "### Действующие решения", now: "### Сейчас", chronicle: "### Хроника" } as const;
type Layer = keyof typeof LAYER;
/** Заготовка заметок новой страницы. */
export const NOTES_TEMPLATE = `${NOTES_HEAD}\n\n${LAYER.decisions}\n\n${LAYER.now}\n\n${LAYER.chronicle}\n`;

/**
 * Пороги по замеру 2026-12-03 на 47 настоящих страницах. Хроника: у 40 страниц заметки меньше 3 КБ целиком, у мастерской
 * 29 КБ выводов за два дня; по новому правилу запись хроники — одна строка на отчёт (200–300 байт), 4 КБ держат 15–20
 * последних. Режется с запасом: выше CHRONICLE_MAX — до CHRONICLE_KEEP, чтобы страница не переписывалась на каждой записи.
 */
export const CHRONICLE_MAX = 6000;
export const CHRONICLE_KEEP = 4000;
/** «Сейчас» больше этого — просьба ведущему переписать снимок короче (у Jarvis «ждёт» 11,7 КБ, у мастерской 5,4). */
export const NOW_MAX = 3000;
/** «Действующие решения» больше этого называются ведущему с размером: снять отменённые. Сами по возрасту не режутся. */
export const DECISIONS_MAX = 6000;

const bytes = (s: string) => Buffer.byteLength(s);
const pad = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Раздел «Заметки Джарвиса»: всё после блока jarvis:auto. Нет блока — заметок как отдельной части нет. */
export function notesOf(page: string): string {
  const i = page.indexOf(AUTO_END);
  return i === -1 ? "" : page.slice(i + AUTO_END.length).trim();
}

/** Запись заметок: строка с датой и меткой вместе со строками-продолжениями под ней, или абзац. */
interface Entry {
  lines: string[];
  date: string;
  label: string | null;
  /** Абзац, а не пункт списка: в тексте отделяется пустыми строками. */
  para: boolean;
}

/** Запись с датой: «- ДАТА [метка]», допускается время «- ДАТА ЧЧ:ММ [метка]». */
const ENTRY_HEAD = /^-\s+(\d{4}-\d{2}-\d{2})(?:[ T]\d{1,2}:\d{2})?\s*(?:\[([^\]]+)\])?/;
/** Слой записи по первой метке: «решение» — решения, «ждёт»/«ждет» — «Сейчас», остальное — хроника. */
const layerOf = (label: string | null): Layer => {
  const l = (label ?? "").trim().toLowerCase().replace(/ё/g, "е");
  return l === "решение" ? "decisions" : l === "ждет" ? "now" : "chronicle";
};

/**
 * Записи из строк. Запись — строка с датой («- ДАТА …») и всё, что идёт до следующей строки с датой: продолжения,
 * вложенные пункты, абзацы и подзаголовки после пустой строки; переносится и архивируется она целиком. Текст до первой
 * записи с датой (абзацы «Итог до …», пункты без даты) делится на записи без даты по абзацам. Пустые строки внутри записи
 * сохраняются, по краям — нет.
 */
function entriesOf(lines: string[]): Entry[] {
  const out: Entry[] = [];
  let gap = true;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    const cur = out.at(-1);
    if (!line.trim()) {
      gap = true;
      if (cur?.date) cur.lines.push("");
      continue;
    }
    const m = ENTRY_HEAD.exec(line);
    if (m) out.push({ lines: [line], date: m[1]!, label: m[2] ?? null, para: false });
    else if (cur?.date) cur.lines.push(line);
    else if (!cur || (gap && !/^\s/.test(line) && (cur.para || !/^-\s/.test(line)))) out.push({ lines: [line], date: "", label: null, para: !/^-\s/.test(line) });
    else cur.lines.push(line);
    gap = false;
  }
  for (const e of out) while (e.lines.length > 1 && !e.lines.at(-1)) e.lines.pop();
  return out;
}

function joinEntries(list: Entry[]): string {
  let s = "";
  list.forEach((e, i) => {
    if (i) s += e.para || list[i - 1]!.para ? "\n\n" : "\n";
    s += e.lines.join("\n");
  });
  return s;
}

const pointer = (slug: string) => `Раньше — в \`agent/archive/notes/${slug}.md\`.`;
const POINTER = /^Раньше — в `agent\/archive\/notes\/[^`]+\.md`\.$/;

/** Заметки уже в трёх слоях: есть хотя бы один заголовок слоя. Тогда их раскладку ведёт ведущий, код её не переделывает. */
export function layered(notes: string): boolean {
  return Object.values(LAYER).some((h) => new RegExp(`^${h}[ \\t]*$`, "m").test(notes));
}

/** Строки ведущего в старых заметках: без заголовка раздела и заготовки сборщика «Пока пусто…». */
function leadLines(notes: string): string[] {
  return notes.split(/\r?\n/).filter((l) => l.trim() !== NOTES_HEAD && !/^Пока пусто\. Сюда пишутся/.test(l.trim()));
}

const LAYER_KEYS = Object.keys(LAYER) as Layer[];

/**
 * Заметки по слоям. Граница слоя — только заголовок другого слоя: свои подзаголовки и строки «## …» внутри записи
 * остаются в слое. pre — всё до первого заголовка слоя (на неразложенной странице — все заметки).
 */
function layerParts(notes: string): { pre: string[]; body: Partial<Record<Layer, string[]>> } {
  const pre: string[] = [];
  const body: Partial<Record<Layer, string[]>> = {};
  let cur: Layer | null = null;
  for (const line of notes.split(/\r?\n/)) {
    const k = LAYER_KEYS.find((x) => line.replace(/[ \t\r]+$/, "") === LAYER[x]);
    if (k) (cur = k), (body[k] ??= []);
    else if (cur) body[cur]!.push(line);
    else pre.push(line);
  }
  return { pre, body };
}

/**
 * Раскладка по слоям при любой уборке. Строки вне слоёв (до первого заголовка слоя; на неразложенной странице — все)
 * раскладываются: [решение] — в конец решений, [ждёт] — в конец «Сейчас», остальное — в начало хроники по дате (без даты —
 * раньше всех, одного дня — в прежнем порядке). Недостающие заголовки слоёв появляются. Тела слоёв, которые ведёт
 * ведущий, не переставляются. Всё уже на месте — текст возвращается как был.
 */
export function layoutNotes(notes: string): string {
  const { pre, body } = layerParts(notes);
  const extra = entriesOf(leadLines(pre.join("\n")));
  if (!extra.length && LAYER_KEYS.every((k) => body[k])) return notes;
  const by: Record<Layer, Entry[]> = { decisions: [], now: [], chronicle: [] };
  for (const e of extra) by[layerOf(e.label)].push(e);
  // сортировки устойчивые: записи одного дня остаются в прежнем порядке. Хроника — старые сверху (дописывается вниз),
  // перенесённые решения — свежие сверху (без даты — в конце); текст записей не меняется
  const chron = [...by.chronicle].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const dec = [...by.decisions].sort((a, b) => (a.date === b.date ? 0 : !a.date ? 1 : !b.date ? -1 : a.date > b.date ? -1 : 1));
  const own = (k: Layer) => (body[k] ?? []).join("\n").trim();
  const parts: Record<Layer, string[]> = { decisions: [own("decisions"), joinEntries(dec)], now: [own("now"), joinEntries(by.now)], chronicle: [joinEntries(chron), own("chronicle")] };
  const block = (k: Layer) => {
    const b = parts[k].filter(Boolean).join("\n");
    return b ? `${LAYER[k]}\n\n${b}` : LAYER[k];
  };
  return [NOTES_HEAD, block("decisions"), block("now"), block("chronicle")].join("\n\n") + "\n";
}

/** Где в заметках тело слоя: от строки после его заголовка до заголовка другого слоя. */
function section(notes: string, layer: Layer): { start: number; end: number } | null {
  const heads = [...notes.matchAll(new RegExp(`^(?:${LAYER_KEYS.map((k) => LAYER[k]).join("|")})[ \\t]*\\r?$`, "gm"))];
  const i = heads.findIndex((m) => m[0].replace(/[ \t\r]+$/, "") === LAYER[layer]);
  if (i === -1) return null;
  const start = heads[i]!.index! + heads[i]![0].length;
  return { start, end: heads[i + 1]?.index ?? notes.length };
}

/**
 * Что в силе по заметкам страницы: слои «Действующие решения» и «Сейчас» без хроники. Страница ещё не в слоях — все
 * заметки, как раньше. Для подсказки «Коротко» (projectDecisions в core/main.ts): хроника — история, не решения.
 */
export function standingNotes(page: string): string {
  const notes = notesOf(page).replace(/^Пока пусто\. Сюда пишутся[^\n]*$/m, "");
  if (!layered(notes)) return notes.replace(new RegExp(`^${NOTES_HEAD}\\s*`), "").trim();
  return (["decisions", "now"] as const)
    .map((l) => {
      const s = section(notes, l);
      const body = s ? notes.slice(s.start, s.end).trim() : "";
      return body ? `${LAYER[l].slice(4)}:\n${body}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

export function layerSize(notes: string, layer: Layer): number {
  const s = section(notes, layer);
  return s ? bytes(notes.slice(s.start, s.end).trim()) : 0;
}

/**
 * Хроника длиннее CHRONICLE_MAX режется до CHRONICLE_KEEP: уходят самые старые записи по дате в строке (без даты — первыми;
 * одного дня — верхние), оставшиеся сохраняют порядок. Возвращает новые заметки и ушедший текст.
 */
export function trimChronicle(notes: string, slug: string): { notes: string; moved: string[] } {
  const s = section(notes, "chronicle");
  if (!s) return { notes, moved: [] };
  const body = notes.slice(s.start, s.end);
  if (bytes(body.trim()) <= CHRONICLE_MAX) return { notes, moved: [] };
  const list = entriesOf(body.split(/\r?\n/).filter((l) => !POINTER.test(l.trim())));
  const order = list.map((e, i) => ({ e, i })).sort((a, b) => (a.e.date < b.e.date ? -1 : a.e.date > b.e.date ? 1 : a.i - b.i));
  const gone = new Set<Entry>();
  let size = bytes(joinEntries(list));
  for (const { e } of order) {
    if (size <= CHRONICLE_KEEP || gone.size === list.length - 1) break; // самая свежая запись остаётся всегда
    gone.add(e);
    size -= bytes(e.lines.join("\n")) + 1;
  }
  // одна запись больше порога или уходить нечему: страница как была, ссылки на несуществующий архив нет
  if (!gone.size) return { notes, moved: [] };
  const kept = list.filter((e) => !gone.has(e));
  const next = `\n\n${pointer(slug)}\n\n${joinEntries(kept)}\n${s.end < notes.length ? "\n" : ""}`;
  return { notes: notes.slice(0, s.start) + next + notes.slice(s.end), moved: list.filter((e) => gone.has(e)).map((e) => e.lines.join("\n")) };
}

/**
 * Дописать в архив: name — файл в archive/notes/ (у страницы — её имя, один растущий файл на проект), значения
 * хранилища ключей закрыты до записи.
 */
function toArchive(agentDir: string, name: string, intro: string, title: string, text: string) {
  const dir = path.join(agentDir, "archive", "notes");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.md`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, intro);
  fs.appendFileSync(file, `\n## ${title}\n\n${maskVault(text.trim())}\n`);
}
/** Полные копии заметок перед переносом в три слоя — один файл на все страницы: перенос у каждой бывает один раз. */
export const BEFORE_LAYERS = "before-layers";
/**
 * Заголовок копии несёт её длину в знаках: копия читается ровно этой длины, поэтому её границу не сдвинет никакой текст
 * заметок, даже строка, похожая на заголовок копии. Сама копия — хвост страницы после блока jarvis:auto байт в байт
 * (переводы строк, CRLF, пустые строки), только значения хранилища закрыты.
 */
const COPY_HEAD = /\n## (\S+) — \d{4}-\d{2}-\d{2} · (\d+) знаков\n\n/y;

/**
 * Копии заметок до переноса по страницам — первая у каждой: она и есть «как было». Файл только дописывается, а копия
 * страницы, у которой она уже есть, второй раз не пишется (повторный прогон, обрыв переноса между архивом и страницей).
 */
export function beforeLayersCopies(agentDir: string): Map<string, string> {
  const out = new Map<string, string>();
  let text = "";
  try {
    text = fs.readFileSync(path.join(agentDir, "archive", "notes", `${BEFORE_LAYERS}.md`), "utf8");
  } catch {
    return out;
  }
  // разбор подряд от первой копии: внутрь копии разбор не заглядывает, он её перепрыгивает по длине
  let at = text.indexOf("\n## ");
  while (at !== -1) {
    COPY_HEAD.lastIndex = at;
    const m = COPY_HEAD.exec(text);
    if (!m) break; // испорченный хвост файла: дальше копий нет, прочитанные целы
    const start = at + m[0].length;
    const len = Number(m[2]);
    if (start + len > text.length) break; // копия обрезана — не годится
    if (!out.has(m[1]!)) out.set(m[1]!, text.slice(start, start + len));
    at = start + len + 1; // за копией — её завершающий перевод строки, следующий заголовок начинается с «\n## »
  }
  return out;
}

/** Дописать копию «как было» страницы slug: хвост страницы после блока jarvis:auto целиком, длина — в заголовке. */
function writeCopy(agentDir: string, slug: string, raw: string, now: Date) {
  const dir = path.join(agentDir, "archive", "notes");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${BEFORE_LAYERS}.md`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, "# Заметки перед переносом в три слоя\n\nПолные копии раздела «Заметки Джарвиса» до переноса (core/memory.ts): хвост страницы после блока jarvis:auto байт в байт, длина копии — в её заголовке. У каждой страницы копия одна. Не править руками: откат (node core/memory.ts restore) читает копии по длине.\n");
  const text = maskVault(raw);
  fs.appendFileSync(file, `\n## ${slug} — ${day(now)} · ${text.length} знаков\n\n${text}\n`);
}

/**
 * Страницы, возвращённые откатом к виду до слоёв: уборка их не раскладывает и не режет. Список рядом с копиями, одна
 * страница на строку; убрал строку — страница снова под уборкой. Отдельным файлом, а не меткой в заметках: откат
 * возвращает заметки байт в байт.
 */
export const RESTORED_LIST = "restored-pages.txt";
export function restoredPages(agentDir: string): Set<string> {
  try {
    return new Set(fs.readFileSync(path.join(agentDir, "archive", "notes", RESTORED_LIST), "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
  } catch {
    return new Set();
  }
}

/**
 * Откат переноса в три слоя: хвост страницы после блока jarvis:auto возвращается из её копии в before-layers.md байт в
 * байт (значения хранилища в копии закрыты — вернутся «[ключ]»). Нынешние заметки перед этим дописываются в архив
 * страницы, сама страница — в список RESTORED_LIST. slugs не задан — все страницы, у которых есть копия.
 */
export function restoreNotes(agentDir: string, slugs?: string[], now = new Date()): { restored: string[]; missing: string[] } {
  const copies = beforeLayersCopies(agentDir);
  const out = { restored: [] as string[], missing: [] as string[] };
  const listed = restoredPages(agentDir);
  for (const slug of slugs ?? [...copies.keys()]) {
    const copy = copies.get(slug);
    const file = path.join(agentDir, "projects", `${slug}.md`);
    const page = copy !== undefined && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const i = page.indexOf(AUTO_END);
    if (copy === undefined || i === -1) {
      out.missing.push(slug);
      continue;
    }
    const cur = page.slice(i + AUTO_END.length);
    // сначала архив и список, потом страница: обрыв посередине ничего не теряет, повтор отката безвреден
    if (cur.trim() && cur !== copy) toArchive(agentDir, slug, pageArchiveIntro(slug), `${day(now)} — заметки перед возвратом к виду до слоёв`, cur);
    if (!listed.has(slug)) {
      const list = path.join(agentDir, "archive", "notes", RESTORED_LIST);
      if (!fs.existsSync(list)) fs.writeFileSync(list, "# Страницы, возвращённые к виду до слоёв (node core/memory.ts restore). Уборка их не трогает; удали строку — страница снова под уборкой.\n");
      fs.appendFileSync(list, `${slug}\n`);
      listed.add(slug);
    }
    writeAtomic(file, page.slice(0, i + AUTO_END.length) + copy);
    out.restored.push(slug);
  }
  return out;
}

const pageArchiveIntro = (slug: string) => `# Архив заметок — ${slug}\n\nСюда ядро дописывает то, что ушло со страницы agent/projects/${slug}.md. Новое — внизу.\n`;
/** Отпечаток состояния, из которого ушёл блок архива: повтор из того же состояния (обрыв записи) второй блок не пишет. */
const print = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

export interface PageTidy {
  file: string;
  before: number;
  after: number;
  migrated: boolean;
  moved: number;
}

export interface Tidy {
  /** Сколько закрытых задач ушло из «Сделано» в архив и скольким закрытым без даты поставлена сегодняшняя. */
  tasksRemoved: number;
  tasksStamped: number;
  /** Страницы, которые уборка изменила. */
  pages: PageTidy[];
  /** Что код коротким не оставит: «Сейчас» больше NOW_MAX, «Действующие решения» больше DECISIONS_MAX. */
  asks: { file: string; layer: "now" | "decisions"; kb: number }[];
  /** Файлы, которые уборка не смогла записать: остались как были, следующая уборка попробует снова. */
  errors: { file: string; message: string }[];
}

/** Ошибка записи не глотается: в журнал ядра и в итог уборки (оттуда — строкой ведущему). */
function failed(errors: Tidy["errors"], file: string, e: unknown) {
  const message = (e as Error)?.message ?? String(e);
  errors.push({ file, message });
  console.warn(`[memory] ${file}: уборка не смогла записать — ${message}`);
}

/**
 * Архив пишется раньше страницы или файла задач, блок помечен отпечатком исходного файла до уборки. Обрыв между записью
 * архива и источника оставляет записи в двух местах; повтор уборки из того же, байт в байт, источника видит свой
 * отпечаток и второй блок не пишет. Источник изменился — это уже другой блок, он пишется целиком: совпадение текста
 * записей с архивными (короткая запись внутри длинной, две одинаковые записи) пропуском не считается.
 * Приёмка 2026-12-03: сверка по подстроке теряла запись, целиком входящую в уже архивную.
 */
const archived = (file: string, mark: string) => fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(mark);

/**
 * Уборка «Сделано» без модели: закрытые больше недели назад задачи — в agent/archive/tasks-done-ГГГГ-ММ.md (значения
 * хранилища закрыты), закрытой без даты ставится сегодняшняя (через неделю уйдёт и она). Файла задач нет — нечего.
 */
export function pruneTasks(agentDir: string, now = new Date(), errors: Tidy["errors"] = []): { removed: number; stamped: number } {
  const month = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
  const file = path.join(agentDir, "TASKS.md");
  if (!fs.existsSync(file)) return { removed: 0, stamped: 0 };
  try {
    const md = fs.readFileSync(file, "utf8");
    const pruned = pruneDone(md, now);
    if (pruned.md === md) return { removed: 0, stamped: 0 };
    if (pruned.removed.length) {
      const archive = path.join(agentDir, "archive");
      fs.mkdirSync(archive, { recursive: true });
      const done = path.join(archive, `tasks-done-${month}.md`);
      const mark = `<!-- убрано из TASKS.md ${day(now)} · ${print(md)} -->`;
      if (!archived(done, mark)) fs.appendFileSync(done, `${mark}\n${pruned.removed.map(maskVault).join("\n")}\n`);
    }
    writeAtomic(file, pruned.md);
    return { removed: pruned.removed.length, stamped: pruned.stamped };
  } catch (e) {
    failed(errors, "TASKS.md", e);
    return { removed: 0, stamped: 0 };
  }
}

/**
 * Страницы проектов: раскладка по слоям (строки вне слоёв — при любой уборке; перед первой раскладкой — полная копия
 * заметок в before-layers.md, одна на страницу) и обрезка хроники. Архив пишется раньше страницы и без повторов.
 * Страница без блока jarvis:auto пропускается (её чинит сборщик, core/pages.ts), возвращённая откатом — тоже.
 */
export function tidyPages(agentDir: string, now = new Date(), errors: Tidy["errors"] = []): Pick<Tidy, "pages" | "asks"> {
  const out: Pick<Tidy, "pages" | "asks"> = { pages: [], asks: [] };
  const restored = restoredPages(agentDir);
  const dir = path.join(agentDir, "projects");
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  } catch {
    return out; // папки страниц нет
  }
  for (const f of files) {
    try {
      const file = path.join(dir, f);
      const page = fs.readFileSync(file, "utf8");
      const i = page.indexOf(AUTO_END);
      if (i === -1) continue;
      const slug = f.slice(0, -3);
      const head = page.slice(0, i + AUTO_END.length);
      const raw = page.slice(i + AUTO_END.length);
      const old = raw.trim();
      if (restored.has(slug)) continue;
      let notes = layoutNotes(old).trim();
      const migrated = notes !== old;
      // копия «как было» — перед первой раскладкой, в том числе страницы с заголовком слоя, поставленным руками; одна
      // на страницу и навсегда: повторная раскладка и обрыв её не трогают и не дублируют
      if (migrated && leadLines(old).some((l) => l.trim()) && !beforeLayersCopies(agentDir).has(slug)) writeCopy(agentDir, slug, raw, now);
      const cut = trimChronicle(notes, slug);
      if (cut.moved.length) {
        const title = `${day(now)} — ушло из хроники · ${print(raw)}`;
        if (!archived(path.join(agentDir, "archive", "notes", `${slug}.md`), `\n## ${title}\n`)) toArchive(agentDir, slug, pageArchiveIntro(slug), title, cut.moved.join("\n"));
      }
      notes = cut.notes.trim();
      if (notes !== old) {
        writeAtomic(file, `${head}\n\n${notes}\n`);
        out.pages.push({ file: `projects/${f}`, before: bytes(old), after: bytes(notes), migrated, moved: cut.moved.length });
      }
      const nowKb = layerSize(notes, "now");
      if (nowKb > NOW_MAX) out.asks.push({ file: `projects/${f}`, layer: "now", kb: Math.round(nowKb / 100) / 10 });
      const dec = layerSize(notes, "decisions");
      if (dec > DECISIONS_MAX) out.asks.push({ file: `projects/${f}`, layer: "decisions", kb: Math.round(dec / 100) / 10 });
    } catch (e) {
      failed(errors, `projects/${f}`, e);
    }
  }
  return out;
}

/** Вся уборка памяти кодом. Сбой записи не мешает пересменке и ходу: он в журнале ядра и в errors. */
export function tidyMemory(agentDir: string, now = new Date()): Tidy {
  const errors: Tidy["errors"] = [];
  const t = pruneTasks(agentDir, now, errors);
  return { tasksRemoved: t.removed, tasksStamped: t.stamped, ...tidyPages(agentDir, now, errors), errors };
}

// ---------- Нить разговора ----------
// Короткий файл на ведущего: что сейчас действует, а что отменено. Ведущий перезаписывает его, когда сменилась тема или
// владелец что-то решил или отменил, — в обычном ходе, пока кэш тёплый. Пакет пересменки (core/handoff.ts) ставит нить
// в начало, а ходы до её последней записи несёт коротко: по ней новый разговор понимает, что в силе.

/** Предел нити по правилу ведущего; в пакет идёт с запасом, длиннее — середина сокращается. */
export const THREAD_MAX = 2000;
export const THREAD_FIELDS = ["Цель сейчас", "Действующие решения владельца", "Переиграно или отвергнуто — почему", "Открытые хвосты и ожидания", "Ключевые файлы"] as const;
export const threadPath = (leadId: string) => `agent/threads/${leadId}.md`;

/** Нить ведущего: текст и время последней записи. null — файла нет или в нём одни заголовки. */
export function readThread(agentDir: string, leadId: string): { text: string; at: number } | null {
  try {
    const file = path.join(agentDir, "threads", `${leadId}.md`);
    const text = fs.readFileSync(file, "utf8").trim();
    if (!text.split(/\r?\n/).some((l) => l.trim() && !/^#/.test(l.trim()))) return null;
    return { text, at: fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

/** Поле нити по заголовку «## <поле>»: строки до следующего заголовка, без пустых и маркеров списка. */
export function threadField(text: string, field: (typeof THREAD_FIELDS)[number]): string[] {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^#{1,3}\s/.test(l) && l.replace(/^#+\s*/, "").trim().toLowerCase().startsWith(field.toLowerCase()));
  if (at === -1) return [];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (/^#{1,3}\s/.test(l)) break;
    const s = l.replace(/^\s*[-*]\s+/, "").trim();
    if (s) out.push(s);
  }
  return out;
}

/** Что ведущему сделать с памятью в ближайшем ходе. Пустая строка — нечего. */
export function tidyPrompt(t: Tidy | null): string {
  if (!t) return "";
  const lines: string[] = [];
  const now = t.asks.filter((a) => a.layer === "now");
  const dec = t.asks.filter((a) => a.layer === "decisions");
  if (now.length)
    lines.push(
      `Слой «Сейчас» в заметках вырос — перепиши его снимком до ${NOW_MAX / 1000} КБ (Edit, только этот слой): открытые [ждёт] и текущее состояние — по одной короткой строке, закрытое и прошедшее убери, нужное для истории — одной строкой в «Хронику».`,
      ...now.map((a) => `- agent/${a.file} — «Сейчас» ${a.kb} КБ`),
    );
  if (dec.length) lines.push(`«Действующие решения» по возрасту не режутся; если среди них есть отменённые или заменённые — сними их: ${dec.map((a) => `agent/${a.file} (${a.kb} КБ)`).join(", ")}.`);
  if (t.tasksRemoved) lines.push(`Ядро убрало из «Сделано» в agent/TASKS.md задач, закрытых больше недели назад: ${t.tasksRemoved}. Они лежат в agent/archive/; возвращать их не нужно.`);
  if (t.errors?.length) lines.push(`Уборка памяти не смогла записать: ${t.errors.map((e) => `agent/${e.file} (${e.message})`).join("; ")}. Эти файлы остались как были; если строка повторится, скажи владельцу.`);
  return lines.join("\n");
}

// Запуск без ядра и модели (из папки app). Папка памяти — --dir <путь>, по умолчанию та же, что у ядра.
//   node core/memory.ts tidy --dir C:\temp\agent         — уборка, как с первым ходом дня: задачи, слои, хроника
//   node core/memory.ts restore                          — откат переноса: все страницы, у которых есть копия
//   node core/memory.ts restore --dir C:\temp\agent acme  — только названные
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const args = process.argv.slice(3);
  const at = args.indexOf("--dir");
  const dir = at === -1 ? paths.memory : path.resolve(args[at + 1] ?? ".");
  const names = args.filter((_, i) => at === -1 || (i !== at && i !== at + 1));
  if (process.argv[2] === "tidy") {
    const t = tidyMemory(dir);
    console.log(`Папка ${dir}. Задач убрано ${t.tasksRemoved}, датировано ${t.tasksStamped}. Страниц изменено ${t.pages.length}: ${t.pages.map((p) => `${p.file} ${p.before}→${p.after} Б${p.migrated ? ", разложена" : ""}${p.moved ? `, ушло записей ${p.moved}` : ""}`).join("; ") || "нет"}.`);
    if (t.asks.length) console.log(tidyPrompt({ ...t, tasksRemoved: 0, errors: [] }));
    if (t.errors.length) (console.log(`Ошибки записи: ${t.errors.map((e) => `${e.file} — ${e.message}`).join("; ")}`), (process.exitCode = 1));
  } else if (process.argv[2] === "restore") {
    const r = restoreNotes(dir, names.length ? names : undefined);
    console.log(`Папка ${dir}. Возвращены заметки страниц: ${r.restored.length}${r.restored.length ? ` (${r.restored.join(", ")})` : ""}.${r.missing.length ? ` Нет копии или страницы: ${r.missing.join(", ")}.` : ""}`);
  } else console.log("Команды: tidy | restore [страницы]; папка памяти — --dir <путь>");
}
