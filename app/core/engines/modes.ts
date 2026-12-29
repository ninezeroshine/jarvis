// Описание режимов модели: уровни мышления, скорости и переключатели рядом с ними. Что режим есть, говорит программа
// (Engine.modes); что он даёт и сколько стоит — словарь ниже. Слова в словаре нет — режим виден под своим именем, цена
// неизвестна. Кому режим можно, здесь не сказано: это право, его таблица — core/mode-rights.ts. Как включить — дело
// сессии движка (EngineSession.setModes, настройки хода — TurnSettings).
//
// Модуль чистый: его читает и панель. Моделей и программ здесь нет — то, что зависит от модели, даёт движок.

/** Счётчик запуска, включая кэш во входе. Пропуски и неполные измерения не считаются нулями. */
export function typicalTokens(runs: readonly {
  kind: string; role: string | null; model: string; modelVersion?: string; mode: string; status: string; effort?: string | null; on?: string[];
  workStats?: { incomplete: boolean; tokens: { input: number; output: number } | null };
}[], model: string, mode: string, effort: string, on: string[], version?: string) {
  const key = (v: string[] = []) => [...v].sort().join(",");
  const values = runs.flatMap(r => {
    const t = r.workStats?.tokens;
    if (!version || r.modelVersion !== version || r.kind !== "worker" || (r.role && r.role !== "work") || r.status !== "idle" || r.model !== model ||
        r.mode !== mode || (r.effort ?? "") !== effort || key(r.on) !== key(on) || r.workStats?.incomplete || !t) return [];
    const total = t.input + t.output;
    return Number.isSafeInteger(total) && total > 0 ? [total] : [];
  }).sort((a, b) => a - b);
  const n = values.length;
  return n < 5 ? null : { count: n, tokens: (values[Math.floor((n - 1) / 2)]! + values[Math.floor(n / 2)]!) / 2 };
}

export interface EngineMode {
  /** Уровень доступен только с отдельным бюджетом при запуске. */
  long?: boolean;
  /** Имя режима. У уровня мышления — слово программы: его она и получит. */
  id: string;
  /**
   * level — уровень мышления, выбран всегда один; speed — скорость ответа, тоже одна, не выбрана — обычная;
   * switch — переключатель, ни от уровня, ни от скорости не зависит.
   */
  group: "level" | "speed" | "switch";
  title: string;
  /** Что даёт — словами для владельца. */
  hint: string;
  /** turn — на один ход; session — пока не сменят; run — свойство всего запуска. */
  scope: "turn" | "session" | "run";
  /** Расход лимита подписки: обычный, заметно быстрее обычного, неизвестен. */
  usage: "plan" | "heavy" | "unknown";
  /** Расход точнее, когда программа или тариф его назвали: «2× лимита». */
  rate?: string;
  /** Доплата сверх подписки: нет; возможна (кончится лимит — пойдут кредиты аккаунта); всегда; неизвестно. */
  money: "none" | "possible" | "yes" | "unknown";
  /** Почему сейчас нельзя: модель, аккаунт, версия. Нет поля — можно. */
  off?: string;
  /** false — программа назвала режим, смысла которого ядро не знает. */
  known: boolean;
}

/**
 * Настройки одного хода: действуют на ход, который начнёт это сообщение, следующий идёт как прежде. Программа берёт их до
 * сообщения (RunDial.raise в core/run-dial.ts). Поля независимы; нет поля — как у запуска.
 */
export interface TurnSettings {
  effort?: string;
  speed?: string;
  /** Владелец сам написал в реплике слово ultracode (saysUltracode): true ставит ядро. false шлёт панель — он снял режим с этого хода. */
  word?: boolean;
}

/** Настройки, которые программа берёт до сообщения: уровень и скорость. Нет ни того ни другого — ход обычный. */
export const dialOf = (t: TurnSettings | undefined): TurnSettings | undefined =>
  t?.effort || t?.speed ? { ...(t.effort ? { effort: t.effort } : {}), ...(t.speed ? { speed: t.speed } : {}) } : undefined;

/** Что включено у запуска: уровень (null — «по умолчанию»), скорость и переключатели по id. Меняется одним вызовом. */
export interface RunModes {
  effort: string | null;
  on: readonly string[];
  /** Скорость на ход, который сейчас начнётся; нет — обычная. */
  speed?: string;
  /** Слово режима в сообщении включает его на этот ход. Нет — слово остаётся просто словом: оно бывает и в чужом тексте. */
  word?: boolean;
}

/** Переключатели запуска, которые Jarvis умеет включать. */
export const RUN_SWITCHES = ["ultracode"] as const;
/** Список переключателей из запроса или с диска: незнакомое пропускается. */
export const cleanSwitches = (v: unknown): string[] => (Array.isArray(v) ? RUN_SWITCHES.filter((x) => v.includes(x)) : []);

/** Код и цитаты в реплике: слово режима в них — не просьба. */
const QUOTED = /```[\s\S]*?(?:```|(?![\s\S]))|`[^`\n]*`|^[ \t]*>.*$/gm;
const WORD = /(?<![\p{L}\p{N}_\-./\\:@#$=&?])ultracode(?![\p{L}\p{N}_\-/\\=@([]|[.:][\p{L}\p{N}_/\\])/iu;

/**
 * Просит ли владелец этим словом раздать работу агентам. Claude Code смотрит на само слово, где бы оно ни стояло, а режим
 * дорогой: часть имени ветки, пути или файла («2026-12-26-ultracode», «core/ultracode.ts»), код и цитата не считаются.
 */
export const saysUltracode = (text: string) => WORD.test(text.replace(QUOTED, " "));

type Entry = Omit<EngineMode, "id" | "known">;

const level = (title: string, hint: string): Entry => ({ group: "level", title, hint, scope: "session", usage: "plan", money: "none" });

const LEVELS: Record<string, Entry> = {
  none: level("none", "отвечает сразу, без раздумий"),
  low: level("low", "быстро и экономно: простые и механические задачи"),
  medium: level("medium", "обычные задачи"),
  high: level("high", "думает глубже и дольше"),
  xhigh: level("xhigh", "трудные задачи; лимит уходит заметно быстрее"),
  max: level("max", "предел обычного мышления; лимит уходит очень быстро"),
  ultra: { ...level("Ultra", "думает глубже и может подключить до 4 помощников одновременно"), usage: "heavy", off: "для этой программы ограничение помощников не подтверждено" },
  persistent: { ...level("Persistent", "долго ведёт одну задачу: ждёт событий и продолжает сам"), scope: "run", usage: "heavy", off: "нужна долгая работа — выбери Persistent при запуске" },
};

const EXTRAS = {
  deep: { group: "switch", title: "Подумать глубже", hint: "одна реплика на уровень глубже, потом всё как было", scope: "turn", usage: "plan", money: "none" },
  fast: { group: "speed", title: "Быстро", hint: "следующая реплика идёт быстрее на той же глубине, потом режим выключится сам; вблизи порога лимита ход пойдёт на обычной скорости", scope: "turn", usage: "heavy", money: "none", off: "ещё не подключено" },
  ultracode: { group: "switch", title: "Ultra Code", hint: "крупную работу раздаёт агентам: до 4 разом, одновременно один такой запуск во всём Jarvis", scope: "run", usage: "heavy", money: "none" },
} satisfies Record<string, Entry>;

/** Переключатель словами — для ленты и карточек; незнакомый — под своим именем. */
export const switchTitle = (id: string): string => (Object.hasOwn(EXTRAS, id) ? EXTRAS[id as keyof typeof EXTRAS].title : id);

const NEW = "новое у программы, Jarvis его смысла не знает";

/**
 * Уровень мышления, который назвала программа. said — её описание: оно идёт в подсказку, когда своего нет. over — то, что
 * зависит от модели и аккаунта: ставка, риск доплаты.
 */
export function levelMode(id: string, said = "", over: Partial<Entry> = {}): EngineMode {
  const own = Object.hasOwn(LEVELS, id) ? LEVELS[id] : undefined;
  return own ? { id, ...own, ...over, known: true } : { id, ...level(id, said || NEW), usage: "unknown", money: "unknown", known: false };
}

export const levelModes = (ids: readonly string[]): EngineMode[] => ids.map((id) => levelMode(id));

/** Скорость или переключатель из словаря; over — то, что зависит от модели и аккаунта. */
export const extraMode = (id: keyof typeof EXTRAS, over: Partial<Entry> = {}): EngineMode => ({ id, ...EXTRAS[id], ...over, known: true });

/** «Подумать глубже» модели с этими уровнями: видна у каждой, без xhigh — с причиной. */
export const deepMode = (levels: readonly string[]): EngineMode => extraMode("deep", levels.includes("xhigh") ? {} : { off: "у этой модели нет уровня xhigh" });

/**
 * На какой уровень «Подумать глубже» поднимет ход: xhigh, а с xhigh — max. now — уровень, на котором запуск идёт сейчас;
 * null — неизвестен (хода ещё не было). why — глубже некуда.
 */
export function deeperLevel(levels: readonly string[], now: string | null): { level: string } | { why: string } {
  const next = now === "xhigh" ? "max" : now === null || ["none", "low", "medium", "high"].includes(now) ? "xhigh" : null;
  return next && levels.includes(next) ? { level: next } : { why: now ? `глубже ${levelTitle(now)} у этой модели некуда` : "у этой модели нет уровня xhigh" };
}

/** Скорость, которой в словаре нет: видна, но включать её ядро не умеет. */
export const newSpeed = (id: string, title: string, said = ""): EngineMode => ({
  id, group: "speed", title, hint: said || NEW, scope: "turn", usage: "unknown", money: "unknown", known: false, off: "Jarvis ещё не умеет её включать",
});

/** Цена одной строкой — её видит владелец до клика; null — обычный расход подписки. */
export function priceOf(m: EngineMode): string | null {
  if (m.money === "yes") return "за деньги";
  if (m.usage === "unknown") return "новый, цена неизвестна";
  const usage = m.rate ?? (m.usage === "heavy" ? "быстро тратит лимит" : "");
  // Про кредиты неизвестно — риск доплаты есть: молчать о нём нельзя
  return [usage, m.money === "none" ? "" : "возможна доплата"].filter(Boolean).join(", ") || null;
}

/** Уровень словами: «Ultra», а у обычного и незнакомого — его имя. */
export const levelTitle = (id: string): string => levelMode(id).title;
