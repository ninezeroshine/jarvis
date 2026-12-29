// Список задач владельца (agent/TASKS.md) и разбор раздела «От тебя».
import type { Control } from "../control.ts";
import { fail } from "../errors.ts";
import { MB, str, type Route } from "../http.ts";
import { SECTIONS, type Section, type TaskLine } from "../tasks.ts";

export interface TaskDeps {
  control: Pick<Control, "reviewTasks" | "saveReview" | "dropSaved" | "undoReview">;
  tasks: { list: () => TaskLine[]; complete: (text: string) => TaskLine[]; add: (section: Section, text: string, project: string | null) => TaskLine[] };
  /** Список сменился: сказать панели. */
  changed: (list: TaskLine[]) => void;
}

/** Длина текста задачи из панели: пункт — одна строка файла, длиннее — уже описание. */
const TASK_MAX = 4000;

export function taskRoutes({ control, tasks, changed }: TaskDeps): Route[] {
  return [
    { method: "GET", away: "open", path: "/api/tasks", need: "open", run: () => tasks.list() },
    {
      method: "POST", away: "open", path: "/api/tasks",
      run: ({ b }) => {
        const text = str(b.text, TASK_MAX + 1);
        // Обрезать молча нельзя: конец задачи владельца пропал бы, а закрытие по обрезанному тексту не нашло бы пункт
        if (text.length > TASK_MAX) throw fail(`Задача длиннее ${TASK_MAX} знаков: сократи её или приложи текст файлом в разговоре`);
        const list = b.action === "done" ? tasks.complete(text) : tasks.add(SECTIONS.find((s) => s === b.section) ?? "В работе", text, str(b.project, 80) || null);
        changed(list);
        return list;
      },
    },
    // Разбор «От тебя»: отметки без слов закрывает ядро, остальное — одним сообщением Джарвису; отмена — по id из ответа.
    // Пунктов до 200, и со словами владельца они больше обычных 64 КБ
    { method: "POST", away: "open", path: "/api/tasks/review", body: MB, run: ({ b }) => control.reviewTasks(b) },
    { method: "POST", away: "open", path: "/api/tasks/review/([\\w-]{8,60})/undo", run: ({ at }) => control.undoReview(at[0]) },
    // «Сохранить»: пункты со словами уйдут со следующим сообщением владельца своему ведущему (ownerSend); снять — saved/drop
    { method: "POST", away: "open", path: "/api/tasks/review/save", body: MB, run: ({ b }) => control.saveReview(b) },
    { method: "POST", away: "open", path: "/api/tasks/review/saved/drop", run: ({ b }) => control.dropSaved(b) },
  ];
}
