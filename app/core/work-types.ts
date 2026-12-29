export type WorkState = "unchecked" | "failed" | "waiting" | "verified" | "manual" | "stale";
export const labels: Record<WorkState, string> = {
  unchecked: "Нужна проверка", failed: "Нужна доработка", waiting: "Ожидает результата",
  verified: "Проверено", manual: "Принято владельцем", stale: "Нужна повторная проверка",
};
export interface Evidence {
  tool: string;
  command: string;
  ok: boolean;
  version: number;
  at: number;
  revision: string;
}
export interface WorkResult {
  id: string;
  version: number;
  at: number;
  state: WorkState;
  reason: string;
  evidence: Evidence[];
  revision: string;
  accepted?: number;
  /** Последняя перекрёстная проверка именно этого результата. */
  reviewId?: string;
}

export interface Tokens {
  input: number;
  cached: number | null;
  output: number;
  reasoning: number | null;
}
export interface WorkStats {
  tokens: Tokens | null;
  turns: number;
  steps: number;
  retries: number;
  interventions: number;
  activeMs: number;
  waitMs: number;
  subagentSteps: number;
  repeats: number;
  repeatHint?: { step?: string };
  incomplete: boolean;
  runs: number;
}

export const deliveryLabels = { pending: "В очереди", sending: "Передаётся", accepted: "Доставлен", reviewed: "Разобран", uncertain: "Приём не подтверждён", interrupted: "Разбор прерван", confirmed: "Приём проверен вручную" } as const;
