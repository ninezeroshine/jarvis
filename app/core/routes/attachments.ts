// Что владелец прикладывает к сообщению: файлы и голос. Тело — сырые байты, поэтому его читает сам обработчик.
import fs from "node:fs";
import { LIMITS, validId, type Attachments } from "../attachments.ts";
import { fail } from "../errors.ts";
import type { Call, Route } from "../http.ts";
import { transcribe, voiceReady, type VoiceDeps } from "../voice.ts";

const ID = "/api/attachments/([^/]+)";

/** Запись — только с x-jarvis; чтение — и картинкой на странице панели (need: "page" в core/http.ts). */
export function attachmentRoutes(store: Pick<Attachments, "usage" | "receive" | "sweep" | "remove" | "meta" | "preview" | "raw">): Route[] {
  // id проверяется до любого обращения к диску
  const known = ({ at: [id] }: Call) => {
    if (!validId(id)) throw fail("Нет такого вложения", 404);
    return id;
  };
  return [
    { method: "GET", path: "/api/attachments", need: "page", run: () => ({ ...store.usage(), days: Math.round(LIMITS.sentMs / 86400e3), quota: LIMITS.quota }) },
    {
      method: "POST", path: "/api/attachments", body: "raw",
      run: ({ req, url }) => {
        if (!String(req.headers["content-type"] ?? "").startsWith("application/octet-stream")) throw fail("Файл передаётся телом запроса с типом application/octet-stream", 415);
        return store.receive(req, url.searchParams.get("name") ?? "");
      },
    },
    { method: "POST", path: "/api/attachments/clear", body: "raw", run: () => ({ removed: store.sweep({ sentMs: 0 }), ...store.usage() }) },
    {
      method: "GET", path: ID, need: "page",
      run: (c) => {
        const meta = store.meta(known(c));
        if (!meta) throw fail("Нет такого вложения", 404);
        const { copies: _copies, ...view } = meta;
        return { ...view, preview: store.preview(meta) };
      },
    },
    {
      method: "GET", path: `${ID}/raw`, need: "page",
      run: (c) => {
        const { res } = c;
        const out = store.raw(known(c));
        res.writeHead(200, out.headers);
        if (out.body) res.end(out.body);
        else fs.createReadStream(out.file!).on("error", () => res.destroy()).pipe(res);
      },
    },
    { method: "DELETE", path: ID, run: (c) => ({ removed: store.remove(known(c)) }) },
  ];
}

/** Голосовой ввод закрыт целиком: распознавание тратит счёт ElevenLabs владельца. */
export function voiceRoutes(d: VoiceDeps): Route[] {
  return [
    { method: "GET", path: "/api/voice", run: () => voiceReady(d.vault) },
    { method: "POST", path: "/api/voice/transcribe", body: "raw", run: ({ req, res }) => transcribe(d, req, res) },
  ];
}
