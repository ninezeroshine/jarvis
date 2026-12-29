// Список движков исполнителя. Новый движок — файл или папка здесь с реализацией контракта Engine (types.ts)
// и строка в этом списке. Порядок ничего не значит: движки равны, голое имя модели — Claude Code по id (BARE_ENGINE
// в types.ts). Control, Run, настройки и панель строятся по списку и по тому, что движок сам о себе сообщает.
import { antigravity } from "./antigravity/index.ts";
import { claude, type ClaudeDeps } from "./claude.ts";
import { codex } from "./codex/index.ts";
import type { Tier } from "./tiers.ts";
import type { Engine } from "./types.ts";

/**
 * claude — подмена Agent SDK в проверках. tiers — назначение уровней, которое владелец выбрал в настройках
 * (Settings.engineTiers), по id движка. У каждого движка выключатель в настройках панели (Settings.engines): нет
 * записи — решает Engine.defaultOn (Claude Code включён, остальные выключены); выключенного для ядра нет.
 * geminiModels — файл, где список моделей Gemini переживает перезапуск ядра; нет — список только в памяти.
 */
export function engineList(d: { claude?: ClaudeDeps; minEffort?: (id: string) => string | undefined; tiers?: (id: string) => Partial<Record<Tier, string | null>> | undefined; geminiModels?: string } = {}): Engine[] {
  return [claude(d.claude), antigravity({ modelsFile: d.geminiModels }), codex({ tiers: () => d.tiers?.("codex"), minEffort: () => d.minEffort?.("codex") })];
}
