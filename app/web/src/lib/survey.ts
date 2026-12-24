// Черновик ответов на лист опроса и тело запроса в ядро. Без DOM: проверяется в core/check.ts.
// Правило одно: последнее действие владельца по вопросу побеждает — отметка или текст снимают «Реши сам», «Реши сам» гасит отметки.
import type { SurveyQuestion } from "./types.ts";

/** Пределы — те же, что у ядра (core/survey.ts): поле не даст вписать больше, ядро не примет больше. */
export const SURVEY_OWN = 1500;
export const SURVEY_EXTRA = 3000;

export interface SurveyDraft {
  picked: Record<string, string[]>;
  own: Record<string, string>;
  delegated: Record<string, boolean>;
  extra: string;
}

export const emptyDraft = (): SurveyDraft => ({ picked: {}, own: {}, delegated: {}, extra: "" });
export const draftKey = (id: string) => `jarvis:survey:${id}`;

/** Черновик из localStorage. Битая или чужая запись — пустой черновик, а не падение листа. */
export function readDraft(raw: string | null, questions: SurveyQuestion[]): SurveyDraft {
  if (!raw) return emptyDraft();
  try {
    return cleanDraft(JSON.parse(raw), questions);
  } catch {
    // запись повреждена — начинаем с чистого листа
    return emptyDraft();
  }
}

/** Черновик, сверенный с вопросами: варианты, которых у вопроса нет, и вопросы, которых нет, выбрасываются. */
export function cleanDraft(value: unknown, questions: SurveyQuestion[]): SurveyDraft {
  const d = emptyDraft();
  if (!value || typeof value !== "object") return d;
  const v = value as Partial<SurveyDraft>;
  for (const q of questions) {
    const ids = new Set(q.options.map((o) => o.id));
    const p = v.picked?.[q.id];
    if (Array.isArray(p)) d.picked[q.id] = p.filter((x) => typeof x === "string" && ids.has(x)).slice(0, q.kind === "single" ? 1 : undefined);
    const own = v.own?.[q.id];
    if (typeof own === "string") d.own[q.id] = own.slice(0, SURVEY_OWN);
    if (v.delegated?.[q.id] === true) d.delegated[q.id] = true;
  }
  if (typeof v.extra === "string") d.extra = v.extra.slice(0, SURVEY_EXTRA);
  return d;
}

/** Черновик, в котором ничего нет: его не храним. */
export const draftEmpty = (d: SurveyDraft) =>
  !d.extra.trim() && !Object.values(d.picked).some((p) => p.length) && !Object.values(d.own).some((s) => s.trim()) && !Object.values(d.delegated).some(Boolean);

export const isAnswered = (q: SurveyQuestion, d: SurveyDraft) => !!d.delegated[q.id] || (d.picked[q.id]?.length ?? 0) > 0 || !!d.own[q.id]?.trim();
export const answeredCount = (qs: SurveyQuestion[], d: SurveyDraft) => qs.filter((q) => isAnswered(q, d)).length;

/** Клик по варианту: у выбора одного — заменить или снять, у нескольких — добавить или снять. */
export function togglePick(q: SurveyQuestion, d: SurveyDraft, opt: string): SurveyDraft {
  const cur = d.picked[q.id] ?? [];
  const next = cur.includes(opt) ? cur.filter((x) => x !== opt) : q.kind === "single" ? [opt] : [...cur, opt];
  return { ...d, picked: { ...d.picked, [q.id]: next }, delegated: { ...d.delegated, [q.id]: false } };
}

export function setOwn(q: SurveyQuestion, d: SurveyDraft, text: string): SurveyDraft {
  const own = text.slice(0, SURVEY_OWN);
  return { ...d, own: { ...d.own, [q.id]: own }, delegated: own.trim() ? { ...d.delegated, [q.id]: false } : d.delegated };
}

/** «Реши сам»: свой текст остаётся в поле (вдруг передумает), но в ответ не уйдёт, пока «Реши сам» включено. */
export function toggleDelegate(q: SurveyQuestion, d: SurveyDraft): SurveyDraft {
  const on = !d.delegated[q.id];
  return { ...d, delegated: { ...d.delegated, [q.id]: on }, picked: on ? { ...d.picked, [q.id]: [] } : d.picked };
}

/** Сколько неотвеченных вопросов получат рекомендованный вариант. */
export const recommendable = (qs: SurveyQuestion[], d: SurveyDraft) => qs.filter((q) => q.recommended && !isAnswered(q, d)).length;

/** «Принять рекомендованное»: только там, где ответа ещё нет; отвеченное не трогается. */
export function acceptRecommended(qs: SurveyQuestion[], d: SurveyDraft): SurveyDraft {
  const picked = { ...d.picked };
  for (const q of qs) if (q.recommended && !isAnswered(q, d)) picked[q.id] = [q.recommended];
  return { ...d, picked };
}

/** Отправить можно с одним ответом или дополнением. */
export const canSend = (qs: SurveyQuestion[], d: SurveyDraft) => answeredCount(qs, d) > 0 || !!d.extra.trim();

/** Тело POST /api/surveys/<id>/answer. Неотвеченные вопросы не посылаются: ядро назовёт их «(не ответил)». */
export function replyBody(qs: SurveyQuestion[], d: SurveyDraft, finish = false) {
  const answers = qs.filter((q) => isAnswered(q, d)).map((q) =>
    d.delegated[q.id] ? { q: q.id, picked: [], delegated: true } : { q: q.id, picked: d.picked[q.id] ?? [], ...(d.own[q.id]?.trim() ? { own: d.own[q.id]!.trim() } : {}) },
  );
  const extra = d.extra.trim();
  return { answers, ...(extra ? { extra } : {}), ...(finish ? { finish: true } : {}) };
}
