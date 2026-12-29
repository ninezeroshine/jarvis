// Роли: кто на чём работает. Одно место, где ядро узнаёт программу, модель и уровень мышления для любой своей работы:
// разговора, правок, разведки, приёмки, сводок. Модуль чистый: про программы он спрашивает через RoleEngines, поэтому
// одинаково работает и с одной подпиской, и с тремя.
//
// Роль на «авто» (пустая модель) идёт на основной программе владельца, уровнем из таблицы ROLE_DEFS. Поэтому хватает
// любой одной подписки: выключил остальные — роли сами остались на той, что есть.
import { cleanEffort, type Effort } from "./effort.ts";
import { cleanSwitches } from "./engines/modes.ts";
import { parseTier, type Tier } from "./engines/tiers.ts";
import type { WorkerRole } from "./run-types.ts";

/** Ни одной включённой программы: ответ на любой запуск. */
export const NO_ENGINE = "Подключи подписку: Настройки → Подписки";

export const ROLES = ["lead", "helper", "work", "plan", "inspect", "review", "consult", "service", "morning"] as const;
export type RoleId = (typeof ROLES)[number];
export const isRole = (v: unknown): v is RoleId => typeof v === "string" && (ROLES as readonly string[]).includes(v);

export interface RolePick {
  /** Пусто — авто; иначе ссылка на уровень («tier:mid», «codex/tier:mid») или имя модели. */
  model: string;
  /** Пусто — авто: совет программы для этой роли, а нет совета — уровень самой модели. */
  effort: Effort | "";
  /** Резервы по порядку: на них роль переходит, когда у её программы кончился лимит. Пусто — ждать сброса. */
  fallbacks: string[];
  /** Переключатели, с которыми стартуют запуски роли (id режимов): только у «Работы», меняет только владелец. Нет поля — ни одного. */
  on?: string[];
}
/** Роль, запуски которой умеют раздавать работу агентам. */
export const SWITCH_ROLE = "work";
export type RolePicks = Record<RoleId, RolePick>;

export interface RoleDef {
  title: string;
  about: string;
  /** Уровень модели, пока владелец не выбрал сам. */
  tier: Tier;
}
export const ROLE_DEFS: Record<RoleId, RoleDef> = {
  lead: { title: "Джарвис", about: "Говорит с тобой, помнит проекты и раздаёт работу", tier: "mid" },
  helper: { title: "Новый помощник", about: "С чего начинает помощник, которого ты заводишь рядом с Джарвисом", tier: "mid" },
  work: { title: "Работа с правками", about: "Меняет файлы в папке проекта", tier: "mid" },
  plan: { title: "План", about: "Разбирает задачу и предлагает план, файлы не меняет", tier: "mid" },
  inspect: { title: "Разведка", about: "Ищет и читает, файлы не меняет", tier: "low" },
  review: { title: "Приёмка", about: "Проверяет чужую работу свежим взглядом, файлы не меняет", tier: "top" },
  consult: { title: "Консультант", about: "Старшая модель, которую исполнитель зовёт на трудной развилке", tier: "top" },
  service: { title: "Сводки", about: "Короткие описания проектов и другие служебные вызовы", tier: "low" },
  morning: { title: "Утренний обход", about: "Раз в день собирает картину по проектам", tier: "mid" },
};

/**
 * Права роли запуска: приёмка — та же разведка со своей рамкой. Политика инструментов, песочница программы, набор MCP,
 * предел шагов и учёт памяти знают только эти три; слово «приёмка» видят рамка, лента, отчёт и выбор модели.
 */
export const rightsOf = <R extends WorkerRole | null>(role: R): Exclude<R, "review"> | "inspect" => (role === "review" ? "inspect" : (role as Exclude<R, "review">));

/** Что роли знают о программах. Реализует каталог моделей ядра. */
export interface RoleEngines {
  /** Id включённых программ по порядку реестра. */
  on(): readonly string[];
  /** Умеет ли программа вести разговор ведущего. */
  leads(id: string): boolean;
  /** Есть ли у программы модель этого уровня сейчас. */
  has(id: string, tier: Tier): boolean;
  /** Полная ссылка на уровень программы: «tier:mid», «codex/tier:mid». */
  ref(id: string, tier: Tier): string;
  /** Чья модель: id программы по префиксу имени. */
  idOf(model: string): string;
  /** Уровень модели или ссылки; null — не объявлен. */
  tierOf(model: string): Tier | null;
}

export interface RoleSettings {
  /** Основная подписка: id программы; пусто — первая включённая, которая умеет вести разговор. */
  mainEngine: string;
  roles: RolePicks;
}

const EMPTY: RolePick = { model: "", effort: "", fallbacks: [] };
export const autoRoles = (): RolePicks => Object.fromEntries(ROLES.map((r) => [r, { ...EMPTY, fallbacks: [] }])) as unknown as RolePicks;

export const FALLBACKS_MAX = 4;
const cleanModel = (v: unknown): string => (typeof v === "string" && v.trim().length <= 120 ? v.trim() : "");
export const cleanFallbacks = (v: unknown): string[] => (Array.isArray(v) ? v.map(cleanModel).filter(Boolean).slice(0, FALLBACKS_MAX) : []);

/** Роли из файла настроек: незнакомые записи и поля отбрасываются, недостающее — авто. */
export function cleanRoles(v: unknown): RolePicks {
  const out = autoRoles();
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [id, raw] of Object.entries(v)) {
    if (!isRole(id) || !raw || typeof raw !== "object") continue;
    const p = raw as Record<string, unknown>;
    const on = id === SWITCH_ROLE ? cleanSwitches(p.on) : [];
    out[id] = { model: cleanModel(p.model), effort: cleanEffort(p.effort), fallbacks: cleanFallbacks(p.fallbacks), ...(on.length ? { on } : {}) };
  }
  return out;
}

/** Основная программа сейчас: выбор владельца, если она включена и умеет вести разговор, иначе первая такая. */
export function mainEngine(s: RoleSettings, e: RoleEngines): string | null {
  const able = e.on().filter((id) => e.leads(id));
  return able.includes(s.mainEngine) ? s.mainEngine : (able[0] ?? null);
}

/** Порядок замены уровня, которого у программы нет: сначала дешевле, потом дороже. */
const NEAREST: Record<Tier, readonly Tier[]> = { top: ["top", "mid", "low"], mid: ["mid", "low", "top"], low: ["low", "mid", "top"] };

/** Ближайший уровень, который у программы есть; ни одного — просимый (каталог мог ещё не прийти). */
export const nearestTier = (id: string, tier: Tier, e: Pick<RoleEngines, "has">): Tier => NEAREST[tier].find((t) => e.has(id, t)) ?? tier;

/**
 * На чём идёт роль: ссылка или имя модели, как их понимает реестр. null — не включена ни одна программа.
 * Консультант сюда не ходит: он работает внутри чужого запуска, его программа — программа исполнителя (consultTier).
 */
export function roleRef(role: Exclude<RoleId, "consult">, s: RoleSettings, e: RoleEngines): string | null {
  // Ни одной подписки — «подключи», а не «такая-то выключена»: выбор владельца здесь ничего не объясняет
  if (!e.on().length) return null;
  const own = s.roles[role].model;
  if (own) return own;
  if (role === "morning") {
    // Обход повторяет Джарвиса, но не старшей моделью: каждый день тратить её лимит без владельца незачем
    const lead = roleRef("lead", s, e);
    if (lead === null) return null;
    const id = e.idOf(lead);
    return e.tierOf(lead) === "top" ? e.ref(id, nearestTier(id, "mid", e)) : lead;
  }
  const main = mainEngine(s, e);
  return main === null ? null : e.ref(main, nearestTier(main, ROLE_DEFS[role].tier, e));
}

/** Уровень консультанта: владелец выбирает только его, программа всегда та же, что у исполнителя. */
export function consultTier(s: RoleSettings): Tier {
  const own = s.roles.consult.model;
  return (own && parseTier(own)) || ROLE_DEFS.consult.tier;
}

/** Кому отдать роль при разделении обязанностей: предпочтение программ по порядку, основная — последней. */
const SPLIT: { role: "inspect" | "service" | "review"; prefer: readonly string[] }[] = [
  // Читать много и дёшево — программе с большим дешёвым пулом
  { role: "inspect", prefer: ["antigravity", "codex", "claude"] },
  { role: "service", prefer: ["antigravity", "codex", "claude"] },
  // Принимать — другому поставщику: взгляд со стороны
  { role: "review", prefer: ["codex", "claude", "antigravity"] },
];

/**
 * «Разделить обязанности»: разговор и правки — основная программа, разведка, сводки и приёмка — другие, резерв разговора и
 * правок — рабочие модели остальных. null — делить не между кем. Уровни мышления владельца остаются как были.
 */
export function splitRoles(s: RoleSettings, e: RoleEngines): RolePicks | null {
  const main = mainEngine(s, e);
  const others = e.on().filter((id) => id !== main);
  if (main === null || !others.length) return null;
  const out = autoRoles();
  for (const r of ROLES) out[r].effort = s.roles[r].effort;
  if (s.roles[SWITCH_ROLE].on) out[SWITCH_ROLE].on = s.roles[SWITCH_ROLE].on;
  for (const { role, prefer } of SPLIT) {
    const tier = ROLE_DEFS[role].tier;
    const rank = (id: string) => (prefer.includes(id) ? prefer.indexOf(id) : prefer.length);
    const id = [...others].sort((a, b) => rank(a) - rank(b)).find((x) => e.has(x, tier));
    if (id) out[role].model = e.ref(id, tier);
  }
  const spare = others.filter((id) => e.has(id, "mid"));
  out.lead.fallbacks = spare.filter((id) => e.leads(id)).map((id) => e.ref(id, "mid")).slice(0, FALLBACKS_MAX);
  out.work.fallbacks = spare.map((id) => e.ref(id, "mid")).slice(0, FALLBACKS_MAX);
  return out;
}

/** Id программы по имени модели без реестра: для разбора старого файла, когда реестра ещё нет. */
const prefixOf = (model: string): string | null => /^([a-z][a-z0-9-]{0,30})\//.exec(model)?.[1] ?? null;

/**
 * Разовый переезд файла настроек на роли: прежние модель Джарвиса, модель разведки, резервы и три уровня мышления.
 * Чистая функция над разобранным файлом. null — роли в файле уже есть. Прежние поля остаются в файле как были: после
 * отката прежний код найдёт свои.
 */
export function migrateRoles(raw: Record<string, unknown>, bareEngine: string): RoleSettings | null {
  if (raw.roles && typeof raw.roles === "object" && !Array.isArray(raw.roles)) return null;
  const switches = (raw.engines && typeof raw.engines === "object" ? raw.engines : {}) as Record<string, { on?: unknown } | undefined>;
  const bareOn = switches[bareEngine]?.on !== false;
  const isOn = (id: string) => (id === bareEngine ? bareOn : switches[id]?.on === true);
  const roles = autoRoles();
  // Ссылка, которую «авто» даст и так, — это «авто»; голое имя выключенной программы запускать всё равно не на чем
  const keep = (v: unknown, auto: string): string => {
    const m = cleanModel(v);
    return !m || (bareOn ? m === auto : prefixOf(m) === null) ? "" : m;
  };
  const jarvis = cleanModel(raw.jarvisModel);
  roles.lead.model = keep(jarvis, "tier:mid");
  // Прежний список резервов был один на вкладку: по нему шёл и разговор Джарвиса, и все его исполнители. Теперь резервы у каждой
  // роли свои, поэтому список достаётся всем, кто им пользовался: иначе с концом лимита Джарвис перешёл бы на резерв, а запуски — нет
  for (const id of ["lead", "work", "plan", "inspect", "review"] as const) roles[id].fallbacks = cleanFallbacks(raw.jarvisFallbacks);
  roles.inspect.model = keep(raw.inspectModel, "tier:low");
  roles.lead.effort = cleanEffort(raw.jarvisEffort);
  roles.work.effort = roles.plan.effort = cleanEffort(raw.workerEffort);
  roles.inspect.effort = cleanEffort(raw.inspectEffort);
  const own = prefixOf(jarvis);
  const main = bareOn ? bareEngine : own && isOn(own) ? own : (Object.keys(switches).find((id) => id !== bareEngine && isOn(id)) ?? "");
  return { mainEngine: main, roles };
}
