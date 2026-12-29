// Значки и подписи инструментов: общие для шагов ленты и карточки разрешения.
import { ArrowUpRight, Bot, ClipboardList, FilePen, FileText, FolderSearch, Globe, ListTodo, Paperclip, Play, Search, Sparkles, Terminal, Workflow, X, type Wrench } from "lucide-react";
import type { RunItem } from "../../lib/types.ts";

export const TOOL_ICON: Record<string, typeof Wrench> = {
  Bash: Terminal, PowerShell: Terminal, Edit: FilePen, Write: FilePen, MultiEdit: FilePen, NotebookEdit: FilePen,
  Read: FileText, Grep: Search, Glob: FolderSearch, Agent: Bot, Task: Bot, Workflow, WebFetch: Globe, WebSearch: Globe, Skill: Sparkles, TodoWrite: ListTodo,
  live_state: Sparkles, refresh_pages: ClipboardList, search_sessions: Search, tasks: ListTodo, propose_session: Play, show: ArrowUpRight,
  dispatch_worker: Bot, list_workers: ClipboardList, message_worker: Bot, stop_worker: X, attachment: Paperclip,
  self_config: Sparkles, manage_projects: FolderSearch, propose_self_upgrade: Sparkles, suggest_actions: Sparkles, project_facts: ClipboardList,
  consult: Bot, draft: FilePen, survey: ClipboardList, show_files: Paperclip,
};
// Подписи шагов человеческими словами; рядом с подписью лента показывает файл или команду.
export const TOOL_LABEL: Record<string, string> = {
  Read: "читаю", Grep: "ищу в файлах", Glob: "ищу файлы", Edit: "правлю", MultiEdit: "правлю", Write: "записываю файл", NotebookEdit: "правлю блокнот",
  Bash: "команда", PowerShell: "команда", WebFetch: "открываю страницу", WebSearch: "ищу в интернете", TodoWrite: "веду план", Agent: "субагент", Task: "субагент", Skill: "навык",
  project_facts: "смотрю факты о проектах",
  live_state: "смотрю живые сессии и лимит", refresh_pages: "пересобираю страницы проектов", search_sessions: "ищу в истории",
  tasks: "работаю с задачами", propose_session: "готовлю предложение", show: "открываю страницу",
  dispatch_worker: "отправляю агента", list_workers: "проверяю агентов", message_worker: "пишу агенту", stop_worker: "останавливаю агента",
  attachment: "открываю вложение", consult: "спрашиваю консультанта", draft: "прошу черновик правок", survey: "готовлю вопросы", show_files: "прикладываю файлы",
  self_config: "обновляю настройки", manage_projects: "разбираю проекты", propose_self_upgrade: "готовлю улучшение Jarvis", suggest_actions: "подбираю быстрые шаги",
};
/** Имя инструмента без приставки сервера MCP. */
export const short = (n: string) => n.replace(/^mcp__(.+?)__/, "");

export type ToolStep = Extract<RunItem, { k: "tool" }>;
// Браузер агентов (вторая приставка — расширение браузера, оно встречается в старых журналах): что агент делает и на каком сайте, ядро уже написало словами
export const isBrowser = (t: ToolStep) => t.name.startsWith("mcp__chrome-devtools__") || t.name.startsWith("mcp__claude-in-chrome__");
export const labelOf = (t: ToolStep) => (isBrowser(t) ? "браузер" : (TOOL_LABEL[short(t.name)] ?? short(t.name)));
export const textOf = (t: ToolStep) => [labelOf(t), t.target].filter(Boolean).join(" · ");

/** Вызов, который уровень допуска пропустил без вопроса. */
export type Pass = Extract<RunItem, { k: "auto" }>;
/**
 * Чей это пропуск: в журнале он лежит отдельной записью рядом с шагом, до него или после. Шаг назван в самой записи, а в
 * старых журналах — тот, у кого та же команда или адрес, иначе соседний вызов того же инструмента. Не нашёлся — пропуск
 * стоит своей строкой.
 */
export function passesOf(items: readonly RunItem[]): ReadonlyMap<string, Pass> {
  const out = new Map<string, Pass>();
  const bare = (s: string) => s.replace(/\s+/g, " ").replace(/…$/, "").trim();
  for (const [i, a] of items.entries()) {
    if (a.k !== "auto") continue;
    const cmd = bare(a.command);
    const near = items
      .map((x, j) => ({ x, far: Math.abs(j - i) }))
      .filter((c): c is { x: ToolStep; far: number } => c.x.k === "tool" && c.x.name === a.tool && !out.has(c.x.id))
      .sort((p, q) => p.far - q.far);
    const alike = ({ x }: { x: ToolStep }) => {
      const t = bare(x.target);
      return !!t && (cmd.includes(t) || t.includes(cmd));
    };
    const own = near.find((c) => c.x.id === a.step) ?? near.find(alike) ?? near.find((c) => c.far === 1);
    if (own) out.set(own.x.id, a);
  }
  return out;
}
