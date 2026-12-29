// Что владелец прикладывает к сообщению: файлы и голос. Тело — сырые байты, поэтому его читает сам обработчик.
import { LIMITS, attachmentKey, validId, type Attachments } from "../attachments.ts";
import { fail } from "../errors.ts";
import { sendFile, type Call, type Route } from "../http.ts";
import { framePage, pageHeaders, textKind } from "../view-rules.ts";
import { NOT_PDF, NO_COVER, offered, pdfRoutes, sendCover } from "./files.ts";
import type { Thumbs } from "../thumbs.ts";
import { transcribe, voiceReady, type VoiceDeps } from "../voice.ts";

const ID = "/api/attachments/([^/]+)";

/** Запись — только с x-jarvis; чтение — и картинкой на странице панели (need: "page" в core/http.ts). */
export function attachmentRoutes(store: Pick<Attachments, "usage" | "receive" | "sweep" | "remove" | "meta" | "preview" | "raw">, thumbs: Pick<Thumbs, "get">): Route[] {
  // id проверяется до любого обращения к диску
  const known = ({ at: [id] }: Call) => {
    if (!validId(id)) throw fail("Нет такого вложения", 404);
    return id;
  };
  return [
    { method: "GET", away: "open", path: "/api/attachments", need: "page", run: () => ({ ...store.usage(), days: Math.round(LIMITS.sentMs / 86400e3), quota: LIMITS.quota }) },
    {
      method: "POST", away: "open", path: "/api/attachments", body: "raw",
      run: ({ req, url }) => {
        if (!String(req.headers["content-type"] ?? "").startsWith("application/octet-stream")) throw fail("Файл передаётся телом запроса с типом application/octet-stream", 415);
        return store.receive(req, url.searchParams.get("name") ?? "");
      },
    },
    { method: "POST", away: "open", path: "/api/attachments/clear", body: "raw", run: () => ({ removed: store.sweep({ sentMs: 0 }), ...store.usage() }) },
    {
      method: "GET", away: "open", path: ID, need: "page",
      run: (c) => {
        const meta = store.meta(known(c));
        if (!meta) throw fail("Нет такого вложения", 404);
        const { copies: _copies, ...view } = meta;
        return { ...view, preview: store.preview(meta) };
      },
    },
    {
      method: "GET", away: "open", path: `${ID}/raw`, need: "page",
      run: (c) => {
        const out = store.raw(known(c));
        const headers = offered(c, out.headers);
        if (out.file) return sendFile(c.req, c.res, out.file, headers);
        c.res.writeHead(200, headers);
        c.res.end(out.body);
      },
    },
    {
      method: "GET", away: "open", path: `${ID}/cover`, need: "page",
      run: async (c) => {
        const id = known(c);
        const { file } = store.raw(id);
        const kind = store.meta(id)?.kind;
        if (kind !== "pdf" && kind !== "image") throw fail(NO_COVER, 415);
        sendCover(c, attachmentKey(id), await thumbs.get(attachmentKey(id), file!, kind));
      },
    },
    ...pdfRoutes(ID, (c) => {
      const id = known(c);
      const { file } = store.raw(id);
      if (!file || store.meta(id)?.kind !== "pdf") throw fail(NOT_PDF, 415);
      return { file, key: attachmentKey(id) };
    }),
    {
      // Страница в рамке просмотрщика: своя, без соседних файлов. Источника у неё нет — правила в pageHeaders
      method: "GET", away: "open", path: `${ID}/page`, need: "page",
      run: (c) => {
        const id = known(c);
        const { body } = store.raw(id);
        if (!body || textKind(store.meta(id)!.name) !== "html") throw fail("Это не страница HTML.", 415);
        const page = Buffer.from(framePage(body.toString("utf8")), "utf8");
        c.res.writeHead(200, { ...pageHeaders("", c.from === "away" ? "" : "https:"),"content-type": "text/html; charset=utf-8", "content-length": String(page.length) });
        c.res.end(page);
      },
    },
    { method: "DELETE", away: "open", path: ID, run: (c) => ({ removed: store.remove(known(c)) }) },
  ];
}

/** Голосовой ввод закрыт целиком: распознавание тратит счёт ElevenLabs владельца. */
export function voiceRoutes(d: VoiceDeps): Route[] {
  return [
    { method: "GET", away: "open", path: "/api/voice", run: () => voiceReady(d.vault) },
    { method: "POST", away: "open", path: "/api/voice/transcribe", body: "raw", run: ({ req, res }) => transcribe(d, req, res) },
  ];
}
