// Ответ на вопрос карточки (AskUserQuestion) из отметок владельца и его текста. Без DOM: проверяется в core/check.ts.

/**
 * Строка ответа на один вопрос: отмеченные варианты в порядке вопроса, следом свой текст, через запятую —
 * так же отвечает сам Claude Code, когда в вопросе с несколькими вариантами отмечены варианты и заполнено «Другое».
 * Правило одно для любого вопроса: в ответ уходит всё, что на карточке выделено и вписано; текст отметки не заменяет.
 */
export function askAnswer(options: string[], picked: string[], own: string): string {
  const text = own.trim();
  const marks = options.filter((o) => picked.includes(o));
  return (text ? [...marks, text] : marks).join(", ");
}

/**
 * Вопросы, на которые ответа ещё нет: ни отметки, ни своего текста. Пока такие есть, «Ответить» неактивна: пустая строка
 * закрыла бы карточку, и агент продолжил бы без решения владельца.
 */
export function unanswered<Q extends { question: string }>(questions: readonly Q[], picked: Record<string, string[]>, own: Record<string, string>): Q[] {
  return questions.filter((q) => !picked[q.question]?.length && !own[q.question]?.trim());
}
