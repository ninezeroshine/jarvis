// Подробность ленты: один переключатель на весь Jarvis — живые запуски, разговоры ведущих и история сессий.
// Как в десктопе Claude Code: обычный → с мыслями → полный, Ctrl+O по кругу. Выбор живёт в этом браузере.
import { useCallback, useState, useSyncExternalStore } from "react";
import type { StepDiff } from "./types.ts";

export type FeedLevel = "plain" | "think" | "full";
export const FEED_LEVELS: { value: FeedLevel; label: string; hint: string }[] = [
  { value: "plain", label: "обычный", hint: "шаги свёрнуты, мыслей не видно" },
  { value: "think", label: "с мыслями", hint: "мысли — свёрнутой строкой" },
  { value: "full", label: "полный", hint: "раскрыто всё: мысли, правки, вывод" },
];

const KEY = "jarvis:feed";
const read = (): FeedLevel => {
  try {
    const v = localStorage.getItem(KEY);
    return FEED_LEVELS.find((l) => l.value === v)?.value ?? "think";
  } catch {
    return "think";
  }
};
let level = read();
const subs = new Set<() => void>();

export function nextFeedLevel() {
  level = FEED_LEVELS[(FEED_LEVELS.findIndex((l) => l.value === level) + 1) % FEED_LEVELS.length]!.value;
  try {
    localStorage.setItem(KEY, level);
  } catch {
    // хранилище закрыто: выбор действует до перезагрузки вкладки
  }
  subs.forEach((f) => f());
}

export const useFeedLevel = () => useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => level);

/** Раскрытие строк: режим задаёт вид по умолчанию, клик меняет одну строку, смена режима возвращает всех к виду режима. */
export function useOpenSet(full: boolean): [(id: string) => boolean, (id: string) => void] {
  const [own, setOwn] = useState<{ full: boolean; ids: ReadonlySet<string> }>({ full, ids: new Set() });
  const ids = own.full === full ? own.ids : null;
  const toggle = useCallback(
    (id: string) =>
      setOwn((s) => {
        const next = new Set(s.full === full ? s.ids : []);
        if (!next.delete(id)) next.add(id);
        return { full, ids: next };
      }),
    [full],
  );
  return [(id) => full !== !!ids?.has(id), toggle];
}

/** «думал 5 с»; сколько — не сказано программой, значит и строка без времени. */
export const thoughtLabel = (ms?: number) => (ms === undefined ? "мысль" : `думал ${secs(ms)}`);
export const secs = (ms: number) => {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} с` : s < 3600 ? `${Math.floor(s / 60)} мин ${s % 60} с` : `${Math.floor(s / 3600)} ч ${Math.floor((s % 3600) / 60)} мин`;
};
/** Хвост строки «ещё N»: мысли в свёрнутой середине группы не пропадают молча. */
export const hiddenThoughts = (n: number) => (n ? ` · мыслей: ${n}` : "");
/** Первая строка мысли без разметки: по ней понятно, стоит ли раскрывать. */
export const gist = (text: string) => text.replace(/[*#`_]+/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
export const diffWords = (d: StepDiff) => `добавлено строк: ${d.add}, убрано: ${d.del}`;
