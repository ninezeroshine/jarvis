// Модели программы Antigravity CLI. Список моделей и уровней мышления говорит сама программа (`agy models`).
// Чего она не говорит — какие модели предлагать исполнителям, какая из них по умолчанию, как из семьи и уровня
// собирается id модели, подсказка для панели, — записано здесь, в CATALOG, и больше нигде: новая модель Google
// появляется сама, а поправить подпись или выбор по умолчанию — правка этого описания, общая часть ядра не трогается.
//
// Сверено 2026-11-28 на agy 1.5.18: `agy models` печатает строку «Fetching available models...» и по строке
// «<id модели>\t<название>» на модель. Уровень мышления — суффикс id и скобка в названии: «gemini-4-neon-high» —
// «Gemini 4 Neon (High)». Модель без уровня (Orchestrator) идёт без суффикса и скобки. Флага вывода в JSON у команды нет.
import { validEffort } from "../effort.ts";
import { TIERS, type Tier } from "../engines/tiers.ts";
import { PROGRAM, service, type ProgramDeps } from "./program.ts";

export const CATALOG = {
  /** Уровни мышления от лёгкого к глубокому: по ним узнаются суффикс id и скобка в названии. */
  levels: ["low", "medium", "high", "xhigh", "max"],
  /** Как из семьи и уровня собирается id модели программы. */
  modelId: (family: string, level: string) => `${family}-${level}`,
  /**
   * Какие семьи предлагаются исполнителям. Группа «Claude and GPT models» той же программы не предлагается: те же
   * модели Claude идут через Claude Code на своей подписке. Orchestrator ведёт работу субагентами программы,
   * а они в первой версии движка закрыты.
   */
  offered: (family: string) => /^gemini-/.test(family) && !/orchestrator/.test(family),
  /**
   * Семья и уровень, с которыми идёт работа, пока не выбраны другие (defaultFamily: семьи может не быть на плане).
   * Уровня нет у семьи — берётся средний из её уровней.
   */
  default: { family: "gemini-4-neon", level: "high" },
  /**
   * Уровень линейки (core/engines/tiers.ts): старшая, рабочая, лёгкая. Ключ — имя линейки, последнее слово id семьи
   * («gemini-4-neon» → «neon»), а не версия: «gemini-5-neon» получит тот же уровень без правки (приёмка 06.12). Модель
   * уровня — предложенная семья этой линейки с самой свежей версией. Линейка без строки идёт с уровнем «не объявлен».
   */
  tiers: {
    neon: "top",
    carbon: "mid",
    helium: "low",
    hydrogen: "low",
    argon: "low",
    flash: "low",
  } as Record<string, Tier>,
  /** Подсказка в списке моделей панели: семья → одна строка. Семья без подсказки показывается без неё. */
  hints: {
    "gemini-4-neon": "старшая модель Google; общий лимит группы Gemini",
    "gemini-4-carbon": "сильнее Neon в проектировании и поиске причин, но медленнее и тратит лимит группы быстрее",
    "gemini-helium": "лёгкая модель Google: повседневная работа, лимит группы тратит вдвое медленнее Neon",
    "gemini-4-hydrogen": "предшественник Helium",
    "gemini-4-argon": "лёгкая модель Google",
    "gemini-3.8-flash": "быстрая модель прошлого поколения",
  } as Record<string, string>,
} as const;

/** Уровень семьи по имени её линейки (CATALOG.tiers); линейка без строки — null. */
export function familyTier(family: string): Tier | null {
  return CATALOG.tiers[family.toLowerCase().split("-").at(-1) ?? ""] ?? null;
}

/**
 * Версия семьи для выбора самой свежей («gemini-3.8-flash» → 3.8). Без номера («gemini-helium») — новее любой с номером.
 * ponytail: две семьи без номера на одном уровне равны, берётся первая в списке программы; появятся — задать порядок в CATALOG.
 */
export function familyVersion(family: string): number {
  return Number(/-(\d+(?:\.\d+)?)-/.exec(family)?.[1] ?? Infinity);
}

/** Самая свежая семья уровня; null — в списке такого уровня нет. */
export function freshest(ids: readonly string[], tier: Tier): string | null {
  return ids.filter((f) => familyTier(f) === tier).reduce<string | null>((best, f) => (best && familyVersion(best) >= familyVersion(f) ? best : f), null);
}

/**
 * Семья, с которой идёт работа, пока не выбрана другая. Программа список дала, а умолчания описания в нём нет (план без
 * него) — самая сильная из предложенных; списка нет — умолчание.
 */
export function defaultFamily(list: readonly Family[]): string {
  const ids = list.map((f) => f.id).filter((id) => CATALOG.offered(id));
  if (!ids.length || ids.includes(CATALOG.default.family)) return CATALOG.default.family;
  return TIERS.map((t) => freshest(ids, t)).find((id) => id) ?? ids[0]!;
}

/** Строка списка программы. */
export interface ProgramModel {
  id: string;
  title: string;
}

/** Семья — модели, которые отличаются только уровнем мышления: «Gemini 4 Neon» с уровнями low…xhigh. */
export interface Family {
  id: string;
  title: string;
  /** Уровни, которые есть у семьи, от лёгкого к глубокому. Пусто — модель без уровней, её id равен id семьи. */
  levels: string[];
}

/** Вывод `agy models`: строки «id<TAB>название». Остальные строки (заголовок, сообщения программы) пропускаются. */
export function parseModels(stdout: string): ProgramModel[] {
  const out: ProgramModel[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^([a-z0-9][a-z0-9._-]{1,80})\t(.{1,120})$/i.exec(line.trim());
    if (m && !out.some((x) => x.id === m[1])) out.push({ id: m[1]!, title: m[2]!.trim() });
  }
  return out;
}

/** Слово в скобке названия, которым кончается и id: «Gemini 4 Neon (High)» и «gemini-4-neon-high» → «high». */
function suffixOf(m: ProgramModel): string | null {
  const word = /\(([\w-]+)\)\s*$/.exec(m.title)?.[1]?.toLowerCase();
  return word && m.id.endsWith(`-${word}`) ? word : null;
}

/**
 * Семьи по списку программы, в её порядке. Незнакомое слово — новый уровень, только когда у той же семьи есть и знакомый:
 * иначе уровнем стала бы любая пометка в скобках («Preview»).
 */
export function families(list: readonly ProgramModel[]): Family[] {
  const out: Family[] = [];
  const known = (l: string) => (CATALOG.levels as readonly string[]).includes(l);
  const base = (m: ProgramModel, l: string) => m.id.slice(0, -l.length - 1);
  const leveled = new Set(list.flatMap((m) => { const l = suffixOf(m); return l && known(l) ? [base(m, l)] : []; }));
  for (const m of list) {
    const word = suffixOf(m);
    const level = word && (known(word) || (validEffort(word) && leveled.has(base(m, word)))) ? word : null;
    const id = level ? m.id.slice(0, -level.length - 1) : m.id;
    const title = level ? m.title.replace(/\s*\([^()]*\)\s*$/, "") : m.title;
    const have = out.find((f) => f.id === id);
    if (!have) out.push({ id, title, levels: level ? [level] : [] });
    else if (level && !have.levels.includes(level)) have.levels.push(level);
  }
  // Новые уровни — после знакомых, в порядке программы
  const rank = (l: string) => (known(l) ? CATALOG.levels.indexOf(l as never) : CATALOG.levels.length);
  for (const f of out) f.levels.sort((a, b) => rank(a) - rank(b));
  return out;
}

/** Уровень, с которым семья работает, когда уровень не выбран; пусто — у семьи уровней нет. */
export function defaultLevel(f: Family): string {
  if (!f.levels.length) return "";
  return f.levels.includes(CATALOG.default.level) ? CATALOG.default.level : f.levels[Math.floor((f.levels.length - 1) / 2)]!;
}

/** Список моделей у самой программы. Модель не вызывается. Пусто — программа не ответила за срок (timeoutMs; не назван — обычный). */
export async function programModels(d: ProgramDeps, timeoutMs?: number): Promise<ProgramModel[]> {
  const raw = await service(d, `${PROGRAM} models`, timeoutMs);
  return raw.timedOut ? [] : parseModels(raw.out);
}
