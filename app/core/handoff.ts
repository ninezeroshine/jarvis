// Автопересменка ведущего и пакет переноса (план автопересменки, шаг 1, 2026-12-03; правки по двум рецензиям — там же).
// Владелец вернулся после паузы дольше часа, а разговор большой: ход в остывший кэш перечитал бы весь разговор заново.
// Ядро начинает новый разговор, не будя старый, и переносит в него всё важное пакетом, собранным кодом из ленты и
// структур ядра. Модель здесь не зовётся: первый ход нового разговора — тот же ход по сообщению владельца или по отчёту,
// который начался бы и так. Модуль чистый: ни ведущего, ни ядра он не знает, факты ему передают (Lead и Control).
import { fail } from "./errors.ts";
import { threadField } from "./memory.ts";
import type { RunItem } from "./run-types.ts";
import { SPEC_LABEL, surveyAnswerText } from "./survey.ts";

export const HANDOFF_WORKERS_MAX = 24_000;

/** Кэш запроса живёт час: после 55 минут тишины ход считается холодным (запас на часы и сеть). */
export const HANDOFF_PAUSE = 55 * 60e3;
/** Порог контекста по умолчанию и границы, в которых его ставит владелец. */
export const HANDOFF_MIN_CTX = 200_000;
export const HANDOFF_CTX_RANGE = [50_000, 1_000_000] as const;
/**
 * Реплики разговора режутся с конца целыми ходами (реплика владельца вместе с ответом ведущего, на который он отвечал)
 * до общего предела DIALOG_MAX. Одна реплика владельца больше OWNER_ONE и ответ ведущего больше LEAD_ONE теряют середину,
 * а не вытесняют остальные. Ходы раньше предела: реплика владельца — началом и хвостом (в надиктованном решение обычно
 * в конце), ответ ведущего не входит.
 */
export const DIALOG_MAX = 54_000;
export const OWNER_ONE = 8_000;
export const LEAD_ONE = 6_000;
const EARLY_OWNER = 400;
/** Итог хода короче этого («Запустил, жду отчёт») добирается самой длинной репликой хода перед ним — как у отчётов. */
const MIN_FINAL = 300;
/** Выжимка прошлого пакета (цепочка пересменок): реплики владельца оттуда — до этого предела. */
const PREV_MAX = 10_000;
/** Реплики владельца, по которым makeSpec сверяет цитаты: всего не больше. */
const SAID_MAX = 40_000;
const FILES_MAX = 15;
/** Нить в пакете: правило ведущему — до 2 КБ (THREAD_MAX в core/memory.ts), здесь запас; длиннее — середина сокращается. */
const THREAD_PACK = 3000;
const WAITING_MAX = 10;

/**
 * Порог чипа «разговор тяжёлый — пересменка сейчас дешёвая» по умолчанию (план автопересменки, шаг 3): к 450–500 тыс.
 * токенов каждый холодный ход стоит около $7–8, а пересменка на тёплом кэше — около $1. 0 — чип выключен.
 */
export const HANDOFF_HEAVY_CTX = 450_000;

/** Настройки владельца (Settings.autoHandoff): выключатель, порог контекста и порог чипа тяжёлого разговора. В self_config их нет. */
export interface AutoHandoffPrefs {
  enabled: boolean;
  minCtx: number;
  heavyCtx: number;
}
export const DEFAULT_AUTO_HANDOFF: AutoHandoffPrefs = { enabled: true, minCtx: HANDOFF_MIN_CTX, heavyCtx: HANDOFF_HEAVY_CTX };

/** Настройки из файла или запроса: выключатель — только явное false, пороги — целые в границах (у чипа ещё 0). */
export function cleanAutoHandoff(v: unknown): AutoHandoffPrefs {
  const r = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  return { enabled: r.enabled !== false, minCtx: validHandoffCtx(r.minCtx) ? r.minCtx : HANDOFF_MIN_CTX, heavyCtx: validHeavyCtx(r.heavyCtx) ? r.heavyCtx : HANDOFF_HEAVY_CTX };
}
export function validHandoffCtx(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= HANDOFF_CTX_RANGE[0] && v <= HANDOFF_CTX_RANGE[1];
}
export function validHeavyCtx(v: unknown): v is number {
  return v === 0 || validHandoffCtx(v);
}

/**
 * Правка настроек автопересменки владельцем (POST /api/settings): неверное поле — отказ словами (code 400) до записи,
 * не названное — прежнее. Отдельной функцией, чтобы правило проверялось без ядра.
 */
export function patchAutoHandoff(cur: AutoHandoffPrefs, a: unknown): AutoHandoffPrefs {
  if (!a || typeof a !== "object" || Array.isArray(a)) throw fail("Автопересменка — объект: enabled, minCtx, heavyCtx");
  const r = a as Record<string, unknown>;
  if (r.enabled !== undefined && typeof r.enabled !== "boolean") throw fail("Автопересменка — вкл или выкл");
  if (r.minCtx !== undefined && !validHandoffCtx(r.minCtx)) throw fail(`Порог автопересменки — целое число токенов от ${HANDOFF_CTX_RANGE[0]} до ${HANDOFF_CTX_RANGE[1]}`);
  if (r.heavyCtx !== undefined && !validHeavyCtx(r.heavyCtx)) throw fail(`Порог подсказки о тяжёлом разговоре — 0 (выключена) или целое число токенов от ${HANDOFF_CTX_RANGE[0]} до ${HANDOFF_CTX_RANGE[1]}`);
  return { enabled: (r.enabled as boolean | undefined) ?? cur.enabled, minCtx: (r.minCtx as number | undefined) ?? cur.minCtx, heavyCtx: (r.heavyCtx as number | undefined) ?? cur.heavyCtx };
}

/**
 * Конец последнего хода разговора — время элемента result в ленте. Не Lead.endedAt (после перезапуска ядра он null) и
 * не updatedAt (его сдвигают карточки исполнителей и письма). null — в разговоре не было ни одного хода.
 */
export function lastTurnAt(items: readonly RunItem[]): number | null {
  for (let i = items.length - 1; i >= 0; i--) if (items[i]!.k === "result") return items[i]!.t;
  return null;
}

/** Кэш остыл: с конца последнего хода прошло больше HANDOFF_PAUSE. Разговор без ходов холодным не считается. */
export function coldCache(items: readonly RunItem[], now = Date.now()): boolean {
  const at = lastTurnAt(items);
  return at !== null && now - at > HANDOFF_PAUSE;
}

/** Что ведущий знает о своём текущем разговоре в момент, когда начинается ход. */
export interface DueFacts {
  prefs: AutoHandoffPrefs;
  ctx: number;
  items: readonly RunItem[];
  /** Идёт ход или висит карточка решения в самом разговоре. */
  busy: boolean;
  /** Разговор упал: его поднимает conversation() той же сессией, это не пересменка. */
  error: boolean;
  /** Открыт лист опроса ведущего: ответы на него — продолжение старого разговора. */
  sheet: boolean;
  /** Последний ход оборван (признак лежит в журнале): отчёт, который он не разобрал, лежит в старом разговоре. */
  cut: boolean;
  closed: boolean;
  /** Идёт ручная пересменка. */
  handoff: boolean;
  /** Владелец вернул этот разговор, и ходов в нём ещё не было: он просил сам разговор, а не выжимку. */
  returned: boolean;
}

/** Пора ли автопересменка: все условия плана сразу. now = Infinity — «будет пора, когда пройдёт пауза» (чип в панели). */
export function autoDue(f: DueFacts, now = Date.now()): boolean {
  if (!f.prefs.enabled || f.closed || f.busy || f.error || f.sheet || f.cut || f.handoff || f.returned) return false;
  return f.ctx >= f.prefs.minCtx && coldCache(f.items, now);
}

/**
 * Чип «разговор тяжёлый — пересменка сейчас дешёвая»: до какого времени он стоит у поля ввода (кэш ещё тёплый — конец
 * хода плюс HANDOFF_PAUSE), null — не стоит: порог выключен или не достигнут, ход идёт, разговор упал, открыт лист,
 * помощник закрыт, пересменка идёт. От выключателя автопересменки не зависит: кнопка пересменки работает и без неё.
 * Только подсказка: действие — клик владельца, ядро модель не зовёт.
 */
export function heavyUntil(f: DueFacts): number | null {
  if (!f.prefs.heavyCtx || f.ctx < f.prefs.heavyCtx || f.closed || f.busy || f.error || f.sheet || f.handoff) return null;
  const at = lastTurnAt(f.items);
  return at === null ? null : at + HANDOFF_PAUSE;
}

/** Длинный текст теряет середину, а не хвост: в хвосте обычно «что дальше» или решение. */
export const squeeze = (s: string, max: number) =>
  s.length <= max ? s : `${s.slice(0, Math.floor(max * 0.4))}\n[… середина не вошла, всего ${s.length} знаков …]\n${s.slice(s.length - Math.floor(max * 0.6))}`;
export const kTok = (n: number) => `${Math.round(n / 1000)} тыс.`;
export function pauseText(ms: number): string {
  const min = Math.round(ms / 60e3);
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  if (h >= 48) return `${Math.floor(h / 24)} дн`;
  return min % 60 ? `${h} ч ${min % 60} мин` : `${h} ч`;
}
const headTail = (s: string, max: number) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.floor(max / 2))} … ${flat.slice(flat.length - Math.floor(max / 2))}`;
};
const head = (s: string, max: number) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
};

/** Исполнитель ведущего для пакета. text — бриф и последний отчёт, уже в рамке ядра (reportFrame). */
export interface PackWorker {
  line: string;
  title: string;
  text?: string;
  /** Работает или стоит в очереди. */
  active: boolean;
  /** Ждёт клика или ответов владельца. */
  waits: boolean;
}

export interface PackInput {
  why: "auto" | "manual";
  /** Что начало ход нового разговора: сообщение владельца или отчёт исполнителя (владельца рядом нет). */
  trigger: "owner" | "report";
  /** Прошлый разговор: id, контекст, лента. */
  from: string;
  ctx: number;
  items: readonly RunItem[];
  now?: number;
  /** Итог, который ведущий написал ходом записи перед ручной пересменкой (тёплый кэш). */
  brief?: string;
  /** Смена программы вкладки (выбор владельца или резерв при пустой квоте): причина словами, «Claude Code → Codex; …». */
  program?: string;
  workers: PackWorker[];
  /** id исполнителей ведущего, которые ещё работают, ждут старта или клика: мини-ТЗ с такими запусками едет дальше. */
  liveRuns?: readonly string[];
  /** Пункты «Жду» этого ведущего (названия) и счётчики разбора «От тебя». */
  waiting: string[];
  saved: number;
  sent: number;
  /** Отправленные на разбор пункты, чей ход оборвался: снова на владельце. */
  sentCut: number;
  /** Итог уборки памяти кодом при этой пересменке (tidyPrompt в core/memory.ts): что убрано и что код не сократил. */
  memory?: string;
  /** Взведённые будильники ведущего и кого они держат до сброса (brief в core/alarms.ts) — строками. */
  alarms?: readonly string[];
  /**
   * Нить разговора ведущего (readThread в core/memory.ts): текст, время последней записи и путь. null — нити нет: пакет
   * как без неё и просьба её завести; не передана (ядро без папки памяти) — о нити ни слова.
   */
  thread?: { text: string; at: number; file: string } | null;
}

export interface Pack {
  /** Текст для модели: в carry нового разговора. Маскирует вызывающий (maskVault) — до записи в ленту и carry. */
  text: string;
  /** Одна строка для уведомления. */
  summary: string;
  /** «Где мы остановились» для владельца — факты ядра короткими строками, без модели (карточка пересменки). */
  points: string[];
  /** Копии мини-ТЗ и отвеченных листов последней цепочки — в ленту нового разговора, с теми же id. */
  moved: RunItem[];
  /** Реплики владельца целиком (этого разговора и прошлых пакетов): по ним makeSpec сверяет цитаты в новом разговоре. */
  said: string[];
  pauseMin: number | null;
}

type Said = Extract<RunItem, { k: "text" }>;
type HandoffItem = Extract<RunItem, { k: "handoff" }>;
type SpecItem = Extract<RunItem, { k: "spec" }>;
type SurveyItem = Extract<RunItem, { k: "survey" }>;
const spoken = (it: RunItem): it is Said => it.k === "text" && !it.inserted && !it.streaming && !!it.text.trim();

/** Реплика владельца в ходе: что ушло модели (full, если в ленте короткая строка), и вложения id · имя. */
interface OwnerMsg {
  text: string;
  files: string[];
  /** Владелец написал это сам (в ленте не короткая строка ответов на опрос или разбора). */
  typed: boolean;
}
/** Ход разговора: реплики владельца, вопросы AskUserQuestion с ответами, отчёты в ленте и итог ведущего. */
interface Turn {
  owner: OwnerMsg[];
  asks: string[];
  reports: { title: string; text: string }[];
  reply: string;
  /** Конец хода — время его result; у хвоста без result — бесконечность (ход идёт или оборван). */
  end: number;
}

/** Ходы ленты по элементам result. Хвост после последнего result тоже ход, если в нём что-то есть. */
export function turnsOf(items: readonly RunItem[]): Turn[] {
  const out: Turn[] = [];
  let cur = { owner: [] as OwnerMsg[], asks: [] as string[], reports: [] as Turn["reports"], all: [] as string[], after: [] as string[] };
  const close = (end: number) => {
    // итог — реплики после последнего шага; короткий итог добирается самой длинной репликой хода перед ним
    let reply = cur.after.join("\n\n").trim();
    if (reply.length < MIN_FINAL) {
      const long = cur.all.filter((t) => !cur.after.includes(t)).reduce((a, t) => (t.length > a.length ? t : a), "");
      if (long.length > reply.length) reply = [long, reply].filter(Boolean).join("\n\n");
    }
    if (cur.owner.length || cur.asks.length || cur.reports.length || reply) out.push({ owner: cur.owner, asks: cur.asks, reports: cur.reports, reply, end });
    cur = { owner: [], asks: [], reports: [], all: [], after: [] };
  };
  for (const it of items) {
    if (it.k === "result") close(it.t);
    else if (it.k === "user") {
      const text = (it.full ?? it.text).trim();
      if (text || it.files?.length) cur.owner.push({ text, files: (it.files ?? []).map((f) => `${f.id} · ${f.name}`), typed: it.full === undefined });
    } else if (it.k === "report") cur.reports.push({ title: it.title, text: it.text });
    else if (it.k === "tool" || it.k === "plan" || it.k === "ask") {
      if (it.k === "ask" && it.state === "answered")
        for (const q of it.questions) cur.asks.push(`Ты спросил: ${q.question}\nВладелец ответил: ${it.answers?.[q.question] ?? "(без ответа)"}`);
      cur.after = [];
    } else if (spoken(it)) {
      cur.all.push(it.text.trim());
      cur.after.push(it.text.trim());
    }
  }
  close(Number.POSITIVE_INFINITY);
  return out;
}

const ownerBlock = (o: OwnerMsg, text: string, note = "") => `Владелец${note}:\n${text}${o.files.length ? `\n(вложения — открой инструментом attachment: ${o.files.join("; ")})` : ""}`;

/**
 * Реплики разговора: с конца целыми ходами до DIALOG_MAX, длинная реплика режется сама, ранние — коротко. covered —
 * время последней записи свежей нити: ходы, закончившиеся до неё, идут коротко при любом остатке предела — их
 * действующее несёт нить; ходы после неё — дословно, как без нити.
 */
function dialogue(turns: Turn[], skipLast: boolean, covered = Number.NEGATIVE_INFINITY): { blocks: string[]; said: string[]; early: number; dropped: number; covered: number } {
  const list = skipLast ? turns.slice(0, -1) : turns;
  let left = DIALOG_MAX;
  let early = 0;
  let dropped = 0;
  let before = 0;
  const said: string[] = [];
  const blocks: string[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i]!;
    // последний ход — дословно всегда: владелец возвращается именно к нему
    if (t.end <= covered && i < list.length - 1) {
      if (left) before = i + 1;
      left = 0;
    }
    const full: string[] = [];
    const fullSaid: string[] = [];
    for (const o of t.owner) {
      if (o.text.length <= OWNER_ONE) fullSaid.push(o.text);
      full.push(ownerBlock(o, squeeze(o.text, OWNER_ONE), o.text.length > OWNER_ONE ? ` (реплика длиннее ${OWNER_ONE / 1000} тыс. знаков — середина сокращена)` : ""));
    }
    full.push(...t.asks);
    for (const r of t.reports) full.push(`(Отчёт исполнителя «${r.title}» — в ленте; ${t.reply ? "ниже твой разбор" : "разбора в прошлом разговоре не было, текст отчёта:"})${t.reply ? "" : `\n${squeeze(r.text, LEAD_ONE)}`}`);
    if (!t.owner.length && !t.reports.length && t.reply) full.push("(Ход без реплики владельца: кнопка или пересменка.)");
    if (t.reply) full.push(`Ты ответил:\n${squeeze(t.reply, LEAD_ONE)}`);
    const block = full.join("\n\n");
    if (block.length <= left) {
      left -= block.length;
      said.unshift(...fullSaid);
      blocks.unshift(block);
      continue;
    }
    // Ход раньше предела: реплики владельца — началом и хвостом, ответы ведущего и отчёты не входят. У хода, который
    // покрыла нить, реплики владельца целиком всё равно едут в said — по ним makeSpec сверяет цитаты в новом разговоре
    left = 0;
    if (t.end <= covered) said.unshift(...fullSaid);
    if (t.reply || t.reports.length) dropped++;
    const short = [...t.owner.map((o) => (early++, ownerBlock(o, headTail(o.text, EARLY_OWNER), ` (сокращено до начала и хвоста, всего ${o.text.length} знаков)`))), ...t.asks.map((a) => headTail(a, EARLY_OWNER))];
    if (short.length) blocks.unshift(short.join("\n\n"));
  }
  return { blocks, said, early, dropped, covered: before };
}

/**
 * Страницы памяти, которые разговор правил: шаги Edit и Write по agent/ и картам проектов. В ленте путь хранится двумя
 * последними частями (toolTarget), поэтому называем как есть: «projects/x.md» — это agent/projects/x.md.
 */
export function editedFiles(items: readonly RunItem[]): string[] {
  const seen = new Set<string>();
  for (const it of items) {
    if (it.k !== "tool" || it.status === "err" || !/^(Edit|Write|MultiEdit)$/.test(it.name)) continue;
    const t = it.target.replace(/^субагент · /, "");
    if (/^(projects|journal|threads)\/[^/]+\.md$/i.test(t)) seen.add(`agent/${t}`);
    else if (/^agent\/[^/]+\.md$/i.test(t) || /\/PROJECT\.md$/i.test(t)) seen.add(t);
  }
  return [...seen].slice(-FILES_MAX);
}

/**
 * Мини-ТЗ разговора и отвеченные листы последней цепочки опроса (как её считает surveyChain в core/control.ts). Мини-ТЗ
 * едет дальше, только пока по нему ещё не запускали исполнителя или его исполнители живы (liveRuns): иначе старое ТЗ
 * ехало через каждую пересменку (аудит 12.12: ТЗ от 06.12 прошло шесть пересменок).
 */
export function movedItems(items: readonly RunItem[], liveRuns: readonly string[] = []): { specs: SpecItem[]; sheets: SurveyItem[] } {
  const live = new Set(liveRuns);
  const specs = items.filter((x): x is SpecItem => x.k === "spec" && (!x.runs?.length || x.runs.some((id) => live.has(id))));
  const last = items.filter((x): x is SurveyItem => x.k === "survey").at(-1);
  const chain = last ? (last.chain ?? last.id) : null;
  // Лист, по которому мини-ТЗ уже собрано (даже если само ТЗ дальше не едет), не переносится: в новом разговоре он
  // выглядел бы отвеченным опросом без ТЗ, и makeSpec взял бы его ответы для чужой задачи
  const specced = chain !== null && items.some((x) => x.k === "spec" && x.chain === chain);
  const sheets = chain && !specced ? items.filter((x): x is SurveyItem => x.k === "survey" && x.state === "answered" && (x.chain ?? x.id) === chain) : [];
  return { specs, sheets };
}

/** Мини-ТЗ текстом: цель, решения с пометкой происхождения, ответы владельца дословно. */
function specBlock(s: SpecItem): string {
  const lines = [
    `- мини-ТЗ «${s.title}» · id ${s.id}${s.runs?.length ? ` · запущены: ${s.runs.map((r) => `#/r/${r}`).join(", ")}` : " · исполнителя по нему ещё не запускали"}`,
    `  Цель: ${s.goal}`,
    ...s.decisions.map((d) => `  - ${d.text} [${SPEC_LABEL[d.source].owner}${d.quote ? `: «${d.quote}»` : ""}]`),
  ];
  if (s.answers) lines.push(`  Ответы владельца дословно:\n${s.answers.replace(/^/gm, "    ")}`);
  return lines.join("\n");
}

/** Открытые карточки, которые остались в прошлой ленте: владелец увидит их только там. */
function pendingCards(items: readonly RunItem[]): string[] {
  const out: string[] = [];
  for (const it of items) {
    if (it.k === "proposal" && it.state === "open") out.push(`предложение запуска «${it.title}»`);
    if (it.k === "draft" && (it.state === "ready" || it.state === "running")) out.push(`черновик правок «${it.title}»`);
  }
  return out;
}

/** С этих слов начинается пакет переноса: по ним возврат прошлого разговора узнаёт пакет, который старой сессии не нужен. */
export const PACK_HEAD = "Продолжение после пересменки контекста";

/** Собрать пакет переноса. Текст — для модели нового разговора; маскирует значения хранилища вызывающий. */
export function handoffPack(p: PackInput): Pack {
  const now = p.now ?? Date.now();
  const at = lastTurnAt(p.items);
  const pauseMs = at === null ? null : now - at;
  const pauseMin = pauseMs === null ? null : Math.round(pauseMs / 60e3);
  const turns = turnsOf(p.items);
  // Нить свежая — записана в этом разговоре (после его первого элемента): ходы до её записи несёт она
  // начало разговора — первый свой элемент: копии мини-ТЗ и листов из прошлой пересменки (carried) несут прежнее время
  const start = p.items.find((x) => !("carried" in x && x.carried))?.t ?? Number.POSITIVE_INFINITY;
  const thread = p.thread ?? null;
  // Годна нить с заполненными целью и действующими решениями; иначе — как без нити, с пометкой «дополни»
  const full = !!thread && threadField(thread.text, "Цель сейчас").length > 0 && threadField(thread.text, "Действующие решения владельца").length > 0;
  const fresh = full && thread.at >= start;
  // Ход записи перед ручной пересменкой — это и есть brief: второй раз его в репликах не повторяем. Весь разговор
  // помещается в предел — идёт дословно и при свежей нити; не помещается — ходы до её записи несёт она
  const whole = dialogue(turns, !!p.brief);
  const talk = fresh && (whole.early || whole.dropped) ? dialogue(turns, !!p.brief, thread.at) : whole;
  const { specs, sheets } = movedItems(p.items, p.liveRuns);
  const files = editedFiles(p.items);
  const cards = pendingCards(p.items);
  // Цепочка пересменок: пакет прошлой пересменки лежит в этой ленте элементом handoff — его выжимка едет дальше
  const prev = p.items.filter((x): x is HandoffItem => x.k === "handoff").at(-1);
  const report = p.trigger === "report";

  const why = p.program
    ? `смена программы вкладки: ${p.program}; прошлый разговор #/r/${p.from} (${kTok(p.ctx)} токенов) вела прежняя программа, его не будили, этот пакет ядро собрало без модели`
    : p.why === "auto"
      ? `автопересменка: пауза ${pauseMs === null ? "—" : pauseText(pauseMs)}, прошлый разговор #/r/${p.from} был ${kTok(p.ctx)} токенов; прошлый разговор не будили, этот пакет ядро собрало без модели`
      : `пересменка по кнопке владельца, прошлый разговор #/r/${p.from} (${kTok(p.ctx)} токенов)${p.brief ? "" : "; кэш остыл, поэтому прошлый разговор не будили, пакет ядро собрало без модели"}`;
  const out: string[] = [
    `${PACK_HEAD} (${why}).`,
    report
      ? "Этот ход начал отчёт исполнителя, владельца рядом нет. Связку и пересказ не пиши: разбери отчёт как обычно — брифы и отчёты исполнителей ниже. Что где остановилось, владелец увидит в карточке пересменки: её собрало ядро."
      : "Что где остановилось, владелец уже видит в карточке пересменки: её собрало ядро из фактов. От тебя в начале ответа — одна-две строки связки по смыслу (о чём шла речь и к чему относится его сообщение), без пересказа списком. Дальше отвечай как обычно; если деталей не хватает — дочитай файлы по ссылкам ниже, а не додумывай.",
    `После ${report ? "разбора" : "ответа владельцу"}, тем же ходом: если о прошлом разговоре ещё нет строки в журнале agent/journal/, а решения владельца из реплик ниже не записаны [решение] на страницах проектов — допиши их.`,
  ];
  if (thread) {
    const when = new Date(thread.at).toLocaleString("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    out.push(
      "",
      fresh
        ? `Нить разговора (${thread.file}, записана ${when}, в прошлом разговоре) — что в силе, что отменено и почему. Она важнее ранних реплик: ходы до её записи ниже только репликами владельца коротко, после неё — дословно.`
        : full
          ? `Нить разговора (${thread.file}, записана ${when} — раньше прошлого разговора, в нём не обновлялась): сверь с репликами ниже и после ответа обнови её.`
          : `Нить разговора (${thread.file}, записана ${when}) неполная — без цели или действующих решений: реплики ниже идут как без нити; после ответа дополни её.`,
      squeeze(thread.text, THREAD_PACK),
    );
  } else if (p.thread === null) out.push("", "Нити разговора нет — после ответа заведи её по разделу «Нить разговора» в agent/CLAUDE.md.");
  if (p.brief) out.push("", "Итог, который ты написал перед пересменкой:", p.brief);

  out.push("", "Реплики прошлого разговора (по порядку, целыми ходами с конца; шаги инструментов опущены):");
  const notes: string[] = [];
  if (p.items.filter((x) => x.k !== "think").length >= 600) notes.push("лента прошлого разговора держит последние 600 элементов — самые ранние реплики сюда не попали");
  if (talk.covered) notes.push(`ходов до записи нити: ${talk.covered} — от них только реплики владельца началом и хвостом, действующее из них — в нити`);
  if (talk.early && !talk.covered) notes.push(`ранние реплики владельца сокращены до начала и хвоста: ${talk.early} (предел пакета ${DIALOG_MAX / 1000} тыс. знаков) — решения из них сверь с журналом и страницами`);
  if (talk.dropped) notes.push(`ранних ответов ведущего и отчётов не вошло: ${talk.dropped}`);
  if (notes.length) out.push(`(${notes.join("; ")}.)`);
  out.push(talk.blocks.length ? talk.blocks.join("\n\n---\n\n") : "Реплик не было.");

  let prevSaid: string[] = [];
  if (prev) {
    let left = PREV_MAX;
    const kept: string[] = [];
    for (const s of [...(prev.said ?? [])].reverse()) {
      if (s.length > left) break;
      left -= s.length;
      kept.unshift(s);
    }
    prevSaid = prev.said ?? [];
    out.push("", `До прошлой пересменки (разговор #/r/${prev.from}) — выжимка её пакета:`);
    if (prev.points?.length) out.push(...prev.points.map((x) => `- ${x}`));
    if (kept.length) out.push("Реплики владельца оттуда дословно (последние):", ...kept.map((s) => `«${s}»`));
  }

  if (specs.length || sheets.length) {
    out.push("", "Мини-ТЗ и опросы — перенесены в этот разговор с теми же id (dispatch_worker(spec: id) работает):");
    for (const s of specs) out.push(specBlock(s));
    for (const s of sheets) {
      if (specs.some((x) => x.chain === (s.chain ?? s.id))) continue; // ответы этого листа уже в мини-ТЗ
      out.push(`- лист опроса «${s.title}» · отвечен (${(s.answers ?? []).length} из ${s.questions.length}) · мини-ТЗ по нему ещё нет; ответы цитируй в ТЗ как слова владельца, а к самому ТЗ ядро их не приложит — лист из прошлого разговора. Вопросы и ответы:\n${surveyAnswerText(s, { answers: s.answers ?? [], ...(s.extra ? { extra: s.extra } : {}), ...(s.finish ? { finish: true } : {}) })}`);
    }
  }

  out.push("", "Исполнители (запущенные из прошлого разговора и все, кто ещё в работе):");
  const materials = p.workers.map((w) => w.text ? `${w.line}\n${w.text}` : w.line).join("\n");
  out.push(materials.length > HANDOFF_WORKERS_MAX
    ? `Слишком много исполнителей (${p.workers.length}). Не продолжай зависимые действия до проверки условий и отчётов в прошлом разговоре #/r/${p.from}.`
    : materials || "Нет.");

  out.push("", `«Жду» (твои пункты для владельца): ${p.waiting.length}${p.waiting.length ? ` — ${p.waiting.slice(0, WAITING_MAX).join("; ")}${p.waiting.length > WAITING_MAX ? "; …" : ""}` : ""}.`);
  if (p.saved) out.push(`Сохранённый разбор «От тебя»: пунктов ${p.saved}. Он едет с сообщением владельца — если ниже его нет, придёт со следующим.`);
  if (p.sent) out.push(`Отправлено тебе на разбор и ещё не разобрано: пунктов ${p.sent}.`);
  if (p.sentCut) out.push(`Разбор пунктов «От тебя» оборвался, они снова на владельце: ${p.sentCut}.`);
  if (p.alarms?.length) out.push(`Твои будильники (ядро следит само; остановленных ими продолжай после сброса через message_worker): ${p.alarms.join("; ")}.`);
  if (cards.length) out.push(`В прошлом разговоре остались открытые карточки (владелец видит их только там): ${cards.join("; ")}.`);
  if (p.memory) out.push("", `Память после уборки ядром (без модели): ${p.memory}`);
  if (files.length) out.push("", `Файлы памяти, которые правил прошлый разговор (сами файлы не вставлены — открой нужные): ${files.join(", ")}.`);

  // «Где мы остановились» для владельца — из фактов, без модели
  const lastOwner = [...turns].reverse().find((t) => t.owner.some((o) => o.text && o.typed))?.owner.findLast((o) => o.text && o.typed);
  const active = p.workers.filter((w) => w.active && !w.waits);
  const waits = p.workers.filter((w) => w.waits);
  const busy = p.workers.filter((w) => w.active || w.waits);
  // Цель и действующие решения — из свежей нити: их писал ведущий, это точнее последней реплики
  const goal = fresh ? threadField(thread.text, "Цель сейчас").join(" ") : "";
  const rules = fresh ? threadField(thread.text, "Действующие решения владельца") : [];
  const points = [
    goal ? `Цель: ${head(goal, 160)}` : "",
    rules.length ? `Решено: ${head(rules.slice(0, 3).join("; "), 220)}` : "",
    lastOwner ? `Последняя тема: «${head(lastOwner.text, 140)}»` : "",
    active.length ? `В работе: ${active.map((w) => `«${w.title}»`).join(", ")}` : "",
    waits.length ? `Ждут тебя: ${waits.map((w) => `«${w.title}»`).join(", ")}` : "",
    ...specs.map((s) => `Мини-ТЗ «${s.title}» — ${s.runs?.length ? "по нему работают" : "ещё не запускали"}`),
    p.waiting.length ? `«Жду» от тебя: ${p.waiting.length}` : "",
    cards.length ? `В прошлом разговоре ждут: ${cards.join(", ")}` : "",
  ].filter(Boolean);
  const carried = [
    talk.blocks.length ? "последние реплики" : "",
    busy.length ? `исполнителей в работе: ${busy.length}` : "",
    specs.length ? `мини-ТЗ ${specs.map((s) => `«${s.title}»`).join(", ")}` : "",
    sheets.length && !specs.length ? `листов опроса: ${sheets.length}` : "",
  ].filter(Boolean);
  const headLine = p.program
    ? `Смена программы: ${p.program} — начат новый разговор.`
    : p.why === "auto"
      ? `Автопересменка: пауза ${pauseMs === null ? "—" : pauseText(pauseMs)}, разговор был ${kTok(p.ctx)} токенов — начат новый.`
      : `Пересменка: начат новый разговор${p.brief ? "" : ` (кэш остыл, прошлый разговор ${kTok(p.ctx)} токенов не будили)`}.`;
  // Реплики владельца для сверки цитат: этого разговора целиком и прошлых пакетов, новые — последними
  const said: string[] = [];
  let sl = SAID_MAX;
  for (const s of [...prevSaid, ...talk.said].reverse()) {
    if (s.length > sl) break;
    sl -= s.length;
    said.unshift(s);
  }
  return {
    text: out.join("\n"),
    summary: `${headLine}${carried.length ? ` Перенесено: ${carried.join(", ")}.` : ""}`,
    points,
    moved: [...specs, ...sheets].map((x) => ({ ...x, carried: true })),
    said,
    pauseMin,
  };
}
