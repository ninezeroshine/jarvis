// Уровни моделей: старшая (top), рабочая (mid), лёгкая (low). Правила ядра ссылаются на уровень, а не на имя модели:
// какая модель стоит на уровне, объявляет реестр движка (core/engines/claude.ts, CATALOG в core/antigravity/models.ts,
// core/engines/codex/tiers.ts — у Codex владелец меняет назначение в настройках, Settings.engineTiers).
// Новая версия семьи подхватывается сама — уровень берётся по семье; новая семья — строка объявления в реестре.
// Модель, семью которой реестр не объявил, выбрать можно, а правила считают её выше рабочей и ниже старшей.

export const TIERS = ["top", "mid", "low"] as const;
export type Tier = (typeof TIERS)[number];

/** Уровни словами для владельца и Джарвиса. */
export const TIER_WORDS: Record<Tier, string> = { top: "старшая", mid: "рабочая", low: "лёгкая" };

/** Что каждый уровень делает в системе: подсказка в списке моделей и строка Джарвису. */
export const TIER_HINTS: Record<Tier, string> = {
  top: "консультант, план трудного и приёмка крупного; дорогой лимит",
  mid: "ведёт всю работу: Джарвис, помощники, исполнители",
  low: "разведка и служебные вызовы",
};

/** Ступень уровня для сравнения: лёгкая 1, рабочая 2, старшая 3. */
export function tierRank(t: Tier): number {
  return t === "top" ? 3 : t === "mid" ? 2 : 1;
}

/**
 * Смена модели роли — подъём (карточка владельца в self_config). Объявленные уровни сравниваются
 * по ступени. Модель без объявленного уровня (null: новая семья, «default» до списка программы) здесь строже, чем в
 * остальных правилах: переход на неё — подъём, если прежняя не старшая и не такая же необъявленная. Остальные правила
 * (счётчик, порог, обход) считают старшей только объявленный верхний уровень (Engines.isTop в core/engines/types.ts).
 */
export function tierRaise(from: Tier | null, to: Tier | null): boolean {
  if (to === null) return from !== null && from !== "top";
  if (from === null) return to === "top";
  return tierRank(to) > tierRank(from);
}

const REF = /^tier:(top|mid|low)$/i;

/** Ссылка на уровень вместо имени модели: «tier:mid». null — это не ссылка. */
export function parseTier(name: string): Tier | null {
  const m = REF.exec(name.trim());
  return m ? (m[1]!.toLowerCase() as Tier) : null;
}

export const tierRef = (t: Tier) => `tier:${t}`;

export function validTier(v: unknown): v is Tier {
  return typeof v === "string" && (TIERS as readonly string[]).includes(v);
}
