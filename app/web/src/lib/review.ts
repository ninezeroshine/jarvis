// Разбор «От тебя»: черновик отметок, группы по проектам и итог до отправки. Без DOM: проверяется в core/check.ts.
// Правило «куда идёт пункт» одно на ядро и панель — core/review.ts; ядро всё равно считает заново.
//
// Черновик ключуется текстом пункта целиком (так ядро ищет строку) и живёт в localStorage. Пока список задач не пришёл
// или пункт исчез из «Жду», отметки к нему не стираются: чистит их только ответ ядра на отправку.
import { REVIEW_NOTE, VERDICTS, addressee, bucketOf, plainTitle, savedLead, type Bucket, type ReviewEntry, type ReviewLead, type Verdict } from "../../../core/review.ts";
import type { SurveyQuestion, TaskLine } from "./types.ts";
import { cleanDraft, draftEmpty, emptyDraft, replyBody, type SurveyDraft } from "./survey.ts";

export { REVIEW_NOTE, VERDICT_LABEL, addressee, bucketOf, plainTitle, type Bucket, type ReviewLead, type Verdict } from "../../../core/review.ts";

export const REVIEW_KEY = "jarvis:review";

/** Пункт так, как его видит разбор: текст целиком и варианты ответа, если Джарвис их приложил. */
type Item = Pick<TaskLine, "text" | "ask">;

export interface ReviewDraft {
  verdict: Record<string, Verdict>;
  note: Record<string, string>;
  /** Выбор по вариантам ответа пункта — черновик листа опроса на каждый пункт. С вопросами сверяется при чтении. */
  ask: Record<string, AskDraft>;
}

/**
 * Выбор по вариантам пункта и подпись вопросов, на которые он ставился. id вариантов позиционные (q1, a, b…): Джарвис
 * переписал варианты при том же тексте пункта — без подписи выбор молча переехал бы на другой вариант с тем же номером.
 */
export type AskDraft = SurveyDraft & { sig?: string };

/** Подпись вопросов пункта: тексты вопросов, вид и подписи вариантов. */
export const askSig = (qs: SurveyQuestion[]) => JSON.stringify(qs.map((q) => [q.text, q.kind, q.options.map((o) => o.label)]));

/** Выбор, сверенный с нынешними вопросами пункта: подпись не та — выбора нет. */
export const askDraft = (raw: AskDraft | undefined, qs: SurveyQuestion[]): SurveyDraft => (!raw || (raw.sig !== undefined && raw.sig !== askSig(qs)) ? emptyDraft() : cleanDraft(raw, qs));

export const emptyReview = (): ReviewDraft => ({ verdict: {}, note: {}, ask: {} });

/** Черновик из localStorage. Битая запись — пустой черновик; чужая отметка выбрасывается, слова обрезаются по пределу. */
export function readReview(raw: string | null): ReviewDraft {
  const d = emptyReview();
  if (!raw) return d;
  try {
    const v = JSON.parse(raw) as Partial<ReviewDraft>;
    for (const [k, x] of Object.entries(v.verdict ?? {})) if ((VERDICTS as readonly unknown[]).includes(x)) d.verdict[k] = x as Verdict;
    for (const [k, x] of Object.entries(v.note ?? {})) if (typeof x === "string" && x) d.note[k] = x.slice(0, REVIEW_NOTE);
    // вопросов пункта здесь нет (список мог ещё не прийти): форма проверяется сейчас, варианты — при показе и отправке
    for (const [k, x] of Object.entries(v.ask ?? {})) {
      if (!x || typeof x !== "object") continue;
      const s: AskDraft = emptyDraft();
      for (const [q, p] of Object.entries(x.picked ?? {})) if (Array.isArray(p)) s.picked[q] = p.filter((o) => typeof o === "string");
      for (const [q, o] of Object.entries(x.own ?? {})) if (typeof o === "string") s.own[q] = o;
      if (typeof x.sig === "string") s.sig = x.sig;
      if (!draftEmpty(s)) d.ask[k] = s;
    }
  } catch {
    // запись повреждена — начинаем с чистого листа
  }
  return d;
}

export const reviewEmpty = (d: ReviewDraft) => !Object.keys(d.verdict).length && !Object.values(d.note).some((s) => s.trim()) && !Object.values(d.ask).some((s) => !draftEmpty(s));

/** Выбор по вариантам пункта, сверенный с его нынешними вопросами. Пункт без вариантов — пустой черновик. */
export const askOf = (d: ReviewDraft, t: Item): SurveyDraft => (t.ask?.length ? askDraft(d.ask[t.text], t.ask) : emptyDraft());

/** Ответы на варианты пункта, которые уйдут в ядро: только отвеченные вопросы, «Реши сам» на пункте нет. */
export const answersOf = (d: ReviewDraft, t: Item) => (t.ask?.length ? replyBody(t.ask, askOf(d, t)).answers.filter((a) => !("delegated" in a)) : []);

/** Изменить выбор по вариантам пункта (то же действие, что на листе опроса); выбор запоминает подпись вопросов. */
export function setAsk(d: ReviewDraft, text: string, qs: SurveyQuestion[], next: (s: SurveyDraft) => SurveyDraft): ReviewDraft {
  const s = next(askDraft(d.ask[text], qs));
  const ask = { ...d.ask };
  if (draftEmpty(s)) delete ask[text];
  else ask[text] = { ...s, sig: askSig(qs) };
  return { ...d, ask };
}

/** Пункт разобран: есть отметка, слова или выбранный вариант. */
export const isMarked = (d: ReviewDraft, t: Item) => !!d.verdict[t.text] || !!d.note[t.text]?.trim() || answersOf(d, t).length > 0;

/** Клик по отметке: та же — снять, другая — поставить. */
export function toggleVerdict(d: ReviewDraft, text: string, v: Verdict | null): ReviewDraft {
  const verdict = { ...d.verdict };
  if (v === null || verdict[text] === v) delete verdict[text];
  else verdict[text] = v;
  return { ...d, verdict };
}

export function setNote(d: ReviewDraft, text: string, note: string): ReviewDraft {
  const next = { ...d.note };
  if (note) next[text] = note.slice(0, REVIEW_NOTE);
  else delete next[text];
  return { ...d, note: next };
}

/** «Остальные в группе — …»: ставит отметку только пунктам без отметки; поставленное владельцем не перебивает. */
export function markRest(d: ReviewDraft, texts: string[], v: Verdict): ReviewDraft {
  const verdict = { ...d.verdict };
  for (const t of texts) if (!verdict[t]) verdict[t] = v;
  return { ...d, verdict };
}

/** Снять отметки и слова у группы. */
export function clearGroup(d: ReviewDraft, texts: string[]): ReviewDraft {
  const verdict = { ...d.verdict };
  const note = { ...d.note };
  const ask = { ...d.ask };
  for (const t of texts) delete verdict[t], delete note[t], delete ask[t];
  return { verdict, note, ask };
}

/**
 * Пункты «Жду» по одному на текст: черновик и ядро узнают пункт по тексту целиком, и две одинаковые строки дали бы
 * повтор в запросе (отказ ядра на весь лист). Ядро закроет одну из них; вторая останется и встанет в лист следующим разом.
 */
export function uniqueItems<T extends Pick<TaskLine, "text">>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((t) => !seen.has(t.text) && (seen.add(t.text), true));
}

/** Что уйдёт в ядро: пункты из нынешнего списка с отметкой, словами или выбранным вариантом. */
export function reviewEntries(d: ReviewDraft, items: Item[]): ReviewEntry[] {
  return uniqueItems(items)
    .filter((t) => isMarked(d, t))
    .map((t) => {
      const answers = answersOf(d, t);
      return {
        text: t.text,
        ...(d.verdict[t.text] ? { verdict: d.verdict[t.text] } : {}),
        ...(d.note[t.text]?.trim() ? { note: d.note[t.text]!.trim() } : {}),
        ...(answers.length ? { answers } : {}),
      };
    });
}

export const fateOf = (d: ReviewDraft, t: Item): Bucket => bucketOf(d.verdict[t.text], d.note[t.text], answersOf(d, t).length > 0);

/** Итог до отправки по нынешнему списку: закроет ядро, уйдёт Джарвису, останется; разобрано — с отметкой, словами или вариантом. */
export function tally(d: ReviewDraft, items: Item[]): Record<Bucket, number> & { marked: number; total: number } {
  const out = { close: 0, jarvis: 0, keep: 0, marked: 0, total: items.length };
  for (const t of items) {
    out[fateOf(d, t)]++;
    if (isMarked(d, t)) out.marked++;
  }
  return out;
}

/** Джарвис, пока снимок ведущих не пришёл: тогда каждый пункт со словами идёт ему, как до помощников. */
const ONLY_SENIOR: ReviewLead[] = [{ id: "jarvis", name: "Джарвис" }];

/** Кому уйдёт пункт со словами — тем же правилом, что в ядре (addressee): автору-помощнику, иначе Джарвису. */
export const leadFor = <L extends ReviewLead>(t: Pick<TaskLine, "author">, leads: readonly L[]): ReviewLead => addressee(t.author, leads.length ? leads : ONLY_SENIOR);

/** Кому, дательным: имя помощника не склоняем — «помощнику <имя>». */
export const toWhom = (l: ReviewLead) => (l.id === "jarvis" ? "Джарвису" : `помощнику ${l.name}`);

/** Пункты со словами по адресатам, в порядке списка ведущих: Джарвис первым. */
export function recipients(d: ReviewDraft, items: (Item & Pick<TaskLine, "author">)[], leads: readonly ReviewLead[]): { lead: ReviewLead; count: number }[] {
  const out = new Map<string, { lead: ReviewLead; count: number }>();
  for (const t of items) {
    if (fateOf(d, t) !== "jarvis") continue;
    const lead = leadFor(t, leads);
    const x = out.get(lead.id) ?? out.set(lead.id, { lead, count: 0 }).get(lead.id)!;
    x.count++;
  }
  const order = (leads.length ? leads : ONLY_SENIOR).map((l) => l.id);
  return [...out.values()].sort((a, b) => order.indexOf(a.lead.id) - order.indexOf(b.lead.id));
}

/** После ответа ядра: отметки отправленных пунктов больше не нужны (в том числе не найденных — ядро их назвало). */
export function dropSent(d: ReviewDraft, texts: string[]): ReviewDraft {
  return clearGroup(d, texts);
}

export interface ReviewGroup {
  /** Проект без учёта регистра: [[Jarvis]] и [[jarvis]] — одна группа. Пусто — «Без проекта». */
  key: string;
  label: string;
  items: TaskLine[];
}

/**
 * Группы по проектам: больше пунктов — выше, «Без проекта» — последней. Внутри — старые сверху: что ждёт дольше,
 * то скорее выполнено или устарело. Подпись группы — имя проекта из списка панели, иначе как написано в первом пункте.
 */
export function groupTasks(items: TaskLine[], nameOf: (key: string) => string | null = () => null): ReviewGroup[] {
  const by = new Map<string, TaskLine[]>();
  for (const t of items) {
    const key = t.project?.trim().toLowerCase() ?? "";
    by.set(key, [...(by.get(key) ?? []), t]);
  }
  const age = (t: TaskLine) => t.since ?? "9999";
  return [...by.entries()]
    .map(([key, list]) => ({ key, label: key ? (nameOf(key) ?? list[0]!.project!.trim()) : "Без проекта", items: [...list].sort((a, b) => age(a).localeCompare(age(b))) }))
    .sort((a, b) => (!a.key ? 1 : !b.key ? -1 : b.items.length - a.items.length || a.label.localeCompare(b.label, "ru")));
}

/** Сколько дней пункт ждёт: по «с ГГГГ-ММ-ДД», в местных сутках. */
export function waitedDays(since: string | null, now = new Date()): number | null {
  const m = since?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.round((today.getTime() - start.getTime()) / 86400e3));
}

/** Хвост строки после жирного названия — без проекта, «с даты» и срока: они показаны отдельно. */
export function restOf(t: Pick<TaskLine, "text">): string {
  const after = t.text.replace(/^\*\*.+?\*\*/, "").replace(/\s*<!--jarvis:[a-f0-9]{24}-->\s*$/, "");
  if (after === t.text) return "";
  return plainTitle(after.replace(/\[\[[^\]]+\]\]/g, "").replace(/(?:^|[\s,—])от «[^«»]+»(?=,)/, "").replace(/(?:^|[\s,])(?:с|срок) \d{4}-\d{2}-\d{2}/g, "").replace(/^[\s—,.-]+|[\s—,.-]+$/g, ""));
}

/** Ответ ядра на отправку разбора. */
export interface ReviewResult {
  id: string | null;
  closed: { title: string; verdict: Verdict }[];
  sent: number;
  kept: number;
  missing: string[];
  /** Кому ушли пункты со словами — только когда среди адресатов есть помощник. */
  to?: { id: string; name: string; count: number }[];
  /** Ответ на «Сохранить»: сколько ждёт следующего сообщения, по ведущим (вместе с прежним сохранением). */
  saved?: { id: string; name: string; count: number }[];
}

// ---------- Сохранённый разбор ----------
// Пункт с сохранёнными отметками живёт в ядре (TaskLine.saved), а не в черновике: в лист разбора он не встаёт, пока
// владелец не вернёт его «Поправить». Тогда отметки из ответа ядра ложатся в черновик.

/** Ведущий сохранённого пункта сейчас — тем же правилом, что в ядре (savedLead): закрытый помощник — Джарвис. */
export const savedTo = (t: Pick<TaskLine, "saved">, leads: readonly ReviewLead[]): string | null =>
  t.saved ? savedLead(t.saved.lead, (leads.length ? leads : ONLY_SENIOR).map((l) => l.id)) : null;

/** Сохранённые пункты, которые уйдут с моим сообщением ведущему leadId. */
export const savedForLead = <T extends Pick<TaskLine, "saved">>(items: readonly T[], leadId: string, leads: readonly ReviewLead[]): T[] => items.filter((t) => savedTo(t, leads) === leadId);

/** Вернуть снятые с сохранения пункты в черновик: отметка, слова и выбор по вариантам (с подписью нынешних вопросов). */
export function restoreSaved(d: ReviewDraft, entries: Pick<ReviewEntry, "text" | "verdict" | "note" | "answers">[], items: Item[]): ReviewDraft {
  const next: ReviewDraft = { verdict: { ...d.verdict }, note: { ...d.note }, ask: { ...d.ask } };
  for (const e of entries) {
    if (e.verdict) next.verdict[e.text] = e.verdict;
    else delete next.verdict[e.text];
    if (e.note) next.note[e.text] = e.note.slice(0, REVIEW_NOTE);
    else delete next.note[e.text];
    const qs = items.find((t) => t.text === e.text)?.ask;
    if (!e.answers?.length || !qs?.length) continue;
    const s: AskDraft = { ...emptyDraft(), sig: askSig(qs) };
    for (const a of e.answers) {
      s.picked[a.q] = a.picked;
      if (a.own) s.own[a.q] = a.own;
    }
    next.ask[e.text] = s;
  }
  return next;
}

// ---------- Отправленный разбор ----------
// После «Отправить» пункт со словами или выбранным вариантом остаётся открытым — его разбирает ведущий. След отправки
// (TaskLine.sent) ставит ядро; снимается он, когда ведущий пункт закрыл, снял или переписал, или когда его ход кончился.

/**
 * Ведущий, у которого пункт ждёт разбора: пометка есть, ход не оборвался, ведущий открыт. Иначе null — пункт обычный
 * (оборванный ход — тоже: пункт снова на владельце, с подсказкой).
 */
export const sentLead = (t: Pick<TaskLine, "sent" | "saved">, leads: readonly ReviewLead[]): ReviewLead | null =>
  (!t.saved && t.sent && !t.sent.cut && (leads.length ? leads : ONLY_SENIOR).find((l) => l.id === t.sent!.lead)) || null;
