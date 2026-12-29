// Права на режимы моделей: где режим можно включить и может ли назначить его ведущий. Программа об этом не знает, она
// только говорит, что режим есть (core/engines/modes.ts). Режима нет в таблице — он новый: владелец включает его сам,
// ведущий не может. Сервер и панель судят о режиме одной функцией modeWhy; панель получает готовый вид (modeView).
import { priceOf, type EngineMode } from "./engines/modes.ts";
import type { RoleId } from "./roles.ts";
import type { WorkerRole } from "./run-types.ts";

/** Где режим хотят включить: разговор ведущего, ручная сессия владельца или роль исполнителя. */
export type ModePlace = WorkerRole | "lead" | "manual";
export const PLACES: readonly ModePlace[] = ["lead", "manual", "work", "plan", "inspect", "review"];

interface Right {
  places: readonly ModePlace[];
  /** Ведущий: free — назначает сам, card — карточкой владельцу, never — не назначает. */
  agent: "free" | "card" | "never";
}

const ORDINARY: Right = { places: PLACES, agent: "free" };
/** Только там, где есть и правки, и свои помощники программы. */
const WORKING: Right = { places: ["manual", "work"], agent: "card" };
const OWNER: Right = { places: PLACES, agent: "never" };

const RIGHTS: Record<string, Right> = {
  low: ORDINARY, medium: ORDINARY, high: ORDINARY, xhigh: ORDINARY, max: ORDINARY,
  ultra: WORKING, persistent: WORKING, ultracode: WORKING,
  deep: OWNER, fast: { places: PLACES, agent: "card" },
};

/** Право на режим; незнакомый — только владельцу. */
export const modeRight = (id: string): Right => (Object.hasOwn(RIGHTS, id) ? RIGHTS[id]! : OWNER);

/** Место роли; null — роль работает без владельца (обход, сводки) или внутри чужого запуска (консультант). */
export function placeOf(role: RoleId): ModePlace | null {
  if (role === "helper") return "lead";
  return role === "consult" || role === "service" || role === "morning" ? null : role;
}

/** Место запуска: разговор ведущего, роль исполнителя или ручная сессия. */
export const placeOfRun = (run: { kind: "jarvis" | "worker"; role: WorkerRole | null }): ModePlace => (run.kind === "jarvis" ? "lead" : (run.role ?? "manual"));

/** Почему режим здесь не включить; null — можно. Без владельца (place null) идёт только то, что ведущий назначил бы сам. */
export function modeWhy(m: EngineMode, place: ModePlace | null): string | null {
  if (m.off) return m.off;
  const { places, agent } = modeRight(m.id);
  if (place === null) return agent === "free" ? null : "включается только там, где работу начинаешь ты";
  return places.includes(place) ? null : "работает у исполнителя с правками и в новой сессии";
}

/** Режим готовым для панели: цена строкой и причина для каждого места, где его не включить. */
export interface ModeView extends EngineMode {
  price: string | null;
  why: Partial<Record<ModePlace, string>>;
}

export const modeView = (m: EngineMode): ModeView => ({
  ...m,
  price: priceOf(m),
  why: Object.fromEntries(PLACES.flatMap((p) => { const no = modeWhy(m, p); return no ? [[p, no]] : []; })),
});
