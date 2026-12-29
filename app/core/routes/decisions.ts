// Решения владельца на карточках запуска: ответ на разрешение, вопрос и план, отзыв разрешения «до конца запуска».
import type { Control } from "../control.ts";
import { fail } from "../errors.ts";
import { str, type Route } from "../http.ts";
import type { Decision } from "../run-types.ts";
import { isMode, runAction } from "./runs.ts";

export interface DecisionDeps {
  control: Pick<Control, "get" | "decide" | "revokeGrant">;
}

export function decisionRoutes({ control }: DecisionDeps): Route[] {
  return [
    {
      ...runAction(control, "decide", (run, b, from) => control.decide(run.id, str(b.itemId, 60), decision(b.decision), from)),
      // Разрешить правку настроек программ и кода Jarvis издалека — с отпечатком на эту самую карточку. Отклонить — без него
      away: ({ at, b }) => ((b.decision as { allow?: unknown } | undefined)?.allow === true && control.get(at[0]).needsProof(str(b.itemId, 60)) ? "confirm" : "open"),
    },
    // Только сужает то, что идёт без карточки
    runAction(control, "revoke", (run, b) => control.revokeGrant(run.id, str(b.tool, 200))),
  ];
}

/** Ответ владельца на карточку. */
function decision(raw: unknown): Decision {
  if (!raw) throw fail("Нет решения");
  const d = raw as Record<string, unknown>;
  if (d.kind === "permission") return { kind: "permission", allow: d.allow === true, always: d.always === true, forRun: d.forRun === true };
  if (d.kind === "ask") return { kind: "ask", answers: Object.fromEntries(Object.entries(d.answers ?? {}).map(([k, v]) => [str(k, 500), str(v, 2000)])) };
  // Утверждённый план в режим плана не возвращается
  if (d.kind === "plan") return { kind: "plan", approve: d.approve === true, mode: isMode(d.mode) && d.mode !== "plan" ? d.mode : undefined, feedback: str(d.feedback, 4000) || undefined };
  throw fail("Неизвестное решение");
}
