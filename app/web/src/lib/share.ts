// «Поделиться»: файл сначала скачивается в память, потом открывается системное окно. Браузер открывает его только сразу
// после касания, а большой файл едет дольше, — тогда он ждёт готовым и просит нажать ещё раз (ui/ShareBar.tsx).
import { useSyncExternalStore } from "react";
import type { ViewKind } from "../../../core/view-rules.ts";
import { sizeText } from "./attachments.ts";
import { readParts } from "./files.ts";

export interface Shareable {
  name: string;
  kind: ViewKind;
  size: number;
  /** Адрес, по которому ядро отдаёт байты. */
  url: string;
}
export interface Sharing {
  name: string;
  state: "load" | "ready" | "error";
  /** Скачано, от 0 до 100. */
  pct: number;
  error?: string;
}

/** Файл держится в памяти вкладки: больше телефон не осилит. */
const MAX = 300 * 1024 * 1024;
const TYPE: Partial<Record<ViewKind, string>> = { image: "image/png", svg: "image/svg+xml", video: "video/mp4", audio: "audio/mpeg", pdf: "application/pdf", other: "application/octet-stream" };

/** Примет ли системное окно такой файл: у браузера свой список видов, поэтому спрашивается про каждый. */
export function shareable(f: Pick<Shareable, "name" | "kind">): boolean {
  if (typeof navigator.canShare !== "function") return false;
  return navigator.canShare({ files: [new File(["x"], f.name, { type: TYPE[f.kind] ?? "text/plain" })] });
}

let now: Sharing | null = null;
let file: File | null = null;
let stop: AbortController | null = null;
const subs = new Set<() => void>();
function set(next: Sharing | null) {
  now = next;
  if (!next) file = null;
  subs.forEach((f) => f());
}
export const useSharing = () => useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => now);

export function dropShare(): void {
  stop?.abort();
  stop = null;
  set(null);
}

export async function share(f: Shareable): Promise<void> {
  dropShare();
  const { name } = f;
  const fail = (error: string) => set({ name, state: "error", pct: 0, error });
  if (f.size > MAX) return fail(`Файл больше ${sizeText(MAX)}: так его не передать. Скачай его и отправь из загрузок.`);
  const mine = (stop = new AbortController());
  set({ name, state: "load", pct: 0 });
  try {
    const r = await fetch(f.url, { headers: { "x-jarvis": "1" }, signal: mine.signal });
    if (!r.ok || !r.body) return fail(((await r.json().catch(() => ({}))) as { error?: string }).error ?? "Файл не скачался. Попробуй ещё раз.");
    const parts = await readParts(r, f.size, (pct) => pct !== now?.pct && set({ name, state: "load", pct }));
    file = new File(parts, name, { type: (r.headers.get("content-type") ?? "").split(";")[0] });
  } catch (e) {
    if (mine.signal.aborted) return;
    return fail(navigator.onLine === false ? "Нет связи: файл не скачался. Попробуй, когда связь вернётся." : `Файл не скачался: ${(e as Error).message}`);
  }
  await openShare();
}

/** Системное окно с готовым файлом. Касание устарело — файл остаётся ждать кнопки. */
export async function openShare(): Promise<void> {
  if (!file) return;
  const { name } = file;
  try {
    await navigator.share({ files: [file] });
  } catch (e) {
    const why = (e as DOMException).name;
    if (why === "NotAllowedError") return set({ name, state: "ready", pct: 100 });
    if (why !== "AbortError") return set({ name, state: "error", pct: 0, error: "Система не приняла этот файл. Скачай его и отправь из загрузок." });
  }
  set(null);
}
