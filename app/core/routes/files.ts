// Файлы с диска для просмотра в панели: сведения, текст, байты с перемоткой, страница в рамке, страницы PDF картинками,
// миниатюра, Проводник.
// Что можно открыть, решает core/viewer.ts; здесь — откуда спрашивают (запуск, сессия, проект) и ответ.
import { createHash } from "node:crypto";
import type { Control } from "../control.ts";
import { fail, failCode } from "../errors.ts";
import { fileRights, type FileRights } from "../file-rights.ts";
import type { SessionRecord } from "../history.ts";
import { sendFile, str, unchanged, type Call, type Route } from "../http.ts";
import { pdfPage, pdfSheets } from "../pdf-pages.ts";
import type { Project } from "../projects.ts";
import { diskKey, type Thumbs } from "../thumbs.ts";
import { ASK_MAX, type DiskFile } from "../view-rules.ts";
import type { Origin, PageReply, Viewer } from "../viewer.ts";

export interface FileDeps {
  viewer: Pick<Viewer, "info" | "known" | "text" | "raw" | "site" | "page" | "reveal">;
  thumbs: Pick<Thumbs, "get" | "kept">;
  control: Pick<Control, "get">;
  records: ReadonlyMap<string, SessionRecord>;
  projects: () => readonly Project[];
}

const PATH_MAX = 1000;

export function fileRoutes(d: FileDeps): Route[] {
  // Права из ленты считаются раз на её правку: один и тот же ответ просит миниатюра, кадр и каждый кусок видео
  const talks = new Map<string, { rev: number; rights: FileRights }>();

  const ofRun = (id: string): Origin | null => {
    let r: ReturnType<Control["get"]>;
    try {
      r = d.control.get(id);
    } catch {
      return null;
    }
    const { cwd } = r.view();
    const rights = () => {
      const was = talks.get(r.id);
      if (was?.rev === r.rev) return was.rights;
      const now = fileRights(r.items, cwd);
      talks.delete(r.id);
      talks.set(r.id, { rev: r.rev, rights: now });
      if (talks.size > 4) talks.delete(talks.keys().next().value!);
      return now;
    };
    return { cwd, rights };
  };

  /**
   * Место, откуда смотрят: «run=…», «session=…» или «project=…», к нему «base=<документ>» и «via=<исполнитель, о котором
   * речь>». Незнакомое места не добавляет.
   */
  const origin = (scope: string): Origin => {
    const q = new URLSearchParams(scope);
    const base = q.get("base") ?? undefined;
    const run = q.get("run"), via = q.get("via");
    if (run) {
      const own = ofRun(run), other = own && via && via !== run ? ofRun(via) : null;
      return { ...own, base, ...(other ? { via: other } : {}) };
    }
    const session = q.get("session"), project = q.get("project");
    return { cwd: session ? d.records.get(session)?.cwd : project ? d.projects().find((p) => p.id === project)?.path : null, base };
  };
  const asked = ({ url }: Call) => [(url.searchParams.get("path") ?? "").slice(0, PATH_MAX), origin(url.searchParams.get("scope") ?? "")] as const;
  const named = ({ b }: Call) => [str(b.path, PATH_MAX), origin(str(b.scope, 3 * PATH_MAX))] as const;
  const send = (c: Call, out: PageReply) => {
    const headers = offered(c, out.headers);
    if (out.file) return sendFile(c.req, c.res, out.file, headers);
    c.res.writeHead(200, { ...headers, "content-length": String(out.body!.length) });
    c.res.end(out.body);
  };

  return [
    { method: "POST", away: "open", path: "/api/files/info", run: (c) => d.viewer.info(...named(c)) },
    {
      method: "POST", away: "open", path: "/api/files/known", body: 256 * 1024,
      run: async ({ b }) => {
        const list = Array.isArray(b.paths) ? b.paths.filter((x): x is string => typeof x === "string" && x.length <= PATH_MAX).slice(0, ASK_MAX) : [];
        return { files: await d.viewer.known(list, origin(str(b.scope, 3 * PATH_MAX))) };
      },
    },
    { method: "GET", away: "open", path: "/api/files/text", run: (c) => d.viewer.text(...asked(c)) },
    { method: "GET", away: "open", path: "/api/files/raw", need: "page", run: async (c) => send(c, await d.viewer.raw(...asked(c), c.url.searchParams.has("download"))) },
    {
      method: "GET", away: "open", path: "/api/files/cover", need: "page",
      run: async (c) => {
        const [p, from] = asked(c);
        let f: DiskFile;
        try {
          f = await d.viewer.info(p, from);
        } catch (e) {
          // Приложенный файл удалили: миниатюра видна, пока не ушла из кэша. Право на неё даёт запись о показе в ленте
          const was = failCode(e) === 404 ? (from.rights?.().shown(p) ?? from.via?.rights?.().shown(p)) : undefined;
          const kept = was && (await d.thumbs.kept(diskKey(was)));
          if (!kept) throw e;
          return sendCover(c, diskKey(was), kept);
        }
        if (f.kind !== "pdf" && f.kind !== "image") throw fail(NO_COVER, 415);
        sendCover(c, diskKey(f), await d.thumbs.get(diskKey(f), f.path, f.kind));
      },
    },
    ...pdfRoutes("/api/files", async (c) => {
      const f = await d.viewer.info(...asked(c));
      if (f.kind !== "pdf") throw fail(NOT_PDF, 415);
      return { file: f.path, key: diskKey(f) };
    }),
    {
      method: "POST", away: "open", path: "/api/files/site",
      run: async (c) => {
        const { url, cookie } = await d.viewer.site(...named(c), c.session);
        if (cookie) c.res.appendHeader("set-cookie", cookie);
        return { url };
      },
    },
    // Без заголовка панели: у рамки нет своего источника. Пускает случайный билет в адресе, а издалека ещё и его cookie (Viewer.site)
    { method: "GET", away: "ticket", path: "/api/files/site/([a-f0-9]{32})/(.+)", need: "open", run: async (c) => send(c, await d.viewer.page(c.at[0], c.at[1], c.origin, c.session, c.req.headers.cookie)) },
    // Издалека закрыто: окно открылось бы на домашнем компьютере
    { method: "POST", path: "/api/files/reveal", run: (c) => d.viewer.reveal(...named(c)) },
  ];
}

/** Издалека ничего не остаётся в телефоне: после выхода и отзыва кэш прочёл бы любой, у кого он в руках. */
export const offered = (c: Pick<Call, "from">, headers: Record<string, string>) => (c.from === "away" ? { ...headers, "cache-control": "no-store" } : headers);

export const NO_COVER = "Миниатюра бывает только у картинки и PDF.";
export const NOT_PDF = "Это не PDF.";

/**
 * PDF страницами: браузер телефона сам его не показывает. Список размеров — чтобы место под страницы стояло сразу, картинка
 * одной страницы (n — с единицы, w — ширина в точках) — по мере прокрутки. find проверяет право раньше, чем файл читается.
 */
export function pdfRoutes(at: string, find: (c: Call) => { file: string; key: string } | Promise<{ file: string; key: string }>): Route[] {
  return [
    { method: "GET", away: "open", path: `${at}/pdf`, run: async (c) => { const f = await find(c); return pdfSheets(f.file, f.key); } },
    {
      method: "GET", away: "open", path: `${at}/pdf/page`, need: "page",
      run: async (c) => {
        const f = await find(c);
        const n = Number(c.url.searchParams.get("n")), w = Number(c.url.searchParams.get("w"));
        sendCover(c, `${f.key}|${n}|${w}`, await pdfPage(f.file, f.key, n, w));
      },
    },
  ];
}

/** Отдать миниатюру или страницу PDF. Не нарисовалась — 415: панель оставит значок. */
export function sendCover(c: Pick<Call, "req" | "res" | "from">, key: string, image: Buffer | null) {
  if (!image) throw fail("Миниатюра не нарисовалась.", 415);
  const headers = offered(c, {
    "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'",
    "cross-origin-resource-policy": "same-origin", "cache-control": "private, no-cache",
  });
  const etag = `"${createHash("sha256").update(key).digest("base64url").slice(0, 22)}"`;
  if (unchanged(c.req, c.res, etag, headers)) return;
  // Картинки рисует sharp (WebP), страницу PDF — PDFium (PNG)
  c.res.writeHead(200, { ...headers, etag, "content-type": image[0] === 0x89 ? "image/png" : "image/webp", "content-length": String(image.length) });
  c.res.end(image);
}
