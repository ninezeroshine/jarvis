// Лист опроса перед задачей: чистые функции без сети и диска. Модель присылает вопросы — normalizeSurvey приводит их
// к листу (пределы, номера, отброшенные «Другое / Реши сам»); владелец присылает ответы — checkReply сверяет их с листом;
// surveyAnswerText собирает текст для Джарвиса кодом, а не пересказом модели. Мини-ТЗ после ответов: normalizeSpec проверяет
// то, что собрала модель (цитаты «твои слова» — дословно), specText и specAnswers собирают первое сообщение исполнителя.
// Проверки — в core/check.ts.
import { fail } from "./errors.ts";

export type SurveyKind = "single" | "multi" | "text";

export interface SurveyOption {
  id: string;
  label: string;
  detail?: string;
}

export interface SurveyQuestion {
  id: string;
  text: string;
  /** Зачем спрашиваю: одна строка под вопросом. */
  why?: string;
  kind: SurveyKind;
  /** У открытого вопроса (text) вариантов нет. */
  options: SurveyOption[];
  /** id рекомендованного варианта; только у выбора. */
  recommended?: string;
  recommendedWhy?: string;
}

/** Ответ на один вопрос. Вопроса нет в списке ответов — владелец его не ответил. */
export interface SurveyAnswer {
  q: string;
  picked: string[];
  own?: string;
  /** «Реши сам»: владелец оставил вопрос Джарвису. */
  delegated?: boolean;
}

export interface SurveyReply {
  answers: SurveyAnswer[];
  /** «Добавить своими словами» в конце листа. */
  extra?: string;
  /** «Остальное реши сам»: отвеченное уходит, новых вопросов в этом опросе не будет. */
  finish?: boolean;
}

export interface SurveySheet {
  title: string;
  intro?: string;
  project?: string;
  questions: SurveyQuestion[];
}

export const SURVEY = {
  questions: 10,
  options: 6,
  title: 80,
  intro: 600,
  text: 300,
  why: 200,
  label: 80,
  detail: 200,
  project: 80,
  /** Свой ответ на вопрос и дополнение владельца. Тело запроса укладывается в общий предел ядра 64 КБ. */
  own: 1500,
  extra: 3000,
} as const;

/** Варианты, которые на листе уже есть сами: своё поле и «Реши сам». */
// \b в JS с кириллицей не работает: конец слова — конец строки или знак после него
const BUILT_IN = /^(друго[ей]|свой (вариант|ответ)|не знаю|реши(те)? сам|на тво[её] усмотрение|вс[её] равно|без разницы)(?=$|[\s.,!?:;()«»"…-])/i;

const cut = (s: unknown, max: number): string => {
  const t = typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/**
 * Лист из того, что прислала модель. clean — маскировка значений хранилища ключей у каждой строки модели.
 * Вопрос с выбором и меньше чем двумя вариантами становится открытым; «рекомендую» остаётся только у выбора.
 * Ни одного годного вопроса — строка с причиной вместо листа.
 */
export function normalizeSurvey(raw: Record<string, unknown>, clean: (s: string) => string = (s) => s): SurveySheet | string {
  const str = (s: unknown, max: number) => clean(cut(s, max));
  const title = str(raw.title, SURVEY.title);
  if (!title) return "У листа нет заголовка: назови задачу, по которой спрашиваешь.";
  const questions = normalizeQuestions(raw.questions, clean);
  if (!questions.length) return "В листе нет ни одного вопроса с текстом.";
  const intro = str(raw.intro, SURVEY.intro);
  const project = str(raw.project, SURVEY.project);
  return { title, ...(intro ? { intro } : {}), ...(project ? { project } : {}), questions };
}

/**
 * Вопросы из того, что прислала модель, — те же правила, что у листа: пределы, номера q1…, варианты a…, «Другое / Реши сам»
 * выброшены, выбор меньше чем из двух — открытый вопрос. max — сколько вопросов берётся (у пункта «Жду» — три).
 */
export function normalizeQuestions(raw: unknown, clean: (s: string) => string = (s) => s, max: number = SURVEY.questions): SurveyQuestion[] {
  const str = (s: unknown, n: number) => clean(cut(s, n));
  const list = Array.isArray(raw) ? raw : [];
  const questions: SurveyQuestion[] = [];
  for (const q of list) {
    if (questions.length >= max) break;
    if (!q || typeof q !== "object") continue;
    const r = q as Record<string, unknown>;
    const text = str(r.text, SURVEY.text);
    if (!text) continue;
    const id = `q${questions.length + 1}`;
    const rawOpts = Array.isArray(r.options) ? r.options : [];
    const options: SurveyOption[] = [];
    // номер рекомендованного варианта — в нумерации модели, до того как ядро выбросит лишние
    let recommended: string | undefined;
    rawOpts.forEach((o, i) => {
      if (options.length >= SURVEY.options || !o || typeof o !== "object") return;
      const label = str((o as Record<string, unknown>).label, SURVEY.label);
      if (!label || BUILT_IN.test(label) || options.some((x) => x.label === label)) return;
      const detail = str((o as Record<string, unknown>).detail, SURVEY.detail);
      const opt: SurveyOption = { id: String.fromCharCode(97 + options.length), label, ...(detail ? { detail } : {}) };
      options.push(opt);
      if (r.recommended === i + 1) recommended = opt.id;
    });
    const wanted = r.kind === "multi" || r.kind === "text" ? r.kind : "single";
    const kind: SurveyKind = wanted === "text" || options.length < 2 ? "text" : wanted;
    const why = str(r.why, SURVEY.why);
    const recWhy = str(r.recommendedWhy, SURVEY.why);
    questions.push({
      id,
      text,
      ...(why ? { why } : {}),
      kind,
      options: kind === "text" ? [] : options,
      ...(kind !== "text" && recommended ? { recommended, ...(recWhy ? { recommendedWhy: recWhy } : {}) } : {}),
    });
  }
  return questions;
}

/**
 * Ответы владельца, сверенные с листом. Неизвестный вопрос или вариант, два варианта у выбора одного, вариант у открытого
 * вопроса, текст длиннее предела, пустой ответ — ошибка с кодом 400 и словами, что не так.
 */
export function checkReply(questions: SurveyQuestion[], body: Record<string, unknown>): SurveyReply {
  const answers = checkAnswers(questions, body.answers);
  const extra = typeof body.extra === "string" ? body.extra.trim() : "";
  if (extra.length > SURVEY.extra) throw fail(`Дополнение длиннее ${SURVEY.extra} знаков.`);
  const finish = body.finish === true;
  if (!answers.length && !extra && !finish) throw fail("Пустой ответ: отметь вариант, впиши свой ответ или нажми «Остальное реши сам».");
  return { answers, ...(extra ? { extra } : {}), ...(finish ? { finish: true } : {}) };
}

/**
 * Ответы на вопросы, сверенные с ними: общая часть листа опроса и разбора «От тебя». Пустые ответы выбрасываются.
 * delegate: false — «Реши сам» на этих вопросах нет (у пункта «Жду»), такой ответ — отказ.
 */
export function checkAnswers(questions: SurveyQuestion[], value: unknown, delegate = true): SurveyAnswer[] {
  const raw = Array.isArray(value) ? value : [];
  if (raw.length > questions.length) throw fail("Ответов больше, чем вопросов в листе.");
  const answers: SurveyAnswer[] = [];
  for (const a of raw) {
    if (!a || typeof a !== "object") throw fail("Ответ не разобран.");
    const r = a as Record<string, unknown>;
    const q = questions.find((x) => x.id === r.q);
    if (!q) throw fail(`В листе нет вопроса ${String(r.q).slice(0, 20)}.`);
    if (answers.some((x) => x.q === q.id)) throw fail(`На вопрос ${q.id} пришло два ответа.`);
    const picked = Array.isArray(r.picked) ? r.picked.map(String) : [];
    if (picked.some((p) => !q.options.some((o) => o.id === p))) throw fail(`В вопросе ${q.id} нет такого варианта.`);
    if (new Set(picked).size !== picked.length) throw fail(`В вопросе ${q.id} вариант отмечен дважды.`);
    if (q.kind === "single" && picked.length > 1) throw fail(`В вопросе ${q.id} выбирается один вариант.`);
    const own = typeof r.own === "string" ? r.own.trim() : "";
    if (own.length > SURVEY.own) throw fail(`Свой ответ на вопрос ${q.id} длиннее ${SURVEY.own} знаков.`);
    const delegated = r.delegated === true;
    if (delegated && !delegate) throw fail(`В вопросе ${q.id} нет «Реши сам».`);
    if (!picked.length && !own && !delegated) continue;
    answers.push({ q: q.id, picked: delegated ? [] : picked, ...(own && !delegated ? { own } : {}), ...(delegated ? { delegated: true } : {}) });
  }
  return answers;
}

/** Сколько вопросов отвечено. */
export const answeredOf = (questions: SurveyQuestion[], answers: SurveyAnswer[] | undefined) => questions.filter((q) => answers?.some((a) => a.q === q.id)).length;

/** Короткая реплика владельца в ленте вместо полного текста ответов. */
export const surveyShown = (s: { title: string; questions: SurveyQuestion[] }, r: SurveyReply) =>
  `Ответы на опрос «${s.title}» · ${answeredOf(s.questions, r.answers)} из ${s.questions.length}${r.finish ? " · остальное реши сам" : ""}`;

/**
 * Кому текст ответов: jarvis — Джарвису на его лист, self — исполнителю на его собственный лист, spec — исполнителю
 * в мини-ТЗ (лист задавал Джарвис).
 */
type Reader = "jarvis" | "self" | "spec" | "review";

/**
 * Строки ответа на каждый вопрос: выбранное и слова владельца дословно. review — варианты пункта «Жду» в разборе
 * «От тебя»: вопросы задавал Джарвис, неотвеченное — просто «(не ответил)».
 */
export function answerLines(s: { questions: SurveyQuestion[] }, r: SurveyReply, who: Reader): string[] {
  const lines: string[] = [];
  const asker = who !== "spec";
  s.questions.forEach((q, i) => {
    lines.push(`${i + 1}. ${q.text}`);
    const a = r.answers.find((x) => x.q === q.id);
    if (!a)
      lines.push(who === "jarvis" ? "   (не ответил) — реши сам и пометь решение «додумал Джарвис»." : who === "self" ? "   (не ответил) — реши сам и назови решение в отчёте." : who === "review" ? "   (не ответил)" : "   (не ответил) — решил Джарвис.");
    else if (a.delegated)
      lines.push(who === "jarvis" ? "   РЕШИ САМ — владелец оставил этот вопрос тебе." : who === "self" ? "   РЕШИ САМ — владелец оставил этот вопрос тебе: реши и назови решение в отчёте." : "   «Реши сам» — владелец оставил вопрос Джарвису.");
    else {
      const labels = a.picked.map((p) => q.options.find((o) => o.id === p)?.label).filter(Boolean);
      const rec = q.recommended && a.picked.includes(q.recommended) ? (asker ? " (твой рекомендованный)" : " (рекомендовал Джарвис)") : "";
      if (labels.length) lines.push(`   Выбрано: ${labels.join("; ")}${rec}`);
      if (a.own) lines.push(`   Своими словами: «${a.own}»`);
    }
  });
  if (r.extra) lines.push("", `Владелец добавил своими словами: «${r.extra}»`);
  return lines;
}

/**
 * Ответы для Джарвиса: вопрос — выбранное — свой текст дословно, «Реши сам», неотвеченное. Текст самодостаточен:
 * его поймёт и разговор, который листа уже не помнит (после пересменки или сжатия контекста). wave — номер листа по задаче.
 * who: jarvis — лист Джарвиса (дальше мини-ТЗ и запуск), self — лист исполнителя (дальше его же работа, решения — в отчёт).
 */
export function surveyAnswerText(s: { title: string; questions: SurveyQuestion[]; wave?: number }, r: SurveyReply, who: "jarvis" | "self" = "jarvis"): string {
  const last = (s.wave ?? 1) >= SURVEY_WAVES;
  const lines = [`Ответы владельца на твой опрос «${s.title}» (отвечено ${answeredOf(s.questions, r.answers)} из ${s.questions.length}).`, "", ...answerLines(s, r, who)];
  if (who === "self") {
    lines.push(
      "",
      r.finish
        ? "Владелец нажал «Остальное реши сам»: новых вопросов не задавай, неотвеченное реши сам. Продолжай работу; принятые сам решения назови в отчёте."
        : last
          ? "Это был второй лист по задаче, третьего ядро не даст: неясное реши сам. Продолжай работу; принятые сам решения назови в отчёте."
          : "Продолжай работу по этим ответам. Второй лист — только если ответы противоречат друг другу или открыли развилку, которая меняет работу.",
    );
    return lines.join("\n");
  }
  lines.push(
    "",
    r.finish
      ? "Владелец нажал «Остальное реши сам»: новых вопросов по этой задаче не задавай, неотвеченное реши сам с пометкой «додумал Джарвис». Дальше — мини-ТЗ (mcp__jarvis__spec) и запуск с ним."
      : last
        ? "Это был второй лист по задаче, третьего не будет: неясное реши сам с пометкой «додумал Джарвис». Дальше — мини-ТЗ (mcp__jarvis__spec) и запуск с ним."
        : "Дальше: второй лист — только если ответы противоречат друг другу или открыли развилку, которая меняет работу; иначе мини-ТЗ (mcp__jarvis__spec) и запуск с ним.",
  );
  return lines.join("\n");
}

/** Листов на одну задачу. Задача — листы подряд без обычной реплики владельца и без мини-ТЗ между ними. */
export const SURVEY_WAVES = 2;

// ---------- Мини-ТЗ ----------

/** Откуда решение: said — слова владельца (с цитатой), chose — вариант из листа, assumed — додумал Джарвис. */
export type SpecSource = "said" | "chose" | "assumed";

export interface SpecDecision {
  text: string;
  source: SpecSource;
  /** Дословная цитата владельца; есть только у said, ядро сверяет её с его словами. */
  quote?: string;
}

/** Мини-ТЗ без служебных полей ленты: то, что собрала модель, после проверки кодом. */
export interface SpecDraft {
  title: string;
  project?: string;
  goal: string;
  decisions: SpecDecision[];
  out?: string[];
  done: string[];
  open?: string[];
}

/** Отвеченный лист, из которого ядро дописывает к ТЗ ответы владельца дословно. */
export interface SpecSheet extends SurveySheet {
  wave?: number;
  answers?: SurveyAnswer[];
  extra?: string;
  finish?: boolean;
}

export const SPEC = { title: 80, project: 80, goal: 600, decisions: 20, decision: 300, quote: 300, list: 8, line: 200 } as const;

/** Пометка происхождения для владельца (панель) и для исполнителя (первое сообщение). */
export const SPEC_LABEL: Record<SpecSource, { owner: string; worker: string }> = {
  said: { owner: "твои слова", worker: "слова владельца" },
  chose: { owner: "твой выбор", worker: "выбор владельца" },
  assumed: { owner: "додумал Джарвис", worker: "додумал Джарвис" },
};

/** Для сверки цитаты: регистр, пробелы, кавычки и знаки по краям не в счёт. */
const plain = (s: string) =>
  s
    .toLowerCase()
    .replace(/[«»"“”„'`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s.,!?:;…-]+|[\s.,!?:;…-]+$/g, "");

/**
 * Мини-ТЗ из того, что прислала модель. ownerWords — слова владельца в этом разговоре (реплики и ответы листов): цитата
 * у «твои слова» должна в них найтись, иначе отказ со словами — пометка «твои слова» не выдумывается. clean — маскировка
 * значений хранилища, после сверки.
 */
export function normalizeSpec(raw: Record<string, unknown>, ownerWords: string[], clean: (s: string) => string = (s) => s): SpecDraft | string {
  const str = (s: unknown, max: number) => clean(cut(s, max));
  const list = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => str(x, SPEC.line)).filter(Boolean).slice(0, SPEC.list);
  const title = str(raw.title, SPEC.title);
  if (!title) return "У мини-ТЗ нет заголовка.";
  const goal = str(raw.goal, SPEC.goal);
  if (!goal) return "У мини-ТЗ нет цели: одной-двумя фразами, что получит владелец.";
  const words = ownerWords.map(plain).filter(Boolean);
  const decisions: SpecDecision[] = [];
  const lost: string[] = [];
  for (const d of Array.isArray(raw.decisions) ? raw.decisions : []) {
    if (decisions.length >= SPEC.decisions) break;
    if (!d || typeof d !== "object") continue;
    const r = d as Record<string, unknown>;
    const text = str(r.text, SPEC.decision);
    if (!text) continue;
    const source: SpecSource = r.source === "said" || r.source === "chose" ? r.source : "assumed";
    if (source === "said") {
      // кавычки вокруг цитаты ставит вывод сам
      const q = cut(r.quote, SPEC.quote).replace(/^[«"“„']+|[»"”']+$/g, "").trim();
      if (!q || !words.some((w) => w.includes(plain(q)))) {
        lost.push(q ? `«${q.slice(0, 60)}»` : `«${text.slice(0, 60)}» (без quote)`);
        continue;
      }
      decisions.push({ text, source, quote: clean(q) });
    } else decisions.push({ text, source });
  }
  if (lost.length)
    return `Цитаты у «твои слова» не нашлись в словах владельца дословно: ${lost.join(", ")}. Процитируй точно (quote — фрагмент его реплики или ответа) или пометь решение «chose» / «assumed».`;
  if (!decisions.length) return "В мини-ТЗ нет ни одного решения.";
  const done = list(raw.done);
  if (!done.length) return "В мини-ТЗ нет признака готовности (done): как владелец поймёт, что сделано.";
  const out = list(raw.out);
  const open = list(raw.open);
  const project = str(raw.project, SPEC.project);
  return { title, ...(project ? { project } : {}), goal, decisions, ...(out.length ? { out } : {}), done, ...(open.length ? { open } : {}) };
}

/** Ответы владельца дословно по листам — кодом, без пересказа модели. Для первого сообщения исполнителя и карточки ТЗ. */
export function specAnswers(sheets: SpecSheet[]): string {
  const total = sheets.length;
  return sheets
    .map((s, i) => {
      const r: SurveyReply = { answers: s.answers ?? [], ...(s.extra ? { extra: s.extra } : {}), ...(s.finish ? { finish: true } : {}) };
      const head = `Опрос «${s.title}»${total > 1 ? ` (лист ${i + 1} из ${total})` : ""}, отвечено ${answeredOf(s.questions, r.answers)} из ${s.questions.length}:`;
      return [head, ...answerLines(s, r, "spec"), ...(s.finish ? ["", "Владелец нажал «Остальное реши сам»: неотвеченное решил Джарвис."] : [])].join("\n");
    })
    .join("\n\n");
}

/**
 * Первое сообщение исполнителя: мини-ТЗ с пометками происхождения, ответы владельца дословно, затем задача от Джарвиса.
 * Собирает код; модель текст не переписывает.
 */
export function specText(s: SpecDraft & { answers: string }, task: string): string {
  const lines = [
    `Мини-ТЗ «${s.title}». ${s.answers ? "Собрал Джарвис по ответам владельца на опрос; ниже — сами ответы дословно." : "Собрал Джарвис по словам владельца, без опроса: цитаты «твои слова» сверены ядром дословно."} Где ТЗ и слова владельца расходятся, верны слова владельца. Решения «додумал Джарвис» — допущения: если код им противоречит, реши по коду и скажи об этом в отчёте.`,
    "",
    `Цель: ${s.goal}`,
    "",
    "Решения:",
    ...s.decisions.map((d) => `- ${d.text} [${SPEC_LABEL[d.source].worker}${d.quote ? `: «${d.quote}»` : ""}]`),
  ];
  if (s.out?.length) lines.push("", "Не делаем:", ...s.out.map((x) => `- ${x}`));
  lines.push("", "Готово, когда:", ...s.done.map((x) => `- ${x}`));
  if (s.open?.length) lines.push("", "Открыто (реши сам по ходу и назови решение в отчёте):", ...s.open.map((x) => `- ${x}`));
  if (s.answers) lines.push("", "Ответы владельца дословно", "", s.answers);
  lines.push("", "---", "", "Задача от Джарвиса:", task);
  return lines.join("\n");
}
