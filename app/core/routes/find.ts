// Поиск по тексту разговоров и подсказки поля ввода («@» — файлы, «/» — скиллы и команды). Отвечает только панели
// (x-jarvis): в отрывках — история сессий, в списках — имена файлов проекта.
import type { Control } from "../control.ts";
import { fail } from "../errors.ts";
import type { SessionRecord } from "../history.ts";
import type { Call, Route } from "../http.ts";
import type { Project } from "../projects.ts";
import { sessionHome } from "../resume.ts";
import { allowedRoot, commandsFor, findFiles, projectFiles } from "../suggest.ts";
import { sessionCommands } from "../session-tools.ts";
import { searchText } from "../text-search.ts";

export interface FindDeps {
  control: Pick<Control, "get" | "engines">;
  records: ReadonlyMap<string, SessionRecord>;
  projects: () => readonly Project[];
  /** Скиллы, выключенные владельцем в «Арсенале». */
  skillsOff: () => readonly string[];
}

export function findRoutes(d: FindDeps): Route[] {
  /** Модель ведёт Claude Code (свои скиллы и «@файл») или программа без них; null — модель ещё не известна. */
  const native = (model: string) => {
    const e = model ? d.control.engines.of(model)?.engine : undefined;
    return e ? e.traits.skills !== "index" : null;
  };
  /** Откуда пишут: «run=…», «project=…&model=…» или «session=…&model=…». Папку и программу по ним находит ядро. */
  const place = ({ url }: Call): { cwd: string; native: boolean | null; commands: boolean } => {
    const q = url.searchParams;
    const run = q.get("run");
    if (run) {
      const v = d.control.get(run).view();
      // Рабочая папка ведущего — память Джарвиса, а скиллы ему выключены
      if (v.kind === "jarvis") throw fail("У ведущих подсказок нет", 404);
      const own = native(v.model);
      // Сообщение ждущему старта уйдёт вместе с задачей: команда окажется не в начале. Разведке чужой программы скиллов не дают
      return { cwd: v.cwd, native: own, commands: v.status !== "queued" && (v.role !== "inspect" || own === true) };
    }
    const session = d.records.get(q.get("session") ?? "");
    const cwd = session ? sessionHome(session) : d.projects().find((p) => p.id === q.get("project"))?.path;
    if (!cwd) throw fail("Папка не найдена", 404);
    return { cwd, native: native(q.get("model") ?? ""), commands: true };
  };
  const limit = (url: URL) => Math.min(50, Math.max(1, Number(url.searchParams.get("limit")) || 50));
  return [
    {
      method: "GET", away: "open", path: "/api/find/text",
      run: ({ url, res }) => searchText(d.records, (url.searchParams.get("q") ?? "").slice(0, 200), url.searchParams.get("after"), undefined, () => res.destroyed, limit(url)),
    },
    {
      method: "GET", away: "open", path: "/api/find/files",
      run: async (c) => {
        const q = c.url.searchParams;
        if (q.has("q")) {
          const first = q.get("project");
          const projects = d.projects().filter((p) => p.path).sort((a, b) => Number(b.id === first) - Number(a.id === first));
          return findFiles(projects, q.get("q")!.slice(0, 200), Math.max(0, Number(q.get("offset")) | 0), () => c.res.destroyed, limit(c.url));
        }
        const p = place(c);
        return { ...(await projectFiles(p.cwd)), at: p.native === true };
      },
    },
    {
      method: "GET", away: "open", path: "/api/find/commands",
      run: async (c) => {
        const p = place(c);
        if (!(await allowedRoot(p.cwd))) return { commands: [] };
        const id = c.url.searchParams.get("run");
        const run = id ? d.control.get(id) : undefined;
        return sessionCommands(run && run.view().status !== "queued" ? run : undefined,
          p.native === null || !p.commands ? [] : commandsFor(p.cwd, p.native, d.skillsOff()));
      },
    },
  ];
}
