// Остаток лимита подписки Google у программы Antigravity CLI: служебная команда «agy -p /usage --output-format json».
// Модель при этом не вызывается, разговор не создаётся. Лимит общий на группу моделей («Gemini Models»,
// «Claude and GPT models»), у группы два окна: 5 часов и неделя. Какие модели входят в группу, программа называет
// сама в описании группы.
import { PROGRAM, service, type ProgramDeps } from "./program.ts";

export const USAGE_LINE = `${PROGRAM} -p /usage --output-format json --print-timeout 30s`;

export interface UsageGroup {
  name: string;
  /** Описание группы у программы: в нём перечислены названия моделей группы. */
  description: string;
  windows: { id: string; remainingPct: number; resetsAt: number | null }[];
}

/** Группы лимита из ответа программы. Незнакомый ответ — null: остаток не выдумывается. */
export function parseGroups(stdout: string): UsageGroup[] | null {
  let groups: unknown;
  try {
    groups = (JSON.parse(stdout.slice(stdout.indexOf("{"))) as { command?: { data?: { groups?: unknown } } }).command?.data?.groups;
  } catch {
    return null;
  }
  if (!Array.isArray(groups)) return null;
  type Bucket = { window?: unknown; remaining_fraction?: unknown; reset_time?: unknown };
  const out: UsageGroup[] = [];
  for (const g of groups as { name?: unknown; description?: unknown; buckets?: unknown }[]) {
    if (!g || !Array.isArray(g.buckets)) continue;
    const windows: UsageGroup["windows"] = [];
    for (const b of g.buckets as Bucket[]) {
      if (typeof b?.remaining_fraction !== "number" || typeof b.window !== "string") continue;
      const at = typeof b.reset_time === "string" ? Date.parse(b.reset_time) : NaN;
      // У окна, которое ещё не начато, программа ставит срок 1970-01-01: это «срока нет», а не дата
      windows.push({ id: b.window.slice(0, 20), remainingPct: Math.max(0, Math.min(100, Math.round(b.remaining_fraction * 100))), resetsAt: Number.isFinite(at) && at > 0 ? at : null });
    }
    out.push({ name: typeof g.name === "string" ? g.name : "", description: typeof g.description === "string" ? g.description : "", windows });
  }
  return out;
}

// Консультант Neon и движок Antigravity спрашивают одну и ту же подписку одной командой. Одновременные вызовы
// получают один ответ одного процесса, а каждый удачный ответ видят все, кто слушает ту же программу: остаток,
// который консультант прочитал после вопроса, становится замером движка и наоборот. Программа — по функции запуска
// из подмен (в бою у обоих она штатная), поэтому проверки с разными подменами друг друга не видят.
// Кэша по времени нет: два вызова подряд — два запроса.
type Listener = (groups: UsageGroup[]) => void;
/** Ответ на вопрос об остатке. words — что программа сказала вместо остатка (groups null); молчала — пусто. */
export interface UsageAnswer {
  groups: UsageGroup[] | null;
  words: string;
}
const running = new Map<unknown, Promise<UsageAnswer>>();
const listeners = new Map<unknown, Set<Listener>>();
const keyOf = (d: ProgramDeps): unknown => d.spawn ?? "default";

/** Слушать удачные ответы программы, кто бы ни спросил. */
export function onUsage(d: ProgramDeps, fn: Listener): void {
  const key = keyOf(d);
  listeners.set(key, (listeners.get(key) ?? new Set()).add(fn));
}

/** Спросить остаток у программы. null — не ответила или ответ незнаком. */
export const usage = async (d: ProgramDeps): Promise<UsageGroup[] | null> => (await usageAnswer(d)).groups;

/** Тот же вопрос вместе со словами программы: карточка подписки отличает по ним «не вошла» от «не ответила». */
export function usageAnswer(d: ProgramDeps): Promise<UsageAnswer> {
  const key = keyOf(d);
  const was = running.get(key);
  if (was) return was;
  const now = (async () => {
    try {
      const raw = await service(d, USAGE_LINE);
      const groups = raw.timedOut ? null : parseGroups(raw.out);
      if (groups) for (const fn of listeners.get(key) ?? []) {
        try {
          fn(groups);
        } catch {
          // слушатель не ломает ответ тому, кто спросил
        }
      }
      return { groups, words: groups ? "" : `${raw.err} ${raw.out.slice(-2000)}`.trim() };
    } finally {
      running.delete(key);
    }
  })();
  running.set(key, now);
  return now;
}
