// Быстрый выбор модели в окнах «Новая сессия» и «Новый помощник»: одна кнопка на уровень (рабочая, лёгкая, старшая) и,
// если уровни есть у нескольких программ, переключатель программы рядом. Уровни и программы — ссылки из списка ядра
// (/api/models): новая программа встаёт сюда сама, имён моделей здесь нет. Правила выбора — lib/tierpick.ts.
import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { ModelOption } from "../lib/types.ts";
import { refreshModels, shortModelLabel } from "../lib/control.ts";
import { pickProgram, pickTier, progOf, tierRefs, tierState } from "../lib/tierpick.ts";
import { LoadError, Segmented } from "./primitives.tsx";

/** Есть ли что показать кнопками уровней: ядро без уровней (старая сборка) — нет, окно покажет первые модели. */
export const hasTierRefs = (models: readonly ModelOption[]) => models.some((m) => m.ref && m.tier);

export function TierPick({ models, value, onChange }: { models: readonly ModelOption[]; value: string; onChange: (v: string) => void }) {
  const { refs, programs, tiers } = tierRefs(models);
  const on = tierState(models, value);
  const go = (v: string | null) => v && onChange(v);
  // Подпись уровня — его слово из списка ядра («Рабочая»): у всех программ оно одно, поэтому кнопка тоже одна
  const label = (t: string) => shortModelLabel(refs.find((m) => m.tier === t && (!on.program || progOf(m) === on.program)) ?? refs.find((m) => m.tier === t)!);
  return (
    <>
      <Segmented value={on.tier} onChange={(t) => go(pickTier(models, value, t))} items={tiers.map((t) => ({ value: t, label: label(t) }))} ariaLabel="Уровень модели" />
      {programs.length > 1 && <Segmented value={on.program} onChange={(p) => go(pickProgram(models, value, p))} items={programs.map((p) => ({ value: p, label: p || "без названия" }))} ariaLabel="Программа" />}
    </>
  );
}

/** Через сколько окно само переспрашивает список. Больше, чем ядро ждёт молчащую программу (modelsWaitMs): запросы не копятся. */
const MODELS_AGAIN_MS = 10e3;

/**
 * Вместо выбора модели, пока ядро не прислало список (listed в lib/tierpick.ts): выбирать не из чего, и запускать наугад
 * нельзя — голый уровень означал бы другую программу. Список пришёл — окно само снимает эту строку.
 */
export function ModelsWait() {
  const [failed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    const ask = async () => {
      if ((await refreshModels(false)) || !live) return;
      setFailed(true);
      timer = window.setTimeout(ask, MODELS_AGAIN_MS);
    };
    // Первый запрос уже ушёл от useModels; «Повторить» спрашивает сразу
    if (asked) void ask();
    else timer = window.setTimeout(ask, MODELS_AGAIN_MS);
    return () => ((live = false), window.clearTimeout(timer));
  }, [asked]);
  if (failed) return <LoadError title="Список моделей не пришёл" error="Подписки пока не отдали ни одной модели. Проверь в настройках, что нужная включена и вход в неё выполнен" onRetry={() => (setFailed(false), setAsked(asked + 1))} />;
  return (
    <p className="field-hint faint" role="status">
      <Loader2 size={12} className="spin" /> Загружаю список моделей…
    </p>
  );
}

/** Откуда взяты модель и мышление: из роли или выбраны в самом окне. Роль меняется вместе с режимом, поэтому строка объявляется. */
export function StartNote({ from, changed, onReset }: { from: string; changed: boolean; onReset: () => void }) {
  if (!from) return null;
  return (
    <div className="field-hint faint start-note" role="status">
      <span>{changed ? "Выбрано в этом окне: роль не меняется" : from}</span>
      {changed && (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onReset}>
          Вернуть как в роли
        </button>
      )}
    </div>
  );
}
