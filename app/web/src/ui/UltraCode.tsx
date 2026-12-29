// Ultra Code на экране: переключатель в окне запуска, карточке и настройке роли (UltraSwitch) и метка на странице запуска
// (UltraChip). Цена и «место занято» видны до включения. Где режим положен, решает ядро; слова пункта — lib/modes.ts.
import { Loader2, Network, X } from "lucide-react";
import { useState } from "react";
import { RUN_SWITCHES } from "../../../core/engines/modes.ts";
import type { ModePlace } from "../../../core/mode-rights.ts";
import { setRunSwitch, useModels } from "../lib/control.ts";
import { switchItem } from "../lib/modes.ts";
import { href } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import type { RunView } from "../lib/types.ts";

export const ULTRA = RUN_SWITCHES[0];

/** Место Workflow одно на весь Jarvis: чей запуск держит его сейчас. self — этот запуск не в счёт. */
const useFlowTaken = (self?: string) => useStore((s) => s.snap?.runs.find((r) => r.flow && r.id !== self));

function FlowBusy({ self }: { self?: string }) {
  const run = useFlowTaken(self);
  if (!run) return null;
  return (
    <>
      {" "}
      Сейчас место занято: <a href={href.run(run.id)}>{run.title}</a>.
    </>
  );
}

/** Переключатель с ценой под ним. Модели он не положен — причина вместо цены, а включённый раньше можно снять. */
export function UltraSwitch({ model, place, on, onChange, aria }: { model: string; place: ModePlace; on: boolean; onChange: (on: boolean) => void; aria?: string }) {
  const m = useModels().find((x) => x.value === model);
  const it = switchItem(m, place, ULTRA);
  const off = it ? it.off : "у этой модели его нет";
  return (
    <>
      <button type="button" className={`switch-btn ${on ? "is-on" : ""}`} onClick={() => onChange(!on)} disabled={!!off && !on} aria-pressed={on} aria-label={aria}>
        <span className="switch-track"><i /></span>
        <span>Ultra Code</span>
      </button>
      <p className={`field-hint ${off && on ? "amber" : "faint"}`}>
        {off ? (
          on ? `На этой модели не включится: ${off}.` : `Сейчас не включить: ${off}.`
        ) : (
          <>
            {it!.hint.charAt(0).toUpperCase() + it!.hint.slice(1)}. {it!.badge && `${it!.badge.charAt(0).toUpperCase() + it!.badge.slice(1)}.`}
            <FlowBusy />
          </>
        )}
      </p>
    </>
  );
}

/**
 * Метка у поля ввода, пока в тексте стоит слово ultracode: ход, который он начнёт, пойдёт с Ultra Code. Крестик снимает режим
 * с этого хода, текст остаётся как набран; передумать можно здесь же. self — запуск, которому пишут.
 */
export function WordChip({ word, onToggle, self }: { word: { off: boolean } | null; onToggle: () => void; self?: string }) {
  if (!word) return null;
  return (
    <div className="attached-row">
      <span className={`chip ${word.off ? "" : "chip-lime"}`}>
        <Network size={11} />
        {word.off ? "Без Ultra Code" : "Ultra Code · этот ход"}
        {!word.off && (
          <button type="button" className="chip-x" onClick={onToggle} aria-label="Не включать Ultra Code на этот ход">
            <X size={11} />
          </button>
        )}
      </span>
      <span className="faint" style={{ fontSize: "var(--t-12)" }} role="status">
        {word.off ? (
          <>
            слово ultracode останется просто словом.{" "}
            <button type="button" className="link" onClick={onToggle}>
              Вернуть
            </button>
          </>
        ) : (
          <>
            из-за слова ultracode: крупную работу раздаст агентам, быстро тратит лимит.
            <FlowBusy self={self} />
          </>
        )}
      </span>
    </div>
  );
}

/** Метка на карточке запуска в разговоре ведущего: видна всё время, пока режим у запуска включён, и после хода тоже. */
export const UltraTag = () => (
  <span className="chip chip-amber">
    <Network size={11} /> Ultra Code · быстро тратит лимит
  </span>
);

/** Годен ли Ultra Code модели в этом месте. */
export function useUltraFits(model: string, place: ModePlace): boolean {
  const it = switchItem(useModels().find((x) => x.value === model), place, ULTRA);
  return !!it && !it.off;
}

/** Переключатели живого запуска для меню и метки. busy — ядро спрашивает программу. */
export function useRunSwitches(run: RunView | null) {
  const [busy, setBusy] = useState(false);
  const takenBy = useFlowTaken(run?.id)?.title;
  const on = run?.on ?? [];
  const toggle = (id: string) => {
    if (!run || busy) return;
    setBusy(true);
    void setRunSwitch(run.id, id, !on.includes(id)).finally(() => setBusy(false));
  };
  return { on, takenBy, busy, toggle };
}

/** Метка над полем ввода: режим включён, крестик выключает. can — владелец может менять этот запуск. */
export function UltraChip({ run, switches, can }: { run: RunView; switches: ReturnType<typeof useRunSwitches>; can: boolean }) {
  const { on, busy, toggle } = switches;
  const lit = on.includes(ULTRA);
  if (!lit && !busy) return null;
  return (
    <div className="attached-row">
      <span className="chip chip-lime">
        {busy ? <Loader2 size={11} className="spin" /> : <Network size={11} />}
        Ultra Code
        {can && lit && !busy && (
          <button type="button" className="chip-x" onClick={() => toggle(ULTRA)} aria-label="Выключить Ultra Code">
            <X size={11} />
          </button>
        )}
      </span>
      <span className="faint" style={{ fontSize: "var(--t-12)" }} role="status">
        {busy ? (
          "программа меняет режим…"
        ) : run.flow ? (
          "агенты работают; быстро тратит лимит"
        ) : (
          <>
            крупную работу раздаст агентам; быстро тратит лимит.
            <FlowBusy self={run.id} />
          </>
        )}
      </span>
    </div>
  );
}
