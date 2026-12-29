import { fail } from "../errors.ts";
import type { Away, Call } from "../http.ts";
import type { Run } from "../runner.ts";

/** Согласие тратить кредиты — это деньги: издалека с подтверждением, где бы оно ни стояло (старт, предложение, продолжение). */
export const creditsAway = (agreed: (b: Call["b"]) => boolean) => ({ b }: Call): Away => (agreed(b) ? "confirm" : "open");
/** Согласие внутри условий долгой работы; форму условий проверяет core/long.ts. */
export const longCredits = (b: Call["b"]): boolean => (b.long as { credits?: unknown } | null | undefined)?.credits === true;
/** Работа, которой кредиты уже разрешены, с новыми пределами и после паузы тратит дальше: это та же трата. Пауза — нет. */
export const longAway = (get: (id: string) => Pick<Run, "job">) => ({ at, b }: Call): Away =>
  (b.action === "resume" && b.credits === true) || (b.action !== "pause" && get(at[0]!).job?.data.credits === true) ? "confirm" : "open";

export function longAction(run: Run, body: Record<string, unknown>) {
  if (!run.job) throw fail("Это обычная сессия", 400);
  if (body.action === "limits") return run.job.limits(body.limits);
  if (body.action === "pause") return run.job.pause();
  if (body.action === "resume") return run.job.resume(body.credits === true);
  throw fail("Выбери паузу или продолжение", 400);
}
