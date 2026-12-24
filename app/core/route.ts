// Маршрут запуска: на какой модели идти сейчас, если выбранная закрыта. Чистая функция без ядра и Node: факты о моделях
// (известна ли, включена ли программа, закрыта ли квотой, какой уровень) даёт вызывающий (Control.routeFacts).
//
// Правила:
// - резерв берётся только из списка владельца, порядок — его;
// - резерв не выше выбора по уровню (tierRaise): рабочая не уступает место старшей;
// - программа выбора выключена — причина словами и переход к резерву: выбор верный, работать на нём сейчас нельзя;
// - выбор, которого никто не знает, — отказ без подмены: опечатку резерв не прячет; программа ещё не назвала своих моделей —
//   тоже отказ, но с её причиной («войди в подписку»), а не с «неизвестной моделью»;
// - утренний обход идёт только на выборе: без владельца поставщика не меняют;
// - все закрыты квотой — ждать до ближайшего сброса, иначе — отказ с причиной.
import { tierRaise, type Tier } from "./engines/tiers.ts";

export interface RouteReq {
  /** [выбор, ...резервы владельца]: ссылки на уровень («codex/tier:mid») или имена моделей. */
  refs: readonly string[];
  source: "owner" | "lead" | "morning";
}

export interface RouteFacts {
  /** Модель по ссылке; null — ссылку никто не знает или её программа выключена (off). */
  resolve(ref: string): string | null;
  /** Программа ссылки известна, но выключена: причина словами. null — включена или такой программы нет. */
  off(ref: string): string | null;
  /** Программа ссылки включена, но своих моделей ещё не назвала (не вошла в подписку, список не пришёл): причина словами. */
  unlisted(ref: string): string | null;
  /** Почему модель не годится этой роли (программа выключена, не умеет роль), или null. Квота — отдельно. */
  problem(model: string): string | null;
  /** До какого времени модель закрыта квотой (подписка или свой лимит), 0 — открыта. */
  closedUntil(model: string): number;
  /** Причина закрытия квотой словами («Лимит подписки ChatGPT исчерпан»). */
  closedWords(model: string): string;
  /** Уровень модели или ссылки; ссылка называет его и у выключенной программы. */
  tier(model: string): Tier | null;
}

export type Decision =
  | { kind: "start"; model: string; why: string; skipped: { ref: string; why: string }[] }
  | { kind: "wait"; model: string; why: string; recheckAtMs: number }
  | { kind: "blocked"; why: string };

/** Выбрать модель. В start.why — почему не выбор (пусто, если идёт выбор); skipped — чем отказали остальные ссылки. */
export function route(req: RouteReq, f: RouteFacts): Decision {
  const [first, ...rest] = req.refs;
  const main = first ? f.resolve(first) : null;
  const off = first && !main ? f.off(first) : null;
  if (!first || (!main && !off)) return { kind: "blocked", why: first ? (f.unlisted(first) ?? `Неизвестная модель «${first}»: резерв опечатку не заменяет`) : "Модель не выбрана" };
  const skipped: { ref: string; why: string }[] = [];
  // Ближайший сброс среди закрытых квотой и чья это модель: её и ждать
  let wake: { at: number; model: string } | null = null;
  const check = (model: string): string | null => {
    const p = f.problem(model);
    if (p) return p;
    const at = f.closedUntil(model);
    if (!at) return null;
    if (!wake || at < wake.at) wake = { at, model };
    return f.closedWords(model);
  };
  const mainWhy = main ? check(main) : off;
  if (main && !mainWhy) return { kind: "start", model: main, why: "", skipped };
  skipped.push({ ref: first, why: mainWhy! });
  if (req.source !== "morning") {
    const top = f.tier(main ?? first);
    for (const ref of rest) {
      const model = f.resolve(ref);
      const why = !model ? (f.off(ref) ?? f.unlisted(ref) ?? `неизвестная модель «${ref}»`) : tierRaise(top, f.tier(model)) ? "выше уровнем, чем выбор: резерв уровень не повышает" : check(model);
      if (!why && model) return { kind: "start", model, why: `${mainWhy}: идёт резерв ${ref}`, skipped };
      skipped.push({ ref, why: why! });
    }
  }
  // Ждать есть чего, только если кто-то из списка закрыт квотой (а не выключен): его сброс и откроет
  const w = wake as { at: number; model: string } | null;
  if (w) return { kind: "wait", model: w.model, why: `${mainWhy}${skipped.length > 1 ? "; резервы тоже недоступны" : ", резерва в списке нет"}`, recheckAtMs: w.at };
  return { kind: "blocked", why: skipped.length === 1 ? skipped[0]!.why : skipped.map((s) => `${s.ref}: ${s.why}`).join("; ") };
}
