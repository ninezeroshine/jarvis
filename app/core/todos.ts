// План агента: список с отметками, который он ведёт инструментами. У Claude Code — TaskCreate и TaskUpdate (или прежний
// TodoWrite), движки со своим протоколом переводят свой план в TodoWrite. В ленте план — один элемент, а не строки шагов.
export interface TodoLine {
  id: string;
  text: string;
  state: "todo" | "doing" | "done";
}

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);
const text = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 300) : "");
const state = (v: unknown): TodoLine["state"] => (/^complet/i.test(String(v)) ? "done" : /^in_?progress$/i.test(String(v)) ? "doing" : "todo");

/** Строк плана в ленте: длиннее план агента не бывает, а ответ инструмента — чужие данные. */
const MAX = 60;

/** Инструменты плана: отдельной строкой шага не показываются. */
export const isTodoTool = (name: string) => /^(TodoWrite|TaskCreate|TaskUpdate|TaskList|TaskGet)$/.test(name);

/**
 * План после вызова инструмента; null — вызов его не изменил. result — структурный ответ (tool_use_result), said — ответ
 * текстом: номер новой задачи называет только он.
 */
export function todosAfter(prev: readonly TodoLine[], name: string, input: Raw, result: unknown, said = ""): TodoLine[] | null {
  if (name === "TodoWrite") {
    if (!Array.isArray(input.todos)) return null;
    return input.todos.map(obj).flatMap((t, i) => (t && text(t.content) ? [{ id: String(i + 1), text: text(t.content), state: state(t.status) }] : [])).slice(0, MAX);
  }
  if (name === "TaskCreate") {
    const id = String(obj(obj(result)?.task)?.id ?? /#(\w+)/.exec(said)?.[1] ?? "");
    if (!id || !text(input.subject)) return null;
    // Прошлый план выполнен целиком — это начало нового
    const base = prev.every((t) => t.state === "done") ? [] : prev.filter((t) => t.id !== id);
    return [...base, { id, text: text(input.subject), state: "todo" as const }].slice(-MAX);
  }
  if (name === "TaskUpdate") {
    const id = String(input.taskId ?? "");
    const at = prev.findIndex((t) => t.id === id);
    if (at < 0) return null;
    if (input.status === "deleted") return prev.filter((t) => t.id !== id);
    return prev.map((t, i) => (i === at ? { ...t, ...(text(input.subject) ? { text: text(input.subject) } : {}), ...(input.status ? { state: state(input.status) } : {}) } : t));
  }
  return null;
}
