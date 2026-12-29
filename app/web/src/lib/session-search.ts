// Поиск сессий: по названию и проекту — сразу, по снимку; по первой и последней реплике — у ядра: в снимке их нет.
import { useEffect, useMemo, useState } from "react";
import type { ProjectSummary, SessionSummary } from "./types.ts";

const DELAY_MS = 180;
const NONE: ReadonlySet<string> = new Set();

/** Подходит ли сессия запросу; failed — ядро не ответило, и найденное неполно; busy — ответа ещё ждём. */
export function useSessionSearch(q: string, projects: readonly ProjectSummary[] | undefined): { match: (s: SessionSummary) => boolean; busy: boolean; failed: boolean } {
  const needle = q.trim().toLowerCase();
  const [found, setFound] = useState<{ q: string; ids: ReadonlySet<string>; failed: boolean }>({ q: "", ids: NONE, failed: false });
  useEffect(() => {
    if (!needle) return;
    const stop = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const r = await fetch(`/api/sessions?q=${encodeURIComponent(needle)}`, { signal: stop.signal });
        if (!r.ok) throw new Error(String(r.status));
        setFound({ q: needle, ids: new Set(((await r.json()) as { ids: string[] }).ids), failed: false });
      } catch {
        if (!stop.signal.aborted) setFound({ q: needle, ids: NONE, failed: true });
      }
    }, DELAY_MS);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [needle]);

  const names = useMemo(() => new Map((projects ?? []).map((p) => [p.id, p.name])), [projects]);
  const mine = found.q === needle;
  const ids = mine ? found.ids : NONE;
  const match = useMemo(() => {
    const words = needle.split(/\s+/).filter(Boolean);
    return (s: SessionSummary) => {
      if (!words.length || ids.has(s.id)) return true;
      const hay = `${s.title} ${names.get(s.project) ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    };
  }, [needle, ids, names]);
  return { match, busy: !!needle && !mine, failed: mine && found.failed && !!needle };
}
