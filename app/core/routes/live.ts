// Справки у живой программы запуска: серверы MCP, разбор контекста. Просьба идёт через Run.live: программа спит или не умеет —
// ответ «недоступно» (off), а не ошибка, и процесс ради справки не поднимается.
import type { Control } from "../control.ts";
import type { Route } from "../http.ts";
import { contextRows, mcpReason, mcpRows } from "../session-tools.ts";
import { fail } from "../errors.ts";

export interface LiveDeps {
  control: Pick<Control, "get" | "compactRun">;
}

const base = "/api/runs/([\\w-]+)/live";

export function liveRoutes({ control }: LiveDeps): Route[] {
  return [
    { method: "GET", away: "open", path: base + "/context", run: ({ at }) =>
      control.get(at[0]).live(q => q.getContextUsage?.({ detail: "full" }).then(contextRows)) },
    { method: "GET", away: "open", path: base + "/mcp", run: ({ at }) =>
      control.get(at[0]).live(q => q.mcpServerStatus?.().then(mcpRows).catch(e => { throw new Error(mcpReason(String(e))); })) },
    { method: "POST", away: "open", path: base + "/reconnect", run: ({ at, b }) => {
      const r = control.get(at[0]);
      const name = b.name;
      if (typeof name !== "string" || !name) throw fail("Выбери сервер из списка");
      if (r.action.busy) return { no: r.action.compacting ? "Дождись завершения сжатия" : "Предыдущий запрос ещё выполняется" };
      return r.live(q => q.reconnectMcpServer && q.mcpServerStatus && r.action.once(async () => {
        try {
          const servers = await q.mcpServerStatus!();
          if (!servers.some(s => s.name === name && (s.status === "failed" || s.status === "needs-auth"))) return false;
          await q.reconnectMcpServer!(name);
          return true;
        } catch (e) { throw new Error(mcpReason(String(e))); }
      }));
    } },
    { method: "POST", away: "open", path: base + "/compact", run: ({ at, b }) =>
      control.compactRun(control.get(at[0]), typeof b.hint === "string" ? b.hint.trim() : "") },
  ];
}
