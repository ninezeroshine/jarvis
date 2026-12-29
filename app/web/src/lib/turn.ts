// Режимы на одно сообщение: «Подумать глубже» и «Быстро». Пункт меню ставит метку над полем, ближайшая отправка уносит
// уровень и скорость с собой и снимает метки. Ядро отказало — сообщение не ушло, метки остаются; отказала программа уже
// после отправки — возвращаются вместе с текстом (restore). Слово ultracode в тексте включает Ultra Code на этот ход: метка
// говорит об этом до отправки, plain — владелец её снял. Что и где можно включить — lib/modes.ts.
import { useState } from "react";
import type { ModePlace } from "../../../core/mode-rights.ts";
import type { TurnSettings } from "../../../core/engines/modes.ts";
import { setUi, uiState, useModels, useUi } from "./control.ts";
import { SENIOR, useLeadRun } from "./leads.ts";
import { deepPick, fastPick, wordStarts, type TurnPick } from "./modes.ts";
import { announce, useStore } from "./store.ts";
import type { RunView, TurnPicked } from "./types.ts";

export type TurnMark = keyof TurnPicked;
/** Что отмечено у поля; sending — сообщение ушло с этим, ядро ещё не ответило. */
export type TurnMarks = Partial<Record<TurnMark | "sending", true>>;

export interface Turn extends TurnPick {
  /** Программа включает отмеченное: метку сейчас не снять. */
  sending: boolean;
  /** Слово режима в набранном тексте; off — владелец снял его с этого хода. null — ход пойдёт как обычно. */
  word: { off: boolean } | null;
  toggle: (id: TurnMark) => void;
  /** Сообщение вернулось после отправки: выбор на ход — вместе с ним. */
  restore: (pick: TurnPicked) => void;
}

/** key — чьё это поле: id ведущего или запуска. Метки живут до отправки, поэтому смена страницы их не теряет. */
const mark = (key: string, v: TurnMarks) => {
  const { [key]: _, ...rest } = uiState().turn;
  setUi({ turn: Object.keys(v).length ? { ...rest, [key]: v } : rest });
};

const NONE: TurnMarks = {};

/** focus — вернуть курсор в поле: после выбора в меню остаётся только писать. text — что сейчас набрано. */
export function useTurn(key: string, model: string, place: ModePlace, effort: string, run: RunView | null | undefined, focus: () => void, text = ""): Turn {
  const m = useModels().find((x) => x.value === model);
  const marks = useUi((s) => s.turn[key]) ?? NONE;
  const inTurn = run?.status === "working" || run?.status === "waiting";
  const deep = deepPick(m, place, effort || run?.appliedEffort || null, inTurn);
  const fast = fastPick(m, place, inTurn);
  return {
    deep: deep && { pick: deep, on: !!marks.deep },
    fast: fast && { ...fast, on: !!marks.fast },
    sending: !!marks.sending,
    word: wordStarts(m, place, text, run?.on) ? { off: !!marks.plain } : null,
    restore: (pick) => mark(key, { ...uiState().turn[key], ...pick }),
    toggle: (id) => {
      const { [id]: was, ...rest } = uiState().turn[key] ?? NONE;
      if (rest.sending) return;
      mark(key, was ? rest : { ...rest, [id]: true });
      requestAnimationFrame(focus);
    },
  };
}

/** «Быстро» на первый ход запуска — в окне новой сессии и на карточке. Модель его не умеет — запуск пойдёт обычной скоростью. */
export function useFastStart(model: string, place: ModePlace, initial = false) {
  const [picked, setPicked] = useState(initial);
  const fast = fastPick(useModels().find((x) => x.value === model), place, false);
  const on = picked && !!fast && !fast.off;
  return { fast: { fast: fast && { ...fast, on }, toggle: () => setPicked(!on) }, on, reset: () => setPicked(false) };
}

/** Модель ведущего для меню режимов: «Авто» — пустая строка, уровни берутся у той, на которой роль работает сейчас. */
export function useLeadModel(id: string, model: string): string {
  const now = useStore((s) => s.snap?.roles?.find((r) => r.id === "lead")?.now?.model);
  return model || (id === SENIOR && now) || "default";
}

/** Уровень разговора: после отказа программы он уже вернулся к прежнему, а в настройке роли остался выбранный. */
export const leadLevel = (effort: string, run: RunView | null | undefined) =>
  effort && run?.appliedEffort && run.effort !== undefined && run.appliedEffort !== effort ? (run.effort ?? "") : effort;

export function useLeadTurn(id: string, model: string, effort: string, focus: () => void): Turn {
  const run = useLeadRun(id);
  return useTurn(id, useLeadModel(id, model), "lead", leadLevel(effort, run), run, focus);
}

/** Отправка с метками или без. null — сообщение не ушло: текст вернёт поле, метки на месте. */
export async function sendTurn<T>(key: string, { deep, fast, word }: Pick<Turn, "deep" | "fast" | "word">, send: (turn?: TurnSettings) => Promise<T | null>): Promise<T | null> {
  const level = deep?.on ? deep.pick : null;
  if (!level && !fast?.on && !word?.off) {
    const r = await send();
    // Слово стёрли раньше отправки: снятие относилось к этому сообщению, следующего оно не касается
    const { plain, ...rest } = uiState().turn[key] ?? NONE;
    if (r !== null && plain) mark(key, rest);
    return r;
  }
  const no = level && "why" in level ? ["Подумать глубже", level.why] : fast?.on && fast.off ? ["Быстро", fast.off] : null;
  if (no) {
    announce({ tone: "coral", title: "Сообщение не отправлено", detail: `«${no[0]}» сейчас не включить: ${no[1]}. Сними метку над полем — уйдёт как обычно.` });
    return null;
  }
  const marks: TurnMarks = { ...(level ? { deep: true } : {}), ...(fast?.on ? { fast: true } : {}), ...(word?.off ? { plain: true } : {}) };
  mark(key, { ...marks, sending: true });
  const r = await send({ ...(level && "level" in level ? { effort: level.level } : {}), ...(fast?.on ? { speed: "fast" } : {}), ...(word?.off ? { word: false } : {}) }).catch(() => null);
  mark(key, r === null ? marks : {});
  return r;
}
