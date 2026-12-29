// Пункты меню режимов модели без React и DOM. Что режим даёт, сколько стоит и где его
// не включить, решило ядро (ModeView в списке моделей) — здесь только порядок, группы и слова пункта.
import { EFFORTS, withFloor } from "../../../core/effort.ts";
import { RUN_SWITCHES, deeperLevel, levelModes, levelTitle, saysUltracode } from "../../../core/engines/modes.ts";
import { modeView, modeWhy, type ModePlace, type ModeView } from "../../../core/mode-rights.ts";
import type { ModelOption } from "./types.ts";

export interface ModeItem {
  value: string;
  label: string;
  hint: string;
  /** Цена, когда она не обычная: видна до клика. */
  badge?: string;
  /** Почему пункт сейчас не включить. */
  off?: string;
  group?: string;
  /** Включён отдельно от выбранного уровня. */
  on?: boolean;
}

/** Режимы модели. Ядро до этой сборки присылает только имена уровней; модели нет в списке — пять обычных, годность проверит ядро. */
const modesOf = (m: ModelOption | undefined): readonly ModeView[] => m?.modes ?? levelModes(m?.efforts ?? EFFORTS).map(modeView);
export const longLevel = (model: ModelOption | undefined, effort: string) =>
  !!model?.modes?.some(m => m.long && m.id === effort);

const whyNot = (m: ModeView, place: ModePlace | null) => (place ? m.why[place] : modeWhy(m, null)) ?? undefined;

const item = (m: ModeView, place: ModePlace | null): ModeItem => {
  const off = whyNot(m, place);
  return { value: m.id, label: m.title, hint: m.hint, ...(m.price ? { badge: m.price } : {}), ...(off ? { off } : {}) };
};

/** Старый выбор ниже минимума показываем на фактическом уровне, «Авто» остаётся отдельным пунктом. */
export const displayedLevel = (model: ModelOption | undefined, current: string) =>
  current ? withFloor(current, model?.minEffort, model?.efforts ?? EFFORTS) ?? "" : "";

export function levelItems(model: ModelOption | undefined, place: ModePlace | null, current = ""): ModeItem[] {
  const levels = modesOf(model).filter((m) => m.group === "level").map((m) => item(m, place));
  if (!current || levels.some((l) => l.value === current)) return levels;
  return [...levels, { value: current, label: levelTitle(current), hint: "выбран раньше", off: "у этой модели такого уровня нет" }];
}

/** Годен ли уровень модели в этом месте. */
export const levelFits = (model: ModelOption | undefined, place: ModePlace | null, id: string) => levelItems(model, place).some((l) => l.value === id && !l.off);

/** «Подумать глубже» на ближайшее сообщение: на какой уровень пойдёт ход или почему сейчас нельзя. */
export type DeepPick = { level: string } | { why: string };

/** now — уровень, на котором разговор идёт сейчас; null — ещё не назван. null в ответе — ядро об этом пункте не знает. */
export function deepPick(model: ModelOption | undefined, place: ModePlace, now: string | null, inTurn: boolean): DeepPick | null {
  const deep = modesOf(model).find((m) => m.id === "deep");
  if (!deep) return null;
  const why = whyNot(deep, place) ?? (inTurn ? "ход уже идёт, уровень ставится до его начала" : undefined);
  const level = displayedLevel(model, now ?? "") || model?.minEffort || null;
  return why ? { why } : deeperLevel(levelItems(model, place).filter((l) => !l.off).map((l) => l.value), level);
}

/** «Быстро» на один ход: цена и почему сейчас нельзя. null — у модели этой скорости нет. */
export function fastPick(model: ModelOption | undefined, place: ModePlace, inTurn: boolean): { price?: string; off?: string } | null {
  const fast = modesOf(model).find((m) => m.group === "speed" && m.id === "fast");
  if (!fast) return null;
  const off = whyNot(fast, place) ?? (inTurn ? "ход уже идёт, скорость ставится до его начала" : undefined);
  return { ...(fast.price ? { price: fast.price } : {}), ...(off ? { off } : {}) };
}

/** Режимы на один ход у того места, откуда уйдёт сообщение: поле ввода, окно запуска, карточка. Нет режима — нет и пункта. */
export interface TurnPick {
  deep?: { pick: DeepPick; on: boolean } | null;
  fast?: { on: boolean; price?: string; off?: string } | null;
}

/** Начало значения у всего, что не уровень: «+» — чтобы не совпало с именем уровня. */
export const SWITCH = "+";
export const DEEP = `${SWITCH}deep`;
export const FAST = `${SWITCH}fast`;
/** Группа режимов, которых здесь не включить: в меню она свёрнута. */
export const OFF_GROUP = "Пока недоступны";

/** Переключатель запуска для места: подпись, что даёт, цена и причина, если его здесь не включить. null — у модели его нет. */
export function switchItem(model: ModelOption | undefined, place: ModePlace | null, id: string): ModeItem | null {
  const m = modesOf(model).find((x) => x.group === "switch" && x.scope === "run" && x.id === id);
  return m ? item(m, place) : null;
}

/**
 * Пойдёт ли ход с Ultra Code из-за слова ultracode в тексте: тем же разбором, что у ядра (wordTurn в core/control.ts). on —
 * переключатели, которые у запуска уже включены: слово к ним ничего не добавляет.
 */
export function wordStarts(model: ModelOption | undefined, place: ModePlace, text: string, on: readonly string[] = []): boolean {
  const id = RUN_SWITCHES[0];
  if (on.includes(id) || !saysUltracode(text)) return false;
  const it = switchItem(model, place, id);
  return !!it && !it.off;
}

/** Что у запуска включено. Выключить можно и то, чего модель уже не умеет. */
export interface Switches {
  on: readonly string[];
  /** Чей запуск держит сейчас единственное место Workflow: видно до включения. */
  takenBy?: string;
}

/**
 * Меню режимов целиком: «по умолчанию» и уровни, под ними «На этот ход» и «На весь запуск», в конце — то, чего здесь не
 * включить, с причиной. applied — уровень, на котором живой запуск работает при «по умолчанию»: он встаёт в подпись первого
 * пункта («medium · по умолчанию»). turn — что можно поставить на ближайший ход; углубить в окне запуска и в карточке нечего.
 * run — где переключатели запуска меняют из меню; в окне запуска и в карточке у них своё поле, и в меню доступные не повторяются.
 */
export function modeItems(model: ModelOption | undefined, place: ModePlace, current = "", applied?: string, turn?: TurnPick | null, run?: Switches | null): ModeItem[] {
  const first: ModeItem = {
    value: "",
    label: model?.minEffort ? `${levelTitle(model.minEffort)} · по умолчанию` : applied && !current ? `${levelTitle(applied)} · по умолчанию` : "по умолчанию",
    hint: model?.minEffort ? "наименьший уровень из настроек подписки" : `уровень выберет ${model?.group ?? "сама программа"}: по своим настройкам или по модели`,
  };
  const levels = [first, ...levelItems(model, place, current)];
  // Выбранный раньше уровень, которого у модели нет, остаётся среди уровней: его надо видеть, чтобы сменить
  const here = levels.filter((l) => !l.off || l.value === current);
  const extras = modesOf(model).filter((m) => m.group !== "level");
  const deep = extras.find((m) => m.id === "deep");
  const speeds = extras.filter((m) => m.group === "speed");
  // Отмеченная скорость остаётся на виду, даже если здесь её уже не включить: иначе метку не снять
  const quick = turn?.fast && speeds.find((m) => m.id === "fast" && (turn.fast!.on || !whyNot(m, place)));
  const next: ModeItem[] = [];
  if (deep && turn?.deep) {
    const { pick, on } = turn.deep;
    next.push({ value: DEEP, label: deep.title, on, ..."why" in pick ? { hint: deep.hint, off: pick.why } : { hint: `ближайший ход пойдёт на уровне ${levelTitle(pick.level)}, следующий — как прежде` } });
  }
  if (quick) {
    const { on, off } = turn!.fast!;
    next.push({ ...item(quick, place), value: FAST, on, off });
  }
  const lasting = extras.filter((m) => m.group === "switch" && m.scope === "run");
  const isOn = (id: string) => !!run?.on.includes(id);
  const whole = run ? lasting.filter((m) => isOn(m.id) || !whyNot(m, place)) : [];
  const off = [
    ...levels.filter((l) => !here.includes(l)),
    ...lasting.filter((m) => !isOn(m.id) && whyNot(m, place)).map((m) => ({ ...item(m, place), value: SWITCH + m.id })),
    ...speeds.filter((m) => m !== quick).map((m) => ({ ...item(m, place), value: SWITCH + m.id, off: whyNot(m, place) ?? "выбирается у поля сообщения" })),
    ...extras.filter((m) => m !== deep && !speeds.includes(m) && !lasting.includes(m)).map((m) => ({ ...item(m, place), value: SWITCH + m.id, off: whyNot(m, place) ?? "ещё не подключено" })),
  ];
  if (!next.length && !whole.length && !off.length) return here;
  return [
    ...here.map((l) => ({ ...l, group: "Мышление" })),
    ...next.map((i) => ({ ...i, group: "На этот ход" })),
    ...whole.map((m) => ({
      ...item(m, place), off: undefined, value: SWITCH + m.id, group: "На весь запуск", on: isOn(m.id),
      ...(run?.takenBy ? { hint: `${m.hint}. Сейчас место занято: ${run.takenBy}` } : {}),
    })),
    ...off.map((i) => ({ ...i, group: OFF_GROUP })),
  ];
}

/** Пять обычных уровней кнопками, остальное — меню рядом. */
export function quickLevels(items: readonly ModeItem[]): { quick: ModeItem[]; rest: ModeItem[] } {
  const ordinary = (i: ModeItem) => !i.off && (!i.value || (EFFORTS as readonly string[]).includes(i.value));
  return { quick: items.filter(ordinary), rest: items.filter((i) => !ordinary(i)) };
}

/** Есть режим, который здесь не включить, а в новой сессии можно: меню предлагает её открыть. */
export const needsSession = (model: ModelOption | undefined, place: ModePlace) => modesOf(model).some((m) => m.why[place] && !m.why.manual);
