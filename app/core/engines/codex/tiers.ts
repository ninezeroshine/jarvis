// Реестр уровней моделей ChatGPT у Codex. Уровень держится за семью — слово в имени модели («gpt-6.2-sol» — семья
// «sol»): новая версия семьи подхватывается сама, самая свежая версия ведёт уровень. Назначение по умолчанию —
// решение владельца 12.12 (план «Jarvis на трёх подписках», раздел 5): старшая — Astra, рабочая — Sol, лёгкая — Luna,
// Terra без уровня. Владелец меняет его в карточке ChatGPT в настройках (Settings.engineTiers); здесь — только умолчание.
//
// Сверено с каталогом model/list codex-cli 0.177.3 на тарифе Plus (12.12), по описаниям каталога: gpt-6.3-astra —
// «most capable» (старшая), gpt-6.2-sol — «go-to model for coding and everyday work» (рабочая), gpt-6-luna — «fast and
// affordable, easier tasks» (лёгкая), gpt-6.1-terra — зрение и управление компьютером (без уровня). Все четыре видимые;
// прежние версии семей помечены «Previous generation» или «Legacy» и уступают свежей версии сами (versionOf).
import { TIERS, type Tier } from "../tiers.ts";

export const CODEX_TIERS: Record<Tier, string | null> = { top: "astra", mid: "sol", low: "luna" };

/** Семьи, которые знает реестр: на выбор в настройках, пока программа не отдала каталог. */
export const CODEX_FAMILIES = ["astra", "sol", "luna", "terra"];

/** Семья модели: последнее слово имени без цифр версии («gpt-6.2-sol» → «sol», «GPT-6.2 Sol» → «sol»). null — слова нет. */
export function familyOf(model: string): string | null {
  const words = model.toLowerCase().split(/[\s_-]+/).filter((w) => w && !/^\d/.test(w) && w !== "gpt");
  return words.at(-1) ?? null;
}

/** Версия модели для выбора свежей: первое число в имени («gpt-6.2-sol» → 6.2); нет числа — 0. */
export function versionOf(model: string): number {
  return Number(/(\d+(?:\.\d+)?)/.exec(model)?.[1] ?? 0);
}

/**
 * Во сколько раз быстрее быстрый ход тратит лимит плана: программа говорит только «increased usage», числа — со страницы
 * цен Codex (26.12). Модели, которой на странице не было, ставки нет: владелец увидит «быстро тратит лимит».
 */
export function fastRate(model: string): string | undefined {
  return model === "gpt-6.3-astra" ? "лимит уходит вдвое быстрее" : undefined;
}

/** Назначение уровней: умолчание реестра, поверх — выбор владельца (null — у уровня модели нет). */
export function tierPlan(owner: Partial<Record<Tier, string | null>> | undefined): Record<Tier, string | null> {
  return { ...CODEX_TIERS, ...(owner ?? {}) };
}

/** Уровень семьи по назначению; одна семья на двух уровнях — берётся верхний. null — семья без уровня. */
export function tierOfFamily(plan: Record<Tier, string | null>, family: string | null): Tier | null {
  return family ? (TIERS.find((t) => plan[t] === family) ?? null) : null;
}
