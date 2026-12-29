// Лимит подписки ChatGPT, как его отдаёт Codex (account/rateLimits/read), в окна для карточки и правил ядра.
//
// Ответ несёт два представления одного и того же: rateLimits — прежний вид одним лимитом, rateLimitsByLimitId — лимиты
// по id (например, «codex»). Прежний вид повторяет один из лимитов карты, поэтому берётся только тогда, когда карты
// нет или его id в ней не встречается: иначе одно окно посчиталось бы дважды. Прежний вид без id при непустой карте —
// тот же повтор без имени: он пропускается.
import { ENGINE_WINDOWS } from "../../limits.ts";
import type { LongEngine } from "../../long-types.ts";

export const codexLong: LongEngine = {
  level: "persistent",
  problem(role, mode, levels, speed) {
    if (!levels.some(m => m.id === this.level)) return "Модель не предлагает Persistent";
    if ((role && role !== "work") || mode === "plan" || speed) return "Persistent доступен для работы без ускорения";
    return null;
  },
  select(lim, guard, now) {
    const windows = lim.windows.filter(w => w.limit === "codex" && Number.isFinite(w.usedPct) && (!w.resetsAt || w.resetsAt > now));
    const week = windows.find(w => w.window === "weekly" && !!w.resetsAt);
    // Держим именно исчерпанное окно. Если отказ без процентов, уточняем по следующему замеру.
    const blocked = windows.filter(w => w.usedPct >= guard || w.usedPct >= 100)
      .sort((a, b) => b.usedPct - a.usedPct || (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
    return { windows, week, blocked };
  },
};

export interface CodexWindow {
  /** id лимита у программы («codex»); у прежнего вида без id — «codex». */
  limit: string;
  /** Название лимита у программы, если она его дала. */
  title: string | null;
  /** Окно: «5h», «weekly» (ключи ENGINE_WINDOWS) или длительность словами программы («90m», «3d»). */
  window: string;
  usedPct: number;
  /** Сброс окна, мс; null — программа срок не дала. */
  resetsAt: number | null;
}

export interface CodexLimits {
  windows: CodexWindow[];
  /** На аккаунте есть купленные кредиты: лимит плана может кончиться посреди хода, и Codex начнёт тратить их. */
  credits: { has: boolean; unlimited: boolean } | null;
  /** Программа сама сказала, что лимит достигнут (rateLimitReachedType, spendControlReached, ordinaryUsageAllowed false); null — нет. */
  reached: string | null;
  /** Тариф по замеру лимита (planType); null — не сказан. */
  plan: string | null;
}

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v: unknown): string | null => (typeof v === "string" && v ? v.slice(0, 80) : null);

/** Окно по длительности: 300 минут — «5h», 10080 — «weekly», остальное — длительность словами программы. */
export function windowId(mins: number | null): string {
  if (mins === null) return "window";
  for (const [id, w] of Object.entries(ENGINE_WINDOWS)) if (w.ms === mins * 60e3) return id;
  return mins % 1440 === 0 ? `${mins / 1440}d` : mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
}

/**
 * Срок сброса в мс. Схема программы единиц не называет; у счётчиков Codex это секунды Unix.
 * ponytail: единицы сверить на живом ответе после входа владельца; число больше 1e12 уже считается миллисекундами.
 */
export function resetMs(v: unknown): number | null {
  const n = num(v);
  if (n === null || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n;
}

/** Снимки лимитов без повторов: сначала карта по id, прежний вид — только если в карте его нет. */
function snapshots(r: Raw): [string, Raw][] {
  const out = new Map<string, Raw>();
  const byId = obj(r.rateLimitsByLimitId);
  for (const [id, s] of Object.entries(byId ?? {})) {
    const snap = obj(s);
    if (snap) out.set(text(snap.limitId) ?? id, snap);
  }
  const single = obj(r.rateLimits);
  if (single) {
    const id = text(single.limitId);
    if (id ? !out.has(id) : out.size === 0) out.set(id ?? "codex", single);
  }
  return [...out];
}

/** Разобрать ответ account/rateLimits/read. Незнакомое поле или окно без процента пропускается, а не роняет разбор. */
export function readLimits(response: unknown): CodexLimits {
  const r = obj(response) ?? {};
  const windows: CodexWindow[] = [];
  // Кредиты по всем лимитам: хоть один говорит «есть» — есть
  const credits = { seen: false, has: false, unlimited: false };
  // Запрет всего аккаунта сильнее отдельных групп. Неизвестный id не доказывает, что его тратит эта модель.
  let reached: string | null = r.ordinaryUsageAllowed === false ? "ordinary_usage_blocked" : r.spendControlReached === true ? "spend_control_reached" : text(r.rateLimitReachedType);
  let plan: string | null = null;
  for (const [limit, s] of snapshots(r)) {
    for (const key of ["primary", "secondary"] as const) {
      const w = obj(s[key]);
      const used = num(w?.usedPercent);
      if (!w || used === null) continue;
      windows.push({ limit, title: text(s.limitName), window: windowId(num(w.windowDurationMins)), usedPct: Math.max(0, Math.min(100, used)), resetsAt: resetMs(w.resetsAt) });
    }
    const c = obj(s.credits);
    if (c && (c.hasCredits === true || c.unlimited === true || (c.hasCredits === false && c.unlimited === false && limit === "codex")))
      Object.assign(credits, { seen: true, has: credits.has || c.hasCredits === true, unlimited: credits.unlimited || c.unlimited === true });
    if (limit === "codex") reached ??= text(s.rateLimitReachedType) ?? (s.spendControlReached === true ? "spend_control_reached" : null);
    plan ??= text(s.planType);
  }
  return { windows, credits: credits.seen ? { has: credits.has, unlimited: credits.unlimited } : null, reached, plan };
}

/** Меню смотрит последний замер. Перед turn/start решение принимается заново, по свежему ответу. */
export function fastOff(lim: CodexLimits | null): string | undefined {
  if (!lim?.credits) return "Codex не подтвердил отсутствие купленных кредитов";
  if (lim.credits.has || lim.credits.unlimited) return "на подписке есть кредиты, Codex может их потратить";
  return undefined;
}
