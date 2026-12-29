// Разбор изменений: запросы к ядру и неотправленные замечания. Замечания лежат в localStorage по запуску — переход на
// другую страницу, перезагрузка и вторая вкладка видят одно и то же; уходят они обычным сообщением (sendRun).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ChangesView, ReturnPreview } from "../../../core/changes-types.ts";
import { post } from "./control.ts";
import { remarksMessage, said, type Remark } from "./remark-text.ts";

const url = (run: string, tail = "") => `/api/runs/${encodeURIComponent(run)}/changes${tail}`;

async function get<T>(at: string): Promise<T> {
  const r = await fetch(at, { headers: { "x-jarvis": "1" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error ?? `ошибка ${r.status}`);
  return j as T;
}

export const fetchPreview = (run: string, file: string, hunk?: string) => get<ReturnPreview>(url(run, `/preview?file=${file}${hunk ? `&hunk=${encodeURIComponent(hunk)}` : ""}`));
export const giveBack = (run: string, file: string, hunk: string | undefined, stamp: string) => post<{ id: string; label: string; view: ChangesView }>(url(run, "/return"), { file, hunk, stamp });
export const undoReturn = (run: string, id: string) => post<{ id: string; label: string; view: ChangesView }>(url(run, "/undo"), { id });

/** Сколько файлов изменено: null — ещё неизвестно. mark — что в запуске сменилось, тогда счёт перечитывается. */
export function useChangesCount(run: string, mark: unknown): number | null {
  const [n, setN] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => void get<{ files: number }>(url(run, "/count")).then((v) => live && setN(v.files), () => undefined), 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [run, mark]);
  return n;
}

/**
 * Список изменений. Перечитывается, когда запуск двинулся (mark) и когда владелец вернулся в окно: он мог править файл в
 * редакторе. Прежний список при этом остаётся на экране, сбой перечитывания его не прячет.
 */
export function useChanges(run: string, mark: unknown) {
  const [view, setView] = useState<ChangesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const last = useRef(0);
  const put = useCallback((v: ChangesView) => {
    last.current++;
    setView(v);
    setError(null);
  }, []);
  const reload = useCallback(() => {
    // Ответ, который обогнал более свежий (возврат отдаёт список сам), уже не нужен
    const no = ++last.current;
    return get<ChangesView>(url(run)).then(
      (v) => no === last.current && put(v),
      (e: Error) => no === last.current && setError(e.message),
    );
  }, [run, put]);
  const first = useRef(true);
  useEffect(() => {
    const t = setTimeout(() => void reload(), first.current ? 0 : 800);
    first.current = false;
    return () => clearTimeout(t);
  }, [reload, mark]);
  useEffect(() => {
    const again = () => void reload();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [reload]);
  return { view, error, reload, put };
}

// ---------- замечания ----------

const name = (run: string) => `jarvis:remarks:${run}`;
const subs = new Set<() => void>();
/** Разобранный список на строку хранилища: useSyncExternalStore ждёт одну и ту же ссылку, пока ничего не сменилось. */
const parsed = new Map<string, { raw: string; list: Remark[] }>();
/** Хранилище браузера выключено или переполнено: замечания живут, пока открыта страница. */
const memory = new Map<string, string>();
const NONE: Remark[] = [];

function read(run: string): Remark[] {
  let raw = memory.get(run) ?? null;
  if (raw === null)
    try {
      raw = localStorage.getItem(name(run));
    } catch {
      // хранилище недоступно — замечаний нет
    }
  if (!raw) return NONE;
  const known = parsed.get(run);
  if (known?.raw === raw) return known.list;
  let list: Remark[] = NONE;
  try {
    const v = JSON.parse(raw) as unknown;
    if (Array.isArray(v)) list = v.filter((x): x is Remark => ["id", "path", "code", "start", "where", "text"].every((k) => typeof (x as Record<string, unknown> | null)?.[k] === "string"));
  } catch {
    // битая запись — пустой список
  }
  parsed.set(run, { raw, list });
  return list;
}

/** Правка по нынешнему списку, а не по тому, что видел экран: вторая вкладка могла дописать своё. */
export function editRemarks(run: string, fn: (list: Remark[]) => Remark[]) {
  const next = fn(read(run));
  const raw = next.length ? JSON.stringify(next) : "";
  try {
    if (raw) localStorage.setItem(name(run), raw);
    else localStorage.removeItem(name(run));
    memory.delete(run);
  } catch {
    memory.set(run, raw);
  }
  subs.forEach((f) => f());
}

const watch = (f: () => void) => {
  subs.add(f);
  window.addEventListener("storage", f);
  return () => {
    subs.delete(f);
    window.removeEventListener("storage", f);
  };
};

export const useRemarks = (run: string): Remark[] => useSyncExternalStore(watch, () => read(run));
/** Последняя правка замечаний в хранилище браузера не легла: перезагрузка страницы её потеряет. */
export const useUnsaved = (run: string): boolean => useSyncExternalStore(watch, () => memory.has(run));

/** Запись соседней вкладки доходит до этой не мгновенно: столько ждём, взяв очередь, прежде чем читать список. */
const SETTLE_MS = 120;

/**
 * Отправить замечания ровно один раз, даже если кнопку нажали в двух вкладках: вкладки ждут друг друга, и список читается
 * заново, когда очередь дошла. sent — сколько ушло; 0 — их уже отправила другая вкладка; null — не ушло, замечания целы.
 */
export function sendRemarks(run: string, view: ChangesView | null, send: (text: string) => Promise<{ runId?: string } | null>): Promise<{ sent: number; runId?: string } | null> {
  const work = async () => {
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    const ready = read(run).filter(said);
    if (!ready.length) return { sent: 0 };
    const text = remarksMessage(ready, view);
    if (!text) return null;
    const sent = new Map(ready.map((r) => [r.id, said(r)]));
    const got = await send(text);
    if (!got) return null;
    // Дописанное, пока сообщение уходило, не пропадает
    editRemarks(run, (list) => list.filter((r) => sent.get(r.id) !== said(r)));
    return { sent: sent.size, runId: got.runId };
  };
  return navigator.locks ? navigator.locks.request(name(run), work) : work();
}
