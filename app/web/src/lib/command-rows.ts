// Строки карточки «Команды»: список проекта и то, что работает, хотя из списка пропало. Без React и окна: проверяет core/checks.
import type { ActionRun, CommandView } from "./types.ts";

/**
 * Работающая команда остаётся строкой до конца, что бы ни случилось со списком: сценарий убрали из package.json, список не
 * прочитался. Иначе остановить её было бы нечем.
 */
export function commandRows(commands: readonly CommandView[], runs: readonly ActionRun[]): CommandView[] {
  const going = runs.filter((r) => r.state !== "done");
  const list = commands.filter((c) => !c.gone || going.some((r) => r.command === c.id));
  const lost = going.filter((r) => !list.some((c) => c.id === r.command));
  return [...list, ...lost.map((r): CommandView => ({ id: r.command, title: r.title, command: r.text, dir: "", from: "files", edited: false, expands: [], seen: "", problem: null, gone: true }))];
}
