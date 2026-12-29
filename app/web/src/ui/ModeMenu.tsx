// Режимы модели: меню для вкладки ведущего, исполнителя и карточки запуска (ModeMenu) и кнопки с меню рядом для окон
// запуска (LevelPick). Уровни строками, под ними «На этот ход» и «На весь запуск»; недоступное свёрнуто в конце, с причиной у каждого.
// Пункты и слова — lib/modes.ts.
import { Brain, ChevronDown, Play, Zap } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { ModePlace } from "../../../core/mode-rights.ts";
import { EFFORT_COST, openNewSession, useModels } from "../lib/control.ts";
import { DEEP, FAST, OFF_GROUP, SWITCH, displayedLevel, modeItems, needsSession, quickLevels, type Switches, type TurnPick } from "../lib/modes.ts";
import type { TurnMark } from "../lib/turn.ts";
import { Segmented, SelectMenu, type MenuOption } from "./primitives.tsx";

/** Режимы на ближайший ход и как их отметить. */
type TurnChoice = TurnPick & { toggle: (id: TurnMark) => void };

/** Пункт, который раскрывает недоступные режимы. */
const MORE = "+more";

function forLaunch(m: ReturnType<typeof useModels>[number] | undefined, long?: boolean) {
  if (!m || !long) return m;
  return { ...m, modes: m.modes?.map(x => x.long ? { ...x, off: undefined, why: {} } : x) };
}

export function ModeMenu({ long, model, place, value, applied, turn, switches, onChange, ariaLabel, label, icon = <Brain size={13} />, ...look }: {
  long?: boolean;
  model: string;
  place: ModePlace;
  /** Выбранный уровень; пустая строка — «по умолчанию». */
  value: string;
  /** Уровень, на котором запуск работает при «по умолчанию». */
  applied?: string;
  /** «Подумать глубже» и «Быстро» на ближайшее сообщение (lib/turn.ts); сообщать нечего — нет и пунктов. */
  turn?: TurnChoice;
  /** Переключатели живого запуска (ui/UltraCode.tsx). */
  switches?: Switches & { toggle: (id: string) => void };
  onChange: (level: string) => void;
  ariaLabel: string;
  /** Подпись кнопки; нет — «мышление: high». */
  label?: string;
  icon?: ReactNode;
  side?: "auto" | "up" | "down";
  align?: "left" | "right";
  className?: string;
  tip?: string;
}) {
  const m = useModels().find((x) => x.value === model);
  const [all, setAll] = useState(false);
  value = displayedLevel(m, value);
  const items: MenuOption[] = modeItems(forLaunch(m, long), place, value, applied, turn, switches);
  const off = items.filter((i) => i.group === OFF_GROUP);
  const more: MenuOption = { value: MORE, label: `${OFF_GROUP}: ${off.length}`, hint: all ? "Свернуть" : `${off.map((i) => i.label).join(", ")} — показать причины`, icon: <ChevronDown size={13} className={`smenu-chev ${all ? "is-open" : ""}`} />, stay: true };
  return (
    <SelectMenu
      {...look}
      value={value}
      onChange={(v) => (v === MORE ? setAll(!all) : v === DEEP ? turn?.toggle("deep") : v === FAST ? turn?.toggle("fast") : v.startsWith(SWITCH) ? switches?.toggle(v.slice(SWITCH.length)) : onChange(v))}
      onClose={() => setAll(false)}
      options={off.length ? [...items.filter((i) => i.group !== OFF_GROUP), more, ...(all ? off.map((i) => ({ ...i, group: undefined })) : [])] : items}
      icon={turn?.fast?.on ? <Zap size={13} /> : icon}
      label={label ?? `мышление: ${items.find((i) => i.value === value)?.label ?? value}`}
      ariaLabel={ariaLabel}
      width={320}
      brief
      footer={
        needsSession(m, place) ? (
          <button type="button" className="smenu-action" data-close onClick={() => openNewSession()}>
            <Play size={12} />
            <span>Открыть новую сессию</span>
          </button>
        ) : undefined
      }
    />
  );
}

/** Поле «Мышление» в окне запуска: обычные уровни кнопками, остальное — в меню рядом. error — отказ ядра вместо пояснения. */
export function LevelPick({ model, place, value, turn, onChange, ariaLabel, error, long }: { long?: boolean; model: string; place: ModePlace; value: string; turn?: TurnChoice; onChange: (level: string) => void; ariaLabel: string; error?: string | null }) {
  const m = useModels().find((x) => x.value === model);
  value = displayedLevel(m, value);
  const items = modeItems(forLaunch(m, long), place, value, undefined, turn);
  const { quick, rest } = quickLevels(items);
  const fast = turn?.fast;
  const cur = items.find((i) => i.value === value);
  const said = [cur?.hint, cur?.badge, cur?.off].filter(Boolean).join("; ");
  return (
    <>
      <div className="model-pick-row">
        {quick.length > 1 ? (
          <Segmented value={value} onChange={onChange} items={quick.map((l) => ({ value: l.value, label: l.label }))} ariaLabel={ariaLabel} />
        ) : (
          <p className="field-hint faint">Обычных уровней мышления у этой модели нет.</p>
        )}
        {rest.length > 0 && (
          <SelectMenu
            value={value}
            onChange={(v) => (v === FAST ? turn?.toggle("fast") : onChange(v))}
            options={rest}
            icon={fast?.on ? <Zap size={13} /> : <Brain size={13} />}
            label={[rest.find((i) => i.value === value)?.label, fast?.on && "Быстро"].filter(Boolean).join(" · ") || "ещё режимы"}
            ariaLabel="Другие режимы модели"
            align="right"
            width={320}
            brief
          />
        )}
      </div>
      {error ? (
        <p className="field-hint coral" role="alert">{error}</p>
      ) : (
        <p className="field-hint faint">
          {said.charAt(0).toUpperCase() + said.slice(1)}. {EFFORT_COST}
          {fast?.on && ` Первый ход — «Быстро»: ${fast.price ?? "расход выше обычного"}.`}
        </p>
      )}
    </>
  );
}
