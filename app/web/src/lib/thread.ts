// Событие ленты и лента после него: чистая часть, без запросов и подписок (они в control.ts).
import type { RunItem } from "./types.ts";

/** Запись целиком (item), прирост потокового текста (add с места at) или убранные записи (gone). */
export type RunItemEvent = { runId: string; rev: number } & ({ item: RunItem } | { id: string; at: number; add: string } | { gone: string[] });

/** Лента после события; null — событие к ней не приложить: что-то пропущено, нужна лента целиком. */
export function threadAfter(items: RunItem[], p: RunItemEvent): RunItem[] | null {
  if ("item" in p) return items.some((x) => x.id === p.item.id) ? items.map((x) => (x.id === p.item.id ? p.item : x)) : [...items, p.item];
  if ("gone" in p) return items.filter((x) => !p.gone.includes(x.id));
  const it = items.find((x) => x.id === p.id);
  if (!it || (it.k !== "text" && it.k !== "think") || it.text.length < p.at) return null;
  // Загруженная лента могла уйти вперёд этого прироста: начало до at одно и то же, дальше — как сказало ядро
  const text = it.text.slice(0, p.at) + p.add;
  return items.map((x) => (x === it ? { ...it, text } : x));
}
