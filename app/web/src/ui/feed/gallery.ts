// Галерея разговора: все картинки и видео ленты одним списком, по её порядку. Собирается здесь и только в тот миг, когда
// открыли снимок: карточка, шаг, вложение и миниатюра под ответом лишь называют его. Остальные файлы листаются своим списком.
import type { RunItem } from "../../lib/types.ts";
import { attachmentKind, dimsOf, diskPicture, isShot, knownFile, openSource, scopeOf, shotKind, talkedAbout, type Card, type Source } from "../../lib/files.ts";
import { parseMarkdown } from "../../lib/markdown.ts";
import { textOf, type ToolStep } from "./tools.ts";

const PICTURE = /\.(png|jpe?g|webp|gif|avif|bmp|ico)$/i;
/** Картинка, которую агент прочитал сам, а её копии программа ядру не отдала (Codex, Gemini): показывается файл с диска. */
const readPicture = (t: ToolStep) => (t.name === "Read" && t.status === "ok" && !t.images?.length && !t.imagesLost && t.file && PICTURE.test(t.file) ? t.file : null);
/** Картинки шага: что увидел агент. */
export function stepShots(t: ToolStep, scope: string): Source[] {
  const path = readPicture(t);
  return path ? [{ from: "disk", path, scope, kind: "image", mtime: t.t }] : (t.images ?? []).map((file) => ({ from: "attachment", file, origin: t.origin, step: textOf(t) }));
}
export const cardSource = ({ file: f, scope }: Card): Source => ({ from: "disk", path: f.path, scope, was: { size: f.size, mtime: f.mtime }, kind: shotKind(f.kind), mtime: f.mtime, dims: dimsOf(f), caption: f.caption });

const flat = (p: string) => p.replace(/\\/g, "/").toLowerCase();
/** В тексте есть имя картинки или видео: остальные тексты разбирать незачем. */
const NAMES_SHOT = /\.(png|jpe?g|webp|gif|avif|bmp|svg|mp4|webm|mov|m4v|mkv)\b/i;

/**
 * Без повторов: показанный дважды файл стоит на месте последнего показа, а нажатый — там, где нажали (here — его запись ленты).
 * Снимок, который агент перед показом сам прочитал с диска, — тот же файл: остаётся карточка.
 */
export function galleryOf(items: readonly RunItem[], runId: string, here?: string): Source[] {
  const out = new Map<string, { item: string; source: Source }>();
  const read = new Map<string, string>(), mine = new Set<string>();
  const put = (item: string, key: string, source: Source) => {
    if (here && here !== item && out.get(key)?.item === here) return;
    out.delete(key);
    out.set(key, { item, source });
  };
  const about = talkedAbout(items);
  const shown = (item: string, c: Card) => {
    if (!shotKind(c.file.kind)) return;
    const key = flat(c.file.path), seen = read.get(key);
    if (seen && out.get(seen)?.item !== here) out.delete(seen);
    read.delete(key);
    put(item, key, cardSource(c));
  };
  const named = (item: string, text: string, scope: string) => {
    if (!NAMES_SHOT.test(text)) return;
    const { files } = parseMarkdown(text, { file: (raw) => knownFile(scope, raw), picture: (f) => diskPicture(f, scope), attached: () => false, color: () => null });
    for (const f of files.values()) if (shotKind(f.kind) && !out.has(flat(f.path))) put(item, flat(f.path), { from: "disk", path: f.path, scope, kind: shotKind(f.kind), mtime: f.mtime });
  };
  for (const it of items) {
    if (it.k === "user")
      for (const file of it.files ?? []) {
        mine.add(file.name);
        if (shotKind(attachmentKind(file))) put(it.id, file.id, { from: "attachment", file });
      }
    if (it.k === "tool")
      for (const s of stepShots(it, scopeOf({ runId }))) {
        // Вложение, которое агент открыл, уже стоит у реплики владельца
        if (s.from === "attachment" && s.origin?.kind === "attachment" && it.id !== here && mine.has(s.origin.text)) continue;
        put(it.id, s.from === "disk" ? flat(s.path) : s.file.id, s);
        if (s.from === "attachment" && it.file && it.images!.length === 1) read.set(flat(it.file), s.file.id);
      }
    if (it.k === "text") named(it.id, it.text, scopeOf({ runId, via: about.get(it.id) }));
    if (it.k === "report") named(it.id, it.text, scopeOf({ runId, via: it.from }));
    if (it.k === "files" || it.k === "report") for (const file of it.files ?? []) shown(it.id, { file, scope: scopeOf({ runId, via: it.k === "report" ? it.from : undefined }) });
  }
  return [...out.values()].map((x) => x.source);
}

/** Файлы, приложенные карточками, кроме снимков: документ листается по документам. Показанный дважды — один раз, последней карточкой. */
function papers(items: readonly RunItem[], runId: string): Source[] {
  const last = new Map<string, Source>();
  for (const it of items)
    if (it.k === "files" || it.k === "report")
      for (const file of it.files ?? []) {
        if (shotKind(file.kind)) continue;
        last.delete(file.path);
        last.set(file.path, cardSource({ file, scope: scopeOf({ runId, via: it.k === "report" ? it.from : undefined }) }));
      }
  return [...last.values()];
}

/** Открыть файл ленты: снимок — в галерее разговора, остальное — среди приложенных файлов или своих соседей (among). */
export function openInFeed(items: readonly RunItem[], runId: string, s: Source, item?: string, among?: readonly Source[]): void {
  openSource(s, isShot(s) ? galleryOf(items, runId, item) : (among ?? papers(items, runId)));
}
