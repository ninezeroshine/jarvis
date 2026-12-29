// Прошлый разговор продолженного запуска — элементами его же ленты: у истории и у живого запуска один вид
// (ui/RunThread.tsx). Без DOM.
import { tok } from "./format.ts";
import type { Item, RunItem, RunView } from "./types.ts";

type Origin = NonNullable<RunView["origin"]>;

/** Строки истории, которые знает этот запуск: до реплики ветки или до конца сессии на момент продолжения — дальше она могла пойти сама. */
export function knownPast(items: readonly Item[], o: Origin): Item[] {
  const reply = o.at ? items.find((x) => x.k === "text" && x.uuid === o.at) : undefined;
  if (reply) return items.filter((x) => x.i <= reply.i);
  const later = items.find((x) => "t" in x && x.t > o.t);
  return later ? items.filter((x) => x.i < later.i) : [...items];
}

export function pastItems(items: readonly Item[]): RunItem[] {
  const results = new Map(items.flatMap((x) => (x.k === "result" ? [[x.id, x] as const] : [])));
  return items.flatMap((x, n): RunItem[] => {
    const id = `past-${x.i}-${n}`;
    switch (x.k) {
      case "prompt":
        return [{ k: "user", id, t: x.t, text: x.text }];
      case "text":
        return [{ k: "text", id, t: x.t, text: x.text, streaming: false }];
      case "thinking":
        return [{ k: "think", id, t: x.t, text: x.text, streaming: false }];
      case "compact":
        return [{ k: "note", id, t: x.t, tone: "plain", text: `Сжатие контекста${x.pre ? ` · было ${tok(x.pre)}` : ""}` }];
      case "tool": {
        const r = results.get(x.id);
        return [{ k: "tool", id: x.id || id, t: x.t, name: x.name, target: x.target, file: x.file, line: x.line, status: r?.err ? "err" : "ok", preview: r?.preview || undefined, diff: r?.diff }];
      }
      default:
        return [];
    }
  });
}
