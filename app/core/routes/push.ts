// Уведомления этого браузера: включить, сменить галочки, выключить. Только издалека: дома их показывает сама открытая страница
// (web/src/lib/notify.ts). Настройка принадлежит браузеру, из которого пришёл запрос, — чужую сменить нельзя.
import { fail } from "../errors.ts";
import type { Call, Route } from "../http.ts";
import type { Push } from "../push.ts";

export function pushRoutes(push: Pick<Push, "view" | "set" | "off">): Route[] {
  const who = ({ session }: Call): string => {
    if (!session) throw fail("Дома уведомления показывает открытая панель", 409);
    return session;
  };
  return [
    { method: "GET", away: "open", path: "/api/push", run: (c) => push.view(who(c)) },
    { method: "POST", away: "open", path: "/api/push", run: async (c) => (await push.set(who(c), c.b), push.view(who(c))) },
    { method: "DELETE", away: "open", path: "/api/push", run: (c) => (push.off(who(c)), push.view(who(c))) },
  ];
}
