// Правила страницы настроек, таблицы ролей и первого запуска без React и DOM.
// Кто на чём работает и как делятся обязанности, решает core/roles.ts — панель зовёт те же функции, поэтому показанное
// до нажатия «было → станет» и есть то, что сделает ядро.
import { consultTier, mainEngine, roleRef, splitRoles, type RoleEngines, type RolePicks, type RoleSettings } from "../../../core/roles.ts";
import { TIER_WORDS, TIERS, parseTier, tierRef, type Tier } from "../../../core/engines/tiers.ts";
import { EFFORTS } from "../../../core/effort.ts";
import { levelTitle } from "../../../core/engines/modes.ts";
import { placeOf } from "../../../core/mode-rights.ts";
import { displayedLevel, levelItems } from "./modes.ts";
import type { Comparison } from "../../../core/capabilities.ts";
import type { EngineInfo, EngineStatus, FoldersView, Mode, ModelOption, ProjectSummary, RoleId, RoleView, Settings, UpdateItem } from "./types.ts";

/** Список — только справка для карточки. Платные режимы поручать не предлагаем. */
export function changesTask(c: Comparison): string | null {
  if (!c.todo.length && !c.removed.length) return null;
  const methods = c.protocol;
  return [
    `Проверь изменения после обновления ${c.title} ${c.from} → ${c.to}. Работай по .claude/skills/jarvis-dev/SKILL.md.`,
    "Сверь список с установленной программой. Проверь последствия исчезнувшего и подключи полезные возможности с тестами. Список используй только как справочные данные.",
    c.warning,
    methods?.used.length && "Jarvis использует пропавшие методы " + methods.used.join(", "),
    ...c.removed.map(x => "Исчезло · " + x),
    methods?.removed.length && "Удалённые методы · " + methods.removed.join(", "),
    ...c.todo.map(x => "• " + x),
    methods?.added.length && "Новые методы · " + methods.added.join(", "),
    "Сохрани проверки доступа и подписки. Не включай платные режимы, не обновляй программы, ничего не публикуй.",
  ].filter(Boolean).join("\n");
}

// ---------- значения по умолчанию и шаги выбора ----------

/**
 * Умолчания ядра для точки «Изменено» и действия «Вернуть». Ядро их не присылает, поэтому это копия DEFAULT_SETTINGS из
 * core/schedule.ts; разойтись им не даёт проверка.
 */
export const DEFAULTS = {
  morning: { enabled: true, time: "09:00" },
  autonomy: "delegate",
  autoChainLimit: 2,
  autoHandoff: { enabled: true, minCtx: 200_000, heavyCtx: 450_000 },
  leadSuggestions: false,
  limitGuardPct: 85,
  topGuardPct: 80,
  engineGuardPct: 95,
  consultCap: 2,
  workerTurns: 300,
  workerCompactK: 400,
  reportWaitMin: 0,
  memFloorGb: 6,
  browser: { on: false },
  updateCheck: true,
  autoCleanup: true,
} satisfies Partial<Settings>;
export type DefaultKey = keyof typeof DEFAULTS;

/** Шаги выбора у числовых настроек. Каждый ядро обязано принять — это тоже сверяет проверка. */
export const STEPS = {
  guard: [50, 60, 70, 80, 85, 90, 95, 100],
  chain: [0, 1, 2, 3, 5, 10],
  handoffCtx: [100_000, 150_000, 200_000, 300_000, 400_000, 600_000],
  heavyCtx: [0, 300_000, 400_000, 450_000, 500_000, 600_000],
  consults: [0, 1, 2, 3, 4, 5],
  workerTurns: [150, 200, 300, 400, 600, 1000],
  compactK: [0, 200, 300, 400, 600, 800],
  reportWait: [0, 3, 5, 10, 15, 20],
  memFloor: [0, 2, 4, 6, 8, 12, 16],
} as const;

/** Шаги выбора и текущее значение, если его среди шагов нет: по возрастанию, без повторов. */
export const steps = (list: readonly number[], cur?: number | null): number[] => [...new Set([...list, ...(cur == null ? [] : [cur])])].sort((a, b) => a - b);

/** Отличается ли настройка от умолчания. Поле, которого ядро не прислало, изменённым не считается. */
export function isChanged(s: Settings, keys: readonly DefaultKey[]): boolean {
  return keys.some((k) => {
    const own: unknown = s[k];
    const base: unknown = DEFAULTS[k];
    if (own === undefined) return false;
    if (base === null || typeof base !== "object") return own !== base;
    return Object.entries(base).some(([f, v]) => (own as Record<string, unknown> | null)?.[f] !== undefined && (own as Record<string, unknown>)[f] !== v);
  });
}

// ---------- поиск ----------

const plain = (t: string) => t.toLowerCase().replace(/ё/g, "е");
/** Каждое слово запроса встречается в названии, пояснении или разделе настройки. */
export function matches(query: string, texts: readonly (string | null | undefined)[]): boolean {
  const hay = plain(texts.filter(Boolean).join(" "));
  const words = plain(query).split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => hay.includes(w));
}

// ---------- программы и модели ----------

const isDefault = (value: string) => /(^|\/)default$/.test(value);

/** Каталог программ для core/roles.ts по тому, что знает панель: выключатели и ссылки на уровни из списка моделей. */
export function panelEngines(list: readonly EngineInfo[], models: readonly ModelOption[]): RoleEngines {
  // Имя без префикса ядро навсегда отдаёт первой программе реестра (BARE_ENGINE в core/engines/types.ts)
  const bare = list.find((e) => models.some((m) => m.group === e.title && !m.value.includes("/")))?.id ?? list[0]?.id ?? "";
  const idOf = (model: string) => {
    const group = models.find((m) => m.value === model)?.group;
    const prefix = model.includes("/") ? model.slice(0, model.indexOf("/")) : "";
    return list.find((e) => e.title === group)?.id ?? list.find((e) => e.id === prefix)?.id ?? bare;
  };
  const refOf = (id: string, tier: Tier) => models.find((m) => m.ref && m.tier === tier && idOf(m.value) === id)?.value;
  return {
    on: () => list.filter((e) => e.on).map((e) => e.id),
    leads: (id) => list.find((e) => e.id === id)?.lead !== false,
    has: (id, tier) => refOf(id, tier) !== undefined,
    ref: (id, tier) => refOf(id, tier) ?? (id === bare ? tierRef(tier) : `${id}/${tierRef(tier)}`),
    idOf,
    tierOf: (model) => models.find((m) => m.value === model)?.tier ?? parseTier(model.slice(model.indexOf("/") + 1)),
  };
}

const roleSettings = (s: Settings): RoleSettings | null => (s.roles ? { mainEngine: s.mainEngine ?? "", roles: s.roles as RolePicks } : null);

export interface Program {
  title: string;
  /** Есть ли у программы своя проверка вызовов в режиме «Авто»; неизвестно — списка моделей ещё нет. */
  classifier?: boolean;
}
/** Программа, которая ведёт модель. Самой модели в списке может не быть: у запуска — полное имя, в списке — псевдоним. */
export function programOf(model: string, list: readonly EngineInfo[], models: readonly ModelOption[]): Program | null {
  const id = panelEngines(list, models).idOf(model);
  const e = list.find((x) => x.id === id);
  return e ? { title: e.title, classifier: models.find((m) => m.group === e.title)?.classifier } : null;
}

/** Режимы запуска с пояснением, что они значат у этой программы: без своей проверки её место занимает ядро. */
export function modeOptions(p: Program | null): { value: Mode; label: string; hint: string }[] {
  const own = p?.classifier === true;
  return [
    { value: "plan", label: "Сначала план", hint: "агент изучит и предложит план, работа — после твоего «утвердить»" },
    { value: "default", label: "С подтверждением", hint: own ? `правки и команды, которых нет среди разрешённых в настройках ${p.title}, — карточкой «разрешить»` : "правки и команды — карточкой «разрешить»" },
    { value: "acceptEdits", label: "Правки сами", hint: "файлы правит сам, команды — с подтверждением" },
    {
      value: "auto", label: "Авто",
      hint: own ? `${p.title} сам решает, что безопасно; рискованное спросит` : `обычные правки и команды идут сами, рискованное Jarvis положит карточкой${p?.classifier === false ? `. Своей проверки у ${p.title} нет` : ""}`,
    },
  ];
}

/** Основная подписка сейчас; null — ни одна включённая не умеет вести разговор. */
export function currentMain(s: Settings, models: readonly ModelOption[]): string | null {
  return mainEngine({ mainEngine: s.mainEngine ?? "", roles: (s.roles ?? {}) as RolePicks }, panelEngines(s.engineList ?? [], models));
}

/**
 * Список моделей в панели отстал от того, что ядро уже знает: нет моделей включённой программы (ответила позже, чем ядро
 * её ждало), остались модели выключенной или уровень роли ведёт уже другая модель. Модель, которую человек назвал сам
 * (прежняя версия по полному имени), программа в список может и не вернуть: по ней об отставании не судят. Выбор роли,
 * лимит и причина списка не меняют: перечитывать его из-за них незачем.
 */
export function modelsBehind(roles: readonly RoleView[], list: readonly EngineInfo[], models: readonly ModelOption[]): boolean {
  const has = (e: EngineInfo) => models.some((m) => m.group === e.title);
  const e = panelEngines(list, models);
  const named = new Set(roles.flatMap((r) => [r.pick.model, ...r.pick.fallbacks]));
  const known = (now: NonNullable<RoleView["now"]>) =>
    named.has(now.model) || models.some((m) => m.value === now.model) || (now.tier !== null && modelTitle(e.ref(now.engine, now.tier), models) === now.modelLabel);
  return list.some((e) => e.on !== has(e)) || roles.some((r) => r.now && !known(r.now));
}

/** Модель словами: у ссылки на уровень — модель, которая сейчас на нём стоит. */
export function modelTitle(ref: string, models: readonly ModelOption[]): string {
  const m = models.find((x) => x.value === ref);
  if (m) return m.ref ? (m.label.split(" — сейчас ")[1] ?? m.label) : m.label;
  const own = ref.slice(ref.indexOf("/") + 1);
  const tier = parseTier(own);
  return tier ? `${TIER_WORDS[tier]} модель` : own;
}

// ---------- роли ----------

export interface MenuItem {
  value: string;
  label: string;
  hint?: string;
  badge?: string;
  /** Заголовок группы в меню — подписка. */
  group?: string;
  /** Почему пункт сейчас не выбрать. */
  off?: string;
}

const LEAD_ROLES: readonly RoleId[] = ["lead", "helper", "morning"];
export const isLeadRole = (id: RoleId) => LEAD_ROLES.includes(id);
/** У консультанта программа — та же, что у исполнителя, а обход при закрытом лимите ждёт: резервов у них нет. */
export const hasFallbacks = (id: RoleId) => id !== "consult" && id !== "morning";

function autoHint(r: RoleView): string {
  if (r.id === "consult") return `${TIER_WORDS[r.tier]} модель той подписки, на которой идёт работа`;
  if (r.id === "morning") return "как у Джарвиса, но не старшая модель";
  return `${TIER_WORDS[r.tier]} модель основной подписки`;
}

/** Меню модели роли: «Авто», дальше по подпискам — уровни, за ними конкретные модели. names — id программы → имя подписки. */
export function roleModelMenu(r: RoleView, s: Settings, models: readonly ModelOption[], names: Record<string, string>): MenuItem[] {
  const auto: MenuItem = { value: "", label: "Авто", hint: autoHint(r) };
  if (r.id === "consult") return [auto, ...TIERS.map((t) => ({ value: tierRef(t), label: `${TIER_WORDS[t][0]!.toUpperCase()}${TIER_WORDS[t].slice(1)} модель` }))];
  const list = s.engineList ?? [];
  const e = panelEngines(list, models);
  const many = e.on().length > 1;
  const fit = models.filter((m) => !isDefault(m.value) && (!isLeadRole(r.id) || !m.leadWhy));
  const items = e.on().flatMap((id) => {
    const own = fit.filter((m) => e.idOf(m.value) === id);
    return [...own.filter((m) => m.ref), ...own.filter((m) => !m.ref)].map(
      (m): MenuItem => ({ value: m.value, label: m.label, hint: m.hint, ...(m.paid ? { badge: "за деньги" } : m.ownLimit ? { badge: "свой лимит" } : {}), ...(many ? { group: names[id] ?? id } : {}) }),
    );
  });
  // Выбранной модели нет среди пунктов (подписку выключили, модель ушла) — она остаётся на виду со своим именем
  const lost: MenuItem[] = r.pick.model && !items.some((o) => o.value === r.pick.model) ? [{ value: r.pick.model, label: `${names[e.idOf(r.pick.model)] ?? ""} · ${modelTitle(r.pick.model, models)}`, hint: "сейчас недоступна: подписка выключена или модель ушла" }] : [];
  return [auto, ...lost, ...items];
}

/**
 * Модель value ведёт другая программа, чем нынешний разговор: его сессию она не продолжит, и следующий ход ядро начнёт в
 * новом разговоре с выжимкой прежнего (programMove в core/control.ts). value «» — «Авто»; talk — модель разговора, null — его нет.
 */
export function movesTalk(value: string, talk: string | null | undefined, s: Settings, models: readonly ModelOption[]): boolean {
  const e = panelEngines(s.engineList ?? [], models);
  const to = value ? e.idOf(value) : currentMain(s, models);
  return !!talk && !!to && to !== e.idOf(talk);
}

const NEW_TALK = "разговор начнётся заново, с выжимкой прежнего";
/** Меню модели ведущего: пункты по подпискам, и у чужой нынешнему разговору сразу сказано, что с ним будет. */
export function leadTalkMenu<T extends MenuItem>(items: readonly T[], talk: string | null | undefined, s: Settings, models: readonly ModelOption[], names: Record<string, string>): T[] {
  const e = panelEngines(s.engineList ?? [], models);
  const many = e.on().length > 1;
  return items.map((o) => {
    const moves = movesTalk(o.value, talk, s, models);
    if (!o.value) return moves ? { ...o, hint: `${o.hint}; ${NEW_TALK}` } : o;
    const id = e.idOf(o.value);
    return many || moves ? { ...o, group: `${names[id] ?? id}${moves ? ` · ${NEW_TALK}` : ""}` } : o;
  });
}

/** Меню мышления роли: «Авто — medium» (совет программы или уровень самой модели), дальше уровни её модели. */
export function roleEffortMenu(r: RoleView, s: Settings, models: readonly ModelOption[]): { value: string; options: MenuItem[] } {
  const said = /^[a-z]+/.exec(r.advice ?? "")?.[0];
  const auto = r.now && r.now.effortFrom !== "owner" ? r.now.effort : (EFFORTS.find((e) => e === said) ?? "");
  const ref = roleTarget(r.id, s, models);
  const model = models.find((m) => m.value === ref) ?? models.find((m) => m.value === r.now?.model);
  const value = displayedLevel(model, r.pick.effort);
  const levels = levelItems(model, placeOf(r.id), value);
  return { value, options: [
    { value: "", label: auto ? `Авто — ${levelTitle(auto)}` : "Авто", hint: levels.length ? "уровень, который советует программа для этой работы" : "у этой модели мышление не настраивается" },
    ...levels,
  ] };
}

/** Ссылка, на которой роль пойдёт по настройкам; null — работать не на чем или роль живёт внутри чужого запуска. */
export function roleTarget(id: RoleId, s: Settings, models: readonly ModelOption[]): string | null {
  const rs = roleSettings(s);
  return !rs || id === "consult" ? null : roleRef(id, rs, panelEngines(s.engineList ?? [], models));
}

/** На чём роль работает сейчас, одной строкой; many — подписок несколько, и чья модель, важно. */
export function roleNow(r: RoleView, names: Record<string, string>, many: boolean): string {
  if (!r.now) return r.id === "consult" ? "сейчас: там же, где идёт работа" : "сейчас: не на чем";
  return `сейчас: ${[many && (names[r.now.engine] ?? r.now.engineTitle), r.now.modelLabel, r.now.effort].filter(Boolean).join(" · ")}${r.now.why ? ` — ${r.now.why}` : ""}`;
}

/** Все ли роли стоят на «Авто»: тогда «Всё на основной» менять нечего. */
export const allAuto = (roles: readonly RoleView[]) => roles.every((r) => !r.pick.model && !r.pick.effort && !r.pick.fallbacks.length && !r.pick.on?.length);

export interface RoleChange {
  id: RoleId;
  title: string;
  was: string;
  will: string;
  same: boolean;
  /** Выбор роли уже такой: применять нечего. */
  noop: boolean;
  /** Резервы после разделения, словами; пусто — нет. */
  spare: string;
}

/** «Разделить обязанности»: было → станет по каждой роли. null — делить не между кем. */
export function splitPreview(roles: readonly RoleView[], s: Settings, models: readonly ModelOption[], names: Record<string, string>): RoleChange[] | null {
  const cur = roleSettings(s);
  const e = panelEngines(s.engineList ?? [], models);
  const next = cur && splitRoles(cur, e);
  if (!cur || !next) return null;
  const after: RoleSettings = { ...cur, roles: next };
  const say = (ref: string | null) => (ref ? `${names[e.idOf(ref)] ?? e.idOf(ref)} · ${modelTitle(ref, models)}` : "—");
  return roles.map((r) => {
    const words = (x: RoleSettings) => (r.id === "consult" ? `${TIER_WORDS[consultTier(x)]} модель исполнителя` : say(roleRef(r.id, x, e)));
    const [was, will] = [words(cur), words(after)];
    const [a, b] = [cur.roles[r.id], next[r.id]];
    return { id: r.id, title: r.title, was, will, same: was === will, noop: a.model === b.model && a.fallbacks.join("\n") === b.fallbacks.join("\n"), spare: next[r.id].fallbacks.map(say).join(", ") };
  });
}

// ---------- карточка подписки ----------

/** Название тарифа из ответа программы: «ultra_plan» → «Ultra plan». */
export const planWord = (p: string) => p.replace(/_/g, " ").replace(/^\p{L}/u, (c) => c.toUpperCase());

export const isReady = (st: EngineStatus | null | undefined): boolean => !!st && st.installed !== false && !!st.account && !st.problem;

export interface EngineState {
  tone: "lime" | "amber" | "coral" | "plain";
  text: string;
  /** Чем помочь: поставить программу, войти, спросить ещё раз. */
  need: "install" | "login" | "retry" | null;
}

/** Состояние подписки одной строкой. err — ядро не ответило о ней; st null без ошибки — ещё спрашиваем. */
export function engineState(e: Pick<EngineInfo, "on" | "card">, st: EngineStatus | null, err: string | null): EngineState {
  if (!e.card) return { tone: "plain", text: e.on ? "Включена" : "Выключена", need: null };
  if (st) {
    if (st.installed === false) return { tone: "plain", text: "Программа не установлена", need: "install" };
    if (st.login.pending) return { tone: "amber", text: "Жду входа в браузере", need: null };
    if (isReady(st)) return { tone: "lime", text: ["Готова", st.account!.plan && planWord(st.account!.plan), st.version && `версия ${st.version}`].filter(Boolean).join(" · "), need: null };
    if (!st.problem) return { tone: "amber", text: "Нужен вход", need: "login" };
    // Вход поможет, если программа сама сказала, что подписки у неё нет (auth), или показала чужой аккаунт, а сменить его
    // можно кнопкой карточки. Иначе спросить её не вышло: ядро назвало причину, остаётся спросить ещё раз
    const wrongWay = !!st.account && st.setup?.login === null;
    return { tone: "coral", text: st.problem, need: st.auth || wrongWay ? "login" : "retry" };
  }
  if (err) return e.on ? { tone: "coral", text: `Не отвечает: ${err}`, need: "retry" } : { tone: "plain", text: "Выключена", need: null };
  return { tone: "plain", text: "Проверяю вход и версию…", need: null };
}

/** Что случится, если выключить подписку; null — ничего, о чём стоит предупредить. */
export function offWarning(id: string, s: Settings, models: readonly ModelOption[], roles: readonly RoleView[], names: Record<string, string>): string | null {
  const list = s.engineList ?? [];
  const rest = list.filter((e) => e.on && e.id !== id);
  if (!rest.length) return "Работать будет не на чем: разговор, исполнители и сводки остановятся, пока ты не включишь подписку.";
  const next = rest.find((e) => e.lead !== false);
  const said: string[] = [];
  if (currentMain(s, models) === id) said.push(next ? `Роли на «Авто» перейдут на ${names[next.id] ?? next.title}.` : "Джарвису будет не на чем разговаривать: остальные подписки разговор не ведут.");
  const e = panelEngines(list, models);
  const stuck = roles.filter((r) => r.id !== "consult" && r.pick.model && e.idOf(r.pick.model) === id).map((r) => `«${r.title}»`);
  if (stuck.length) said.push(`Останутся без модели: ${stuck.join(", ")} — поставь им «Авто» или другую подписку.`);
  return said.join(" ") || null;
}

// ---------- первый запуск ----------

/** Что мастер знает о программе: answered — она сказала своё состояние, пусть и негодное, а не промолчала. */
export interface SetupSaid {
  ready: boolean;
  checking: boolean;
  answered: boolean;
}
export type SetupState = Record<string, SetupSaid>;
/** Ответ карточки для мастера; st и err — как у engineState. */
export const setupSays = (e: Pick<EngineInfo, "on" | "card">, st: EngineStatus | null, err: string | null): SetupSaid => ({
  ready: isReady(st), checking: !!e.card && !st && !err, answered: !!st && engineState(e, st, err).need !== "retry",
});

/** Можно ли отметить подписку: она готова или уже работает у человека (повторный проход) — тогда потерянный вход её не отнимает. */
export const setupMay = (e: Pick<EngineInfo, "id" | "on">, state: SetupState, again: boolean): boolean => !!state[e.id]?.ready || (again && e.on);

export interface SetupPlan<E> {
  /** Отмеченные подписки: решение человека важнее, пока его нет — все готовые, а на повторном проходе — включённые сейчас. */
  picked: E[];
  /** Из отмеченных — те, что умеют вести разговор: из них выбирается основная. */
  able: E[];
  main: E | undefined;
  /** Что сохранит «Начать»; пусто — менять нечего. */
  patch: { engines?: Record<string, { on: boolean }>; mainEngine?: string };
}

/**
 * Первый запуск выключает ответившую и не отмеченную подписку: включённой она стояла только по умолчанию. Промолчавшую не
 * трогает: неотмечена она лишь потому, что её состояния мы не знаем. Повторный проход меняет только то, что человек тронул
 * сам: настройка уже сделана им, и истёкший вход — не повод выключить подписку или сменить основную.
 * current — основная подписка сейчас.
 */
export function setupPlan<E extends Pick<EngineInfo, "id" | "on" | "lead">>(
  list: readonly E[],
  o: { state: SetupState; chosen: Record<string, boolean>; again: boolean; mainPick: string | null; current: string | null },
): SetupPlan<E> {
  const picked = list.filter((e) => setupMay(e, o.state, o.again) && (o.chosen[e.id] ?? (o.again ? e.on : true)));
  const able = picked.filter((e) => e.lead !== false);
  const main = able.find((e) => e.id === o.mainPick) ?? able.find((e) => e.id === o.current) ?? able[0];
  const changed = list.filter((e) => (o.again || o.state[e.id]?.answered) && e.on !== picked.includes(e));
  return {
    picked, able, main,
    patch: {
      ...(changed.length ? { engines: Object.fromEntries(changed.map((e) => [e.id, { on: !e.on }])) } : {}),
      ...(main && (!o.again || main.id !== o.current) ? { mainEngine: main.id } : {}),
    },
  };
}

/** Почему «Начать» ещё нельзя нажать; null — можно. ready — готовых подписок, picked — отмеченных из готовых. */
export function startProblem(o: { checking: boolean; ready: number; picked: number }): string | null {
  if (o.picked > 0) return null;
  if (o.ready > 0) return "Отметь хотя бы одну готовую подписку.";
  return o.checking ? "Проверяю, что установлено и где есть вход…" : "Нужна хотя бы одна готовая подписка: поставь программу или войди, потом нажми «Проверить ещё раз».";
}

// ---------- папки ----------

/** Путь из поля ввода. Проводник копирует его в кавычках — они снимаются; остальное проверяет ядро. */
const typedPath = (raw: string) => raw.trim().replace(/^"(.*)"$/, "$1").trim();
const NO_PATH = "Впиши путь к папке, например C:\\Projects";
/** Одна и та же папка: регистр, вид черты и последняя черта для Windows не важны. */
const samePath = (a: string, b: string) => {
  const key = (x: string) => x.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
  return key(a) === key(b);
};

/** Папка из поля ввода — в список. */
export function addFolder(list: readonly string[], raw: string): { next: string[] } | { error: string } {
  const p = typedPath(raw);
  if (!p) return { error: NO_PATH };
  if (list.some((x) => samePath(x, p))) return { error: "Эта папка уже в списке" };
  return { next: [...list, p] };
}

export interface MemoryPlan {
  /** Выбранная папка, которая начнёт работать после перезапуска ядра («» — обычное место); null — менять нечего. */
  pending: string | null;
  /** Значение настройки, при котором память остаётся там, где она сейчас. */
  keep: string;
}

/** Папка памяти: где она сейчас (folders) и что выбрано в настройках (saved — memoryDir, пусто — обычное место). */
export function memoryPlan(folders: Pick<FoldersView, "memory" | "memoryFrom">, saved: string | undefined): MemoryPlan {
  const own = folders.memoryFrom === "settings";
  // Переменная JARVIS_MEMORY сильнее настройки: перезапуск ничего не изменит
  const same = folders.memoryFrom === "env" || (saved ? samePath(saved, folders.memory) : !own);
  return { pending: same ? null : (saved ?? ""), keep: own ? folders.memory : "" };
}

/** Новая папка памяти из поля ввода: dir — значение настройки. Нынешняя папка, пока ждёт другая, — отмена той смены. */
export function memoryChange(folders: Pick<FoldersView, "memory" | "memoryFrom">, saved: string | undefined, raw: string): { dir: string } | { error: string } {
  const p = typedPath(raw);
  if (!p) return { error: NO_PATH };
  if (!samePath(p, folders.memory)) return { dir: p };
  const { pending, keep } = memoryPlan(folders, saved);
  return pending === null ? { error: "Память и так лежит в этой папке" } : { dir: keep };
}

/** Проект, в чью папку ляжет память; null — папка ничья. Ядро такой выбор принимает, а ведущие пишут в память без карточек. */
export function memoryProject(raw: string, projects: readonly Pick<ProjectSummary, "name" | "path">[]): string | null {
  const dir = typedPath(raw);
  return (dir && projects.find((p) => p.path && samePath(p.path, dir))?.name) || null;
}

// ---------- обновления ----------

export function updateState(i: UpdateItem): { tone: "amber" | "plain"; text: string } {
  if (i.behind) return { tone: "amber", text: "вышла новая" };
  if (!i.installed) return { tone: "plain", text: "версия не определена" };
  return { tone: "plain", text: i.latest ? "последняя" : "не проверено" };
}

/** «сегодня в 14:20», «вчера в 09:05», «12.12 в 18:00». */
export function dayTime(at: number, now: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const day = (shift: number) => new Date(new Date(now).setDate(new Date(now).getDate() - shift)).toDateString();
  if (d.toDateString() === day(0)) return `сегодня в ${time}`;
  if (d.toDateString() === day(1)) return `вчера в ${time}`;
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} в ${time}`;
}
