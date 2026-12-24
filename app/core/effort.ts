// Уровни мышления, которые ядро умеет назначать. Какие из них есть у конкретной модели, говорит её программа.

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export function validEffort(v: unknown): v is Effort {
  return typeof v === "string" && (EFFORTS as readonly string[]).includes(v);
}

/** Уровень из файла: известный или пустая строка — «авто». */
export const cleanEffort = (v: unknown): Effort | "" => (validEffort(v) ? v : "");
