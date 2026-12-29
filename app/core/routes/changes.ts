// Разбор изменений исполнителя: список правок, предпросмотр возврата, возврат и его отмена. Всё закрыто заголовком панели:
// дифф — это код проекта, а возврат пишет в файлы владельца. Замечания сюда не приходят: они уходят обычным сообщением.
import type { ChangesDesk } from "../changes-desk.ts";
import { str, type Route } from "../http.ts";

const CHANGES = "/api/runs/([\\w-]+)/changes";

export function changesRoutes(d: Pick<ChangesDesk, "view" | "count" | "preview" | "giveBack" | "undo" | "rewind">): Route[] {
  const hunk = (v: unknown) => str(v, 20) || undefined;
  return [
    { method: "POST", away: "open", path: CHANGES + "/rewind-preview", run: ({ at, b }) => d.rewind(at[0], str(b.item, 100)) },
    { method: "POST", away: "open", path: CHANGES + "/rewind", run: ({ at, b }) => d.rewind(at[0], str(b.item, 100), str(b.stamp, 80)) },
    { method: "GET", away: "open", path: CHANGES, run: ({ at }) => d.view(at[0]) },
    { method: "GET", away: "open", path: `${CHANGES}/count`, run: ({ at }) => d.count(at[0]) },
    { method: "GET", away: "open", path: `${CHANGES}/preview`, run: ({ at, url }) => d.preview(at[0], str(url.searchParams.get("file"), 40), hunk(url.searchParams.get("hunk"))) },
    {
      method: "POST", away: "open", path: `${CHANGES}/return`,
      run: async ({ at, b }) => {
        const r = d.giveBack(at[0], str(b.file, 40), hunk(b.hunk), str(b.stamp, 80));
        return { id: r.id, label: r.label, view: await d.view(at[0]) };
      },
    },
    {
      method: "POST", away: "open", path: `${CHANGES}/undo`,
      run: async ({ at, b }) => {
        const r = d.undo(at[0], str(b.id, 60));
        return { id: r.id, label: r.label, view: await d.view(at[0]) };
      },
    },
  ];
}
