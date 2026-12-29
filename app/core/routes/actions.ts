// Команды проекта и «Что знает разговор»: только владельцу из панели. Чтение тоже закрыто без x-jarvis: в выводе команд и в
// файлах правил бывает то, чего чужой странице знать незачем. Инструментов у агентов сюда нет.
import type { Actions } from "../actions/index.ts";
import { coreOnly } from "../commands.ts";
import type { ContextFiles } from "../context-files.ts";
import { fail } from "../errors.ts";
import { MB, str, type Call, type Route } from "../http.ts";

export interface ActionDeps {
  actions: Pick<Actions, "view" | "save" | "remove" | "restore" | "start" | "stop" | "log">;
  context: Pick<ContextFiles, "view" | "read" | "write">;
}

/** Сохранённая команда потом запускается без вопросов: издалека — с подтверждением, а к ядру и хранилищу — никак. */
function saveAway({ b }: Call): "confirm" {
  const why = Object.values(b).map((v) => (typeof v === "string" ? coreOnly(v) : null)).find(Boolean);
  if (why) throw fail(`Такую команду сохраняют только с домашнего компьютера: ${why}`, 403);
  return "confirm";
}

export function actionRoutes({ actions, context }: ActionDeps): Route[] {
  const id = (c: Call) => decodeURIComponent(c.at[0]);
  const at = (what: string) => `/api/projects/([^/]+)/${what}`;
  const q = (c: Call, name: string) => (c.url.searchParams.get(name) ?? "").slice(0, 1000);
  return [
    { method: "GET", away: "open", path: at("actions"), run: (c) => actions.view(id(c)) },
    { method: "POST", away: "open", path: at("actions/start"), run: (c) => actions.start(id(c), c.b.command, c.b.seen, c.b.force === true) },
    { method: "POST", away: "open", path: at("actions/stop"), run: (c) => actions.stop(id(c), c.b.command) },
    { method: "POST", away: saveAway, path: at("actions/save"), run: (c) => actions.save(id(c), c.b) },
    { method: "POST", away: "open", path: at("actions/remove"), run: (c) => actions.remove(id(c), c.b.command) },
    { method: "POST", away: "open", path: at("actions/restore"), run: (c) => actions.restore(id(c)) },
    { method: "GET", away: "open", path: at("actions/log"), run: (c) => actions.log(id(c), q(c, "command"), Number(q(c, "rev") || -1)) },
    { method: "GET", away: "open", path: at("context"), run: (c) => context.view(id(c)) },
    { method: "GET", away: "open", path: at("context/file"), run: (c) => context.read(id(c), q(c, "path")) },
    // Правила и память читает каждый следующий разговор: правка переживёт отзыв телефона, поэтому издалека — с подтверждением
    { method: "POST", away: "confirm", path: at("context/file"), body: 2 * MB, run: (c) => context.write(id(c), str(c.b.path, 1000), c.b.text, str(c.b.seen, 64)) },
  ];
}
