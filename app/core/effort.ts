// Уровень мышления — слово программы. Какие уровни есть у модели, говорит её программа; что уровень даёт — словарь
// engines/modes.ts, кому можно — mode-rights.ts; годность уровня модели и месту сверяет каталог (effortProblem в models.ts).

/** Уровни, которые может назвать агент (dispatch_worker, propose_session, self_config), и запасной список, пока программа молчит. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = string;

export const ordinaryEffort = (v: unknown): v is typeof EFFORTS[number] =>
  typeof v === "string" && (EFFORTS as readonly string[]).includes(v);

/** Уровни упорядочены здесь, порядок каталога программы произвольный. Платные и неизвестные
 * уровни не выбираем автоматически и не меняем правила их явного допуска. */
export function withFloor(value: string | null, floor: string | undefined, levels: readonly string[]): string | null {
  if (!ordinaryEffort(floor)) return value;
  const order = ["none", "minimal", ...EFFORTS];
  if (value && !order.includes(value)) return value;
  const have = order.filter(id => levels.includes(id));
  const min = have.find(id => order.indexOf(id) >= order.indexOf(floor)) ?? have.at(-1);
  if (!min) return null;
  return value && have.includes(value) && order.indexOf(value) >= order.indexOf(min) ? value : min;
}

/** Похоже на имя уровня: новое слово программы проходит, мусор и служебное «default» — нет. */
export function validEffort(v: unknown): v is Effort {
  return typeof v === "string" && v !== "default" && /^[a-z][a-z0-9_-]{0,19}$/.test(v);
}

/** Уровень из файла: имя уровня или пустая строка — «авто». */
export const cleanEffort = (v: unknown): Effort | "" => (validEffort(v) ? v : "");
