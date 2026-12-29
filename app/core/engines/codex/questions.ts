import { obj } from "./translate.ts";
import type { AskQuestion } from "../../run-types.ts";

/** В карточке ключом служит текст вопроса, в ответе Codex — его id. Секреты в ленту не запрашиваем. */
export function questionsOf(raw: unknown, note: (text: string) => void) {
  if (!Array.isArray(raw) || !raw.length) {
    note("Codex прислал пустой список вопросов.");
    return null;
  }
  const ids = new Set<string>();
  const labels = new Set<string>();
  const questions: AskQuestion[] = [];
  for (const value of raw) {
    const q = obj(value);
    if (!q || q.isSecret || typeof q.id !== "string" || !q.id.trim() || ids.has(q.id)) continue;
    if (typeof q.question !== "string" || !q.question.trim()) continue;
    const label = q.question.length > 500 ? q.question.slice(0, 499) + "…" : q.question;
    if (labels.has(label)) continue;
    ids.add(q.id);
    labels.add(label);
    const options = Array.isArray(q.options) ? q.options.flatMap((v: unknown) => {
      const option = obj(v);
      return typeof option?.label === "string" ? [{ label: option.label, description: String(option.description ?? "") }] : [];
    }) : [];
    questions.push({ question: label, header: String(q.header ?? ""), multiSelect: false, options });
  }
  const skipped = raw.length - questions.length;
  if (skipped) note(`Пропущено вопросов Codex — ${skipped}. Причина — запрос секрета, повтор или неполные данные.`);
  if (!questions.length) return null;
  return {
    input: { questions },
    reply(value: unknown) {
      const answers = obj(value);
      return { answers: Object.fromEntries([...ids].flatMap((id, i) => {
        const answer = answers?.[questions[i]!.question];
        return typeof answer === "string" && answer ? [[id, { answers: [answer] }]] : [];
      })) };
    },
  };
}
