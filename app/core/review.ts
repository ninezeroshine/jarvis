// Разбор «От тебя»: правило, по которому отметка владельца решает судьбу пункта раздела «Жду», и текст сообщения
// Джарвису. Без Node и DOM: этот же файл читает панель (web/src/views/Waiting.tsx), чтобы итог до отправки считался
// тем же правилом, что в ядре. Ядро клиенту не верит и считает заново.
//
// Правило: отметка без слов решается кодом — «Сделано» и «Уже не актуально» ядро закрывает само, «Не сделано» оставляет
// пункт как был; всё, где владелец сказал слова или выбрал вариант ответа пункта, уходит ведущему одним сообщением —
// там нужно суждение. Ведущий — автор пункта (помощник), а пункт без автора — Джарвису (addressee). Варианты ответа
// у пункта пишет ведущий (инструмент tasks), формат — вопросы листа опроса.
import { fail } from "./errors.ts";
import { SURVEY, answerLines, type SurveyAnswer, type SurveyQuestion } from "./survey.ts";

export const VERDICTS = ["done", "todo", "drop"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const VERDICT_LABEL: Record<Verdict, string> = { done: "Сделано", todo: "Не сделано, ещё нужно", drop: "Уже не актуально" };

/** Слова владельца к одному пункту — тот же предел, что у своего ответа на листе опроса. */
export const REVIEW_NOTE = 1500;
/** Пунктов в одной отправке: «Жду» сейчас на 52 пункта, запас — вдвое с лишним. */
export const REVIEW_MAX = 200;
/** Вопросов с вариантами у одного пункта «Жду»: пункт бывает из нескольких шагов, больше трёх — уже лист опроса. */
export const ASK_MAX = 3;
/** Строка пункта длиннее этого — не строка TASKS.md, а мусор в запросе. */
const TEXT_MAX = 4000;

/** «jarvis» — уходит ведущему со словами: Джарвису или помощнику-автору пункта (addressee). */
export type Bucket = "close" | "jarvis" | "keep";

/** Ведущий, как его знает разбор: id и имя. Первым в списке — Джарвис. */
export interface ReviewLead {
  id: string;
  name: string;
}

/**
 * Кому уходит пункт со словами: открытому помощнику, чьё имя стоит автором пункта (без учёта регистра), иначе первому
 * в списке — Джарвису. Пункт без автора, пункт закрытого помощника и пункт с незнакомым именем — Джарвису: его кроме
 * Джарвиса разобрать некому. leads — открытые ведущие, первым Джарвис.
 */
export function addressee<L extends ReviewLead>(author: string | null | undefined, leads: readonly L[]): L {
  const low = author?.trim().toLowerCase();
  return (low && leads.slice(1).find((l) => l.name.toLowerCase() === low)) || leads[0]!;
}

/** Куда идёт пункт: закроет ядро, уйдёт Джарвису или останется. Пробелы по краям слов не в счёт; answered — есть ответ на вариант. */
export function bucketOf(verdict: Verdict | undefined, note: string | undefined, answered = false): Bucket {
  if (note?.trim() || answered) return "jarvis";
  return verdict === "done" || verdict === "drop" ? "close" : "keep";
}

export interface ReviewEntry {
  text: string;
  verdict?: Verdict;
  note?: string;
  /** Ответы на варианты пункта; ядро сверяет их с вариантами из своего файла. */
  answers?: SurveyAnswer[];
}

export const entryBucket = (e: ReviewEntry) => bucketOf(e.verdict, e.note, !!e.answers?.length);

export function countBuckets(entries: ReviewEntry[]): Record<Bucket, number> {
  const out: Record<Bucket, number> = { close: 0, jarvis: 0, keep: 0 };
  for (const e of entries) out[entryBucket(e)]++;
  return out;
}

/**
 * Тело POST /api/tasks/review. Неизвестная отметка, повтор пункта, длинные слова, ответы не той формы — отказ 400,
 * ничего не тронуто. Ответы здесь проверяются только по форме: сверку с вариантами пункта делает ядро по своему файлу.
 */
export function checkReview(body: unknown, allowEmpty = false): ReviewEntry[] {
  const raw = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(raw) || (!raw.length && !allowEmpty)) throw fail("Нет пунктов разбора");
  if (raw.length > REVIEW_MAX) throw fail(`Больше ${REVIEW_MAX} пунктов за раз`);
  const seen = new Set<string>();
  return raw.map((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    if (typeof r.text !== "string" || !r.text.trim() || r.text.length > TEXT_MAX) throw fail("Пункт без текста");
    if (seen.has(r.text)) throw fail("Пункт повторяется");
    seen.add(r.text);
    if (r.verdict !== undefined && !(VERDICTS as readonly unknown[]).includes(r.verdict)) throw fail("Неизвестная отметка");
    if (r.note !== undefined && typeof r.note !== "string") throw fail("Слова — не текст");
    const note = typeof r.note === "string" ? r.note.trim() : "";
    if (note.length > REVIEW_NOTE) throw fail(`Слова к пункту длиннее ${REVIEW_NOTE} знаков`);
    let answers: SurveyAnswer[] | undefined;
    if (r.answers !== undefined) {
      if (!Array.isArray(r.answers) || r.answers.length > ASK_MAX) throw fail("Ответы на варианты — не список");
      answers = r.answers.map((a) => {
        const v = (a ?? {}) as Record<string, unknown>;
        if (typeof v.q !== "string" || !Array.isArray(v.picked) || v.picked.some((p) => typeof p !== "string") || v.picked.length > SURVEY.options) throw fail("Ответ на вариант не разобран");
        if (v.own !== undefined && (typeof v.own !== "string" || v.own.length > SURVEY.own)) throw fail(`Свой ответ длиннее ${SURVEY.own} знаков`);
        return { q: v.q, picked: v.picked as string[], ...(typeof v.own === "string" && v.own.trim() ? { own: v.own.trim() } : {}), ...(v.delegated === true ? { delegated: true } : {}) };
      });
    }
    return { text: r.text, ...(r.verdict ? { verdict: r.verdict as Verdict } : {}), ...(note ? { note } : {}), ...(answers?.length ? { answers } : {}) };
  });
}

// ---------- Сохранённый разбор ----------
// «Сохранить» вместо «Отправить»: пункты без слов ядро закрывает сразу (модель им не нужна), а пункты со словами ждут
// следующего сообщения владельца своему ведущему и уходят с ним одним ходом. Лежат рядом с файлом задач
// (TASKS-saved.json), поэтому переживают и перезагрузку страницы, и перезапуск ядра.

/** Сохранённый пункт: что уйдёт ведущему, варианты пункта (для текста) и id ведущего на момент сохранения. */
export interface SavedEntry extends ReviewEntry {
  lead: string;
  ask?: SurveyQuestion[];
}

/** Пункт, который ядро закрыло при сохранении: ведущий узнает о нём в хвосте блока вместе с сохранёнными пунктами. */
export interface SavedClosed {
  key?: string;
  title: string;
  verdict: Verdict;
  lead: string;
}

export interface SavedReview {
  items: SavedEntry[];
  closed: SavedClosed[];
}

export const emptySaved = (): SavedReview => ({ items: [], closed: [] });

/** Ведущий сохранённого пункта сейчас: открытый — он сам, закрытый или неизвестный — Джарвис (первый в списке). */
export const savedLead = (id: string, open: readonly string[]): string => (open.includes(id) ? id : open[0]!);

/**
 * Запись с диска к виду: битое выбрасывается по одной записи, а не целиком. Ответы и варианты уже сверены ядром при
 * сохранении, здесь — только форма.
 */
export function readSavedJson(v: unknown): SavedReview {
  const out = emptySaved();
  const r = (v ?? {}) as { items?: unknown; closed?: unknown };
  const str = (x: unknown) => typeof x === "string" && !!x;
  if (Array.isArray(r.items))
    for (const x of r.items as Record<string, unknown>[]) {
      if (!x || !str(x.text) || !str(x.lead) || out.items.some((i) => i.text === x.text)) continue;
      const verdict = (VERDICTS as readonly unknown[]).includes(x.verdict) ? (x.verdict as Verdict) : undefined;
      const note = typeof x.note === "string" && x.note.trim() ? x.note.trim().slice(0, REVIEW_NOTE) : undefined;
      const answers = Array.isArray(x.answers) && x.answers.length ? (x.answers as SurveyAnswer[]) : undefined;
      const ask = Array.isArray(x.ask) && x.ask.length ? (x.ask as SurveyQuestion[]) : undefined;
      if (!note && !answers) continue;
      out.items.push({ text: x.text as string, lead: x.lead as string, ...(verdict ? { verdict } : {}), ...(note ? { note } : {}), ...(answers ? { answers } : {}), ...(ask ? { ask } : {}) });
    }
  if (Array.isArray(r.closed))
    for (const x of r.closed as Record<string, unknown>[])
      if (x && str(x.title) && str(x.lead) && (x.verdict === "done" || x.verdict === "drop"))
        out.closed.push({ title: x.title as string, verdict: x.verdict, lead: x.lead as string, ...(typeof x.key === "string" && /^[a-f0-9]{24}$/.test(x.key) ? { key: x.key } : {}) });
  return out;
}

/** Закрытые ядром пункты держатся, только пока у их ведущего есть сохранённые пункты: без них ведущему не уходит ничего. */
export function tidySaved(s: SavedReview, open: readonly string[]): SavedReview {
  const told = new Set(s.items.map((i) => savedLead(i.lead, open)));
  return { items: s.items, closed: s.closed.filter((c) => told.has(savedLead(c.lead, open))) };
}

/** Сохранённое ведущему id: его пункты и закрытые ядром его пункты (закрытый помощник сводится к Джарвису). */
export function savedFor(s: SavedReview, id: string, open: readonly string[]): SavedReview {
  return { items: s.items.filter((i) => savedLead(i.lead, open) === id), closed: s.closed.filter((c) => savedLead(c.lead, open) === id) };
}

/**
 * Сообщение владельца вместе с сохранённым разбором: сначала его текст, за чертой — обычный блок разбора. shown — что
 * видно в ленте: текст владельца и короткая строка о разборе, а не весь блок.
 */
export function withSaved(text: string, s: SavedReview): { body: string; shown: string } {
  const block = reviewMessage(s.items, s.closed);
  const line = `Разбор «От тебя» · пунктов: ${s.items.length}${s.closed.length ? ` · закрыто ядром: ${s.closed.length}` : ""}`;
  return text.trim() ? { body: `${text}\n\n---\n\n${block}`, shown: `${text}\n\n+ ${line}` } : { body: block, shown: line };
}

/** Название пункта для строк итога: без разметки. */
export const plainTitle = (t: string) => t.replace(/\s*<!--jarvis:[a-f0-9]{24}-->\s*$/, "").replace(/\*\*/g, "").replace(/`/g, "").replace(/^Владелец:\s*/i, "").trim();

/**
 * Сообщение Джарвису: пункт дословно — отметка — ответы на варианты (вопрос, «Выбрано», свои слова дословно) — слова
 * владельца дословно; в конце — что ядро уже закрыло само. Собирает код, модель его не пересказывает.
 */
export function reviewMessage(toJarvis: (ReviewEntry & { ask?: SurveyQuestion[] })[], closed: { title: string; verdict: Verdict }[]): string {
  const items = toJarvis.map((e, i) => {
    const asked = e.ask?.length && e.answers?.length ? ["   Варианты пункта:", ...answerLines({ questions: e.ask }, { answers: e.answers }, "review").map((l) => `   ${l}`)] : [];
    return [`${i + 1}. ${e.text}`, `   Отметка: ${e.verdict ? VERDICT_LABEL[e.verdict] : "без отметки"}`, ...asked, ...(e.note ? [`   Мои слова: «${e.note}»`] : [])].join("\n");
  });
  const done = closed.filter((c) => c.verdict === "done").map((c) => `«${plainTitle(c.title)}»`);
  const drop = closed.filter((c) => c.verdict === "drop").map((c) => `«${plainTitle(c.title)}»`);
  const tail = closed.length
    ? `Ядро уже закрыло само (отметка без слов) — ${closed.length}: ${[done.length ? `сделано: ${done.join("; ")}` : "", drop.length ? `не актуально: ${drop.join("; ")}` : ""].filter(Boolean).join("; ")}. Эти пункты не трогай.`
    : "Ядро само ничего не закрыло.";
  const anyAsk = toJarvis.some((e) => e.answers?.length);
  return [
    `Разбор «От тебя» — мои отметки по пунктам раздела «Жду». Обработай всё разом и ответь мне коротким итогом: что закрыл, что снял, что обновил, что запускаешь.`,
    `Как читать: «Сделано» — закрой пункт (tasks done) с учётом моих слов; «Уже не актуально» — сними (tasks drop); «Не сделано, ещё нужно» — пункт остаётся: обнови его текст по моим словам (tasks replace) или сделай, что сказано; «без отметки» — мои слова о пункте, реши сам.`,
    ...(anyAsk
      ? ["«Варианты пункта» — что вышло по пункту, выбрано из твоих вариантов исходов. Ядро такие пункты не закрывало: по выбранному реши сам — закрыть, снять, обновить пункт (replace, с новыми вариантами, если исход ещё открыт) или запустить работу."]
      : []),
    "",
    items.join("\n\n"),
    "",
    tail,
  ].join("\n");
}
