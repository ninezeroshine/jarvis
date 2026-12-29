// Команды проекта и «Что знает разговор» со стороны панели: запросы и вывод идущей команды. Чтение здесь закрыто заголовком x-jarvis, поэтому запросы свои, а не useJson.
import { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "./store.ts";
import type { ActionRun } from "./types.ts";

export async function getOwn<T>(url: string): Promise<T> {
  const r = await fetch(url, { headers: { "x-jarvis": "1" } });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(j.error ?? `ядро ответило ${r.status}`);
  return j;
}

export const projectUrl = (id: string, what: string) => `/api/projects/${encodeURIComponent(id)}/${what}`;

/** Данные ядра с загрузкой и ошибкой; прежние при сбое остаются. rev сменился — перечитать. put — ответ на действие сразу в данные. */
export function useOwn<T>(url: string, rev: unknown): { data: T | null; error: string | null; reload: () => void; put: (d: T) => void } {
  const [s, setS] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  const [n, setN] = useState(0);
  const conn = useStore((x) => x.conn);
  useEffect(() => {
    let alive = true;
    getOwn<T>(url).then(
      (data) => alive && setS({ data, error: null }),
      (e: Error) => alive && setS((p) => ({ data: p.data, error: e.message })),
    );
    return () => {
      alive = false;
    };
  }, [url, n, rev, conn === "open"]);
  return { ...s, reload: useCallback(() => setN((x) => x + 1), []), put: useCallback((data: T) => setS({ data, error: null }), []) };
}

const NONE: ActionRun[] = [];
export const useActionRuns = () => useStore((s) => s.snap?.actions ?? NONE);

const POLL_MS = 700;
/** Вывод последнего запуска: пока команда идёт — по частям, потом последний раз. startedAt — чей это вывод. */
export function useActionLog(project: string, run: ActionRun, open: boolean): { text: string; dropped: boolean; error: string | null; loaded: boolean } {
  const [s, setS] = useState({ text: "", dropped: false, error: null as string | null, loaded: false });
  const rev = useRef(-1);
  const live = run.state === "running" || run.state === "stopping";
  useEffect(() => {
    rev.current = -1;
    setS({ text: "", dropped: false, error: null, loaded: false });
  }, [run.startedAt]);
  useEffect(() => {
    if (!open) return;
    let timer = 0, alive = true;
    const ask = async () => {
      try {
        const r = await getOwn<{ rev: number; text?: string; dropped?: boolean }>(`${projectUrl(project, "actions/log")}?command=${encodeURIComponent(run.command)}&rev=${rev.current}`);
        if (!alive) return;
        rev.current = r.rev;
        if (r.text !== undefined) setS({ text: r.text, dropped: !!r.dropped, error: null, loaded: true });
        else setS((p) => (p.error ? { ...p, error: null } : p));
      } catch (e) {
        if (alive) setS((p) => ({ ...p, error: (e as Error).message }));
      }
      if (alive && live) timer = window.setTimeout(ask, POLL_MS);
    };
    void ask();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [project, run.command, run.startedAt, live, open]);
  return s;
}

/** «7 с», «2:13», «1:04:09» — время идущей команды. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} с`;
  const p = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${p(m)}:${p(s % 60)}` : `${m}:${p(s % 60)}`;
}

/** Адрес для кнопки: «localhost:5173/app». */
export const shortUrl = (u: string) => u.replace(/^https?:\/\//, "").replace(/\/$/, "");
