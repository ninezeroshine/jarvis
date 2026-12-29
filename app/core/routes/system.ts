// Панель целиком: снимок, поток событий, обновления программ, перезапуск и выключение ядра.
import { fail } from "../errors.ts";
import type { Hub } from "../sse.ts";
import type { Route } from "../http.ts";
import { isUpdateId, type Updates } from "../updates.ts";

export interface SystemDeps {
  hub: Pick<Hub, "attach">;
  snapshot: () => unknown;
  updates: Pick<Updates, "view" | "check" | "dismiss">;
  /** Ядро запущено лаунчером, и он поднимет его после выхода. */
  managed: boolean;
  /** Выйти чуть позже, когда ответ уже ушёл: 42 — лаунчер поднимет ядро заново. */
  exit: (code: 0 | 42) => void;
}

export function systemRoutes(d: SystemDeps): Route[] {
  return [
    { method: "GET", away: "open", path: "/api/snapshot", need: "open", run: () => d.snapshot() },
    { method: "GET", away: "open", path: "/api/events", need: "open", run: ({ req, res, url }) => d.hub.attach(req, res, url.searchParams.get("since")) },
    { method: "GET", away: "open", path: "/api/updates", run: () => d.updates.view() },
    { method: "POST", away: "open", path: "/api/updates/check", run: () => d.updates.check() },
    {
      method: "POST", away: "open", path: "/api/updates/dismiss",
      run: ({ b }) => {
        if (!isUpdateId(b.id) || typeof b.version !== "string") throw fail("Нужны id программы и версия");
        return d.updates.dismiss(b.id, b.version);
      },
    },
    // Выключенный Jarvis издалека не поднять, отзыв телефона его не вернёт. Без лаунчера перезапуск — то же выключение
    { method: "POST", away: d.managed ? "open" : "confirm", path: "/api/system/restart", run: () => (d.exit(42), { ok: true, managed: d.managed }) },
    { method: "POST", away: "confirm", path: "/api/system/shutdown", run: () => (d.exit(0), { ok: true }) },
  ];
}
