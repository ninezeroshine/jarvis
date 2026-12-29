// Сессии истории и проекты: чтение для панели, статусы, «Коротко» по кнопке, папка в Проводнике.
import { quietly } from "../background.ts";
import type { Briefs } from "../briefs.ts";
import type { Control } from "../control.ts";
import { fail } from "../errors.ts";
import { sessionTitle, type SessionRecord } from "../history.ts";
import type { Call, Route } from "../http.ts";
import { projectTimeline, readProjectMd, type Project } from "../projects.ts";
import { validProjectStatus, type ProjectStatus } from "../schedule.ts";
import type { TaskLine } from "../tasks.ts";
import { readPage } from "../transcript.ts";
import { findSessions, projectSessions, projectSummary, sessionDetail, sessionSummary } from "../views.ts";

export interface ProjectDeps {
  records: ReadonlyMap<string, SessionRecord>;
  /** Список пересобирается, поэтому спрашивается каждый раз. */
  projects: () => readonly Project[];
  openTasks: (p: Project) => TaskLine[];
  setPin: (id: string, pinned: boolean) => void;
  setStatuses: (list: { id: string; status: ProjectStatus }[]) => Promise<void>;
  /** Показать папку проекта в Проводнике; id — из тела запроса, папку по нему находит ядро. */
  openFolder: (id: unknown) => Promise<{ name: string }>;
  control: Pick<Control, "serviceWait">;
  briefs: Pick<Briefs, "force" | "tick">;
}

export function projectRoutes(d: ProjectDeps): Route[] {
  const session = (c: Call) => {
    const r = d.records.get(c.at[0]);
    if (!r) throw fail("Сессия не найдена", 404);
    return r;
  };
  const project = (c: Call) => {
    const id = decodeURIComponent(c.at[0]);
    const p = d.projects().find((x) => x.id === id);
    if (!p) throw fail("Проект не найден", 404);
    return p;
  };
  return [
    // Поиск по промптам: в снимке их нет, панель спрашивает id подходящих сессий
    { method: "GET", away: "open", path: "/api/sessions", need: "open", run: (c) => ({ ids: findSessions(d.records, d.projects(), (c.url.searchParams.get("q") ?? "").slice(0, 200)) }) },
    { method: "GET", away: "open", path: "/api/sessions/([\\w-]+)", need: "open", run: (c) => sessionDetail(session(c)) },
    {
      method: "POST", away: "open", path: "/api/sessions/([\\w-]+)/pin",
      run: (c) => {
        const { id } = session(c);
        const { pinned } = c.b;
        if (typeof pinned !== "boolean") throw fail("Укажи, закрепить сессию или открепить");
        d.setPin(id, pinned);
        return { id, pinned };
      },
    },
    {
      method: "GET", away: "open", path: "/api/sessions/([\\w-]+)/items", need: "open",
      run: (c) => {
        const q = c.url.searchParams;
        const num = (k: string) => (q.has(k) ? Number(q.get(k)) : undefined);
        return readPage(session(c).file, { before: num("before"), around: num("around"), limit: num("limit") });
      },
    },
    {
      method: "GET", away: "open", path: "/api/projects/([^/]+)", need: "open",
      run: async (c) => {
        const p = project(c);
        const recs = projectSessions(p, d.records);
        return {
          project: projectSummary(p),
          markdown: await readProjectMd(p),
          sessions: recs.map(sessionSummary),
          timeline: projectTimeline(p, recs, (r) => sessionTitle(r).title),
          // «От тебя» — только раздел «Жду»: остальное — работа агентов, а не решения владельца.
          tasks: d.openTasks(p).filter((t) => t.section === "Жду"),
        };
      },
    },
    {
      method: "POST", away: "open", path: "/api/projects/statuses",
      run: async ({ b }) => {
        const raw = b.updates;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("Ожидался словарь updates");
        const list = Object.entries(raw).map(([id, status]: [string, unknown]) => {
          if (!validProjectStatus(status)) throw fail(`Недопустимый статус: ${String(status)}`);
          return { id, status };
        });
        await d.setStatuses(list);
        return { updated: list.length };
      },
    },
    {
      method: "POST", away: "open", path: "/api/projects/([^/]+)/status",
      run: async (c) => {
        const { id } = project(c);
        const { status } = c.b;
        if (!validProjectStatus(status)) throw fail("Недопустимый статус проекта");
        await d.setStatuses([{ id, status }]);
        return { id, status };
      },
    },
    {
      method: "POST", away: "open", path: "/api/projects/([^/]+)/brief",
      run: (c) => {
        const { id } = project(c);
        // Программа роли «Сводки» выключена — кнопка отвечает словами, а не молча ставит в очередь
        const wait = d.control.serviceWait();
        if (wait) throw fail(`«Коротко» ${wait}`, 409);
        d.briefs.force(id);
        void quietly("briefs", () => d.briefs.tick(true));
        return { queued: true };
      },
    },
    {
      // «Открыть в Проводнике» у проекта (у файла — routes/files.ts). Из тела берётся только id проекта,
      // папку находит ядро (core/folders.ts); у Джарвиса и исполнителей такого инструмента нет.
      // Издалека закрыто: окно открылось бы на домашнем компьютере.
      method: "POST", path: "/api/open",
      run: async ({ b }) => {
        const { name } = await d.openFolder(b.project);
        console.log(`[open] Проводник: ${name}`);
        return { ok: true, name };
      },
    },
  ];
}
