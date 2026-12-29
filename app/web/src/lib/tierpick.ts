// Быстрый выбор модели по уровню и программе (ui/ModelPick.tsx) и с чего начинает окно запуска или помощника: чистые
// функции над списком моделей и ролями ядра, без React. Уровень и программа —
// поля ref, tier и group ссылок из /api/models.
import type { LeadView, Mode, ModelOption, RolePick, RoleView, Settings } from "./types.ts";
import { modelName } from "./format.ts";
import { displayedLevel, longLevel } from "./modes.ts";

const ORDER = ["mid", "low", "top"] as const;
export const progOf = (m: ModelOption) => m.group ?? "";

/**
 * Запасной список, пока ядро не прислало свой: только уровни, без имён моделей — какая модель на уровне, знает ядро
 * (реестр движка). Подписи «сейчас …» и значки придут с /api/models.
 */
export const MODEL_OPTIONS: readonly ModelOption[] = [
  { value: "tier:mid", label: "Рабочая", hint: "ведёт всю работу: Джарвис, помощники, исполнители", tier: "mid", ref: true },
  { value: "tier:low", label: "Лёгкая", hint: "разведка и служебные вызовы", tier: "low", ref: true },
  { value: "tier:top", label: "Старшая", hint: "консультант, план трудного и приёмка крупного; дорогой лимит", tier: "top", ref: true },
  { value: "default", label: "По умолчанию", hint: "модель, которую программа берёт сама" },
];

/**
 * Список прислало ядро: у каждой его строки названа программа, у запасного списка программ нет. По запасному нельзя ни
 * судить, жива ли модель роли, ни выбирать: голая ссылка «tier:mid» в нём — первая программа реестра, а не та, что у роли.
 */
export const listed = (models: readonly ModelOption[]) => models.some((m) => m.group);

/**
 * Сохранённая модель, которой в списке нет, — пунктом меню и словами, а не служебным id. Недоступной названа только та, про
 * которую это известно: ссылки на уровни и модели с именем программы ядро отдаёт все. Списка ещё нет или это полное имя
 * модели первой программы (она примет и то, чего нет в её списке) — без приговора.
 */
export function goneOption(models: readonly ModelOption[], value: string): { value: string; label: string; hint: string } {
  const label = value === "default" ? "По умолчанию" : modelName(value);
  const gone = /(^tier:|\/)/.test(value);
  return listed(models) ? { value, label: gone ? `${label} — сейчас недоступна` : label, hint: "нет в списке моделей: программа выключена или модель ушла" } : { value, label, hint: "" };
}

/** Ссылки на уровни, программы в порядке ядра и уровни в порядке «рабочая, лёгкая, старшая». */
export function tierRefs(models: readonly ModelOption[]) {
  const refs = models.filter((m) => m.ref && m.tier);
  return { refs, programs: [...new Set(refs.map(progOf))], tiers: ORDER.filter((t) => refs.some((m) => m.tier === t)) };
}

/** Что горит: уровень и программа выбранной ссылки; модель из полного меню — ничего. */
export function tierState(models: readonly ModelOption[], value: string): { tier: string; program: string } {
  const cur = tierRefs(models).refs.find((m) => m.value === value);
  return cur ? { tier: cur.tier ?? "", program: progOf(cur) } : { tier: "", program: "" };
}

/** Кнопка уровня: тот же уровень в выбранной программе, у неё его нет (или выбрана не ссылка) — первая программа с ним. */
export function pickTier(models: readonly ModelOption[], value: string, tier: string): string | null {
  const { refs, programs } = tierRefs(models);
  const prog = tierState(models, value).program || programs[0];
  return (refs.find((m) => progOf(m) === prog && m.tier === tier) ?? refs.find((m) => m.tier === tier))?.value ?? null;
}

/** Кнопка программы: уровень сохраняется, если он у неё есть, иначе — её первый уровень в порядке «рабочая, лёгкая, старшая». */
export function pickProgram(models: readonly ModelOption[], value: string, program: string): string | null {
  const { refs } = tierRefs(models);
  const tier = tierState(models, value).tier;
  const own = refs.filter((m) => progOf(m) === program);
  return (own.find((m) => m.tier === tier) ?? ORDER.map((t) => own.find((m) => m.tier === t)).find(Boolean))?.value ?? null;
}

/**
 * Рабочий уровень основной программы: с него начинает всё, чему роль ничего не назначила. main — её название
 * (EngineInfo.title); не названа, выключена или не ведёт разговор — первая программа, которая ведёт, потом любая. Списка
 * от ядра ещё нет — пусто: какая программа основная, по запасному списку не узнать.
 */
export function mainRef(models: readonly ModelOption[], main = ""): string {
  if (!listed(models)) return "";
  const mids = models.filter((m) => m.ref && m.tier === "mid");
  return (mids.find((m) => main && progOf(m) === main) ?? mids.find((m) => !m.leadWhy) ?? mids[0] ?? models[0])?.value ?? "";
}

/**
 * С чего начинает окно: модель, мышление и резервы роли. from — откуда взято, строкой под выбором; пусто — роли неизвестны.
 * swapped — модель не роли: у её программы нет режима плана (planStart).
 */
export interface RoleStart {
  model: string;
  effort: string;
  fallbacks: string[];
  from: string;
  swapped?: true;
}

/**
 * Начальный выбор по роли ядра. Модель роли называется ссылкой на уровень, если ссылка есть: тогда горит кнопка уровня,
 * а запуск переживёт смену модели этого уровня. Роль стоит на модели, которой в списке нет (программу выключили), — рабочий
 * уровень основной программы, и строка говорит об этом. Роли нет вовсе (ядро их не прислало) — тот же рабочий уровень молча.
 * Нет списка моделей — нет и выбора: про роль говорить рано.
 */
export function roleStart(models: readonly ModelOption[], role: RoleView | undefined, main = ""): RoleStart {
  if (!role || !listed(models)) return { model: mainRef(models, main), effort: "", fallbacks: [], from: "" };
  const { pick, now } = role;
  const byTier = now && models.find((m) => m.ref && m.tier === now.tier && progOf(m) === now.engineTitle);
  const found = (pick.model && models.find((m) => m.value === pick.model)) || byTier || (now && models.find((m) => m.value === now.model));
  const own = !!(pick.model || pick.effort);
  return {
    model: found ? found.value : mainRef(models, main),
    // «Авто» мышления — уровень, на котором роль работает сейчас: показать его честнее, чем «по умолчанию»
    effort: pick.effort || (found ? (now?.effort ?? "") : ""),
    fallbacks: [...pick.fallbacks],
    from: found ? `Из роли «${role.title}» · ${own ? "твой выбор" : "авто"}` : `Модель роли «${role.title}» сейчас недоступна — взята рабочая`,
  };
}

/** Есть ли у модели режим плана с утверждением. Про модель не из списка не знаем: откажет ядро. */
const plans = (models: readonly ModelOption[], value: string) => models.find((m) => m.value === value)?.plan !== false;

/**
 * Начало режима «Сначала план». Роль «План» может стоять на программе без такого режима: её планировщик отдаёт план текстом,
 * а утвердить его и продолжить в той же сессии нельзя. Тогда — рабочий уровень программы, которая это умеет, и слова об этом;
 * уровень мышления остаётся, только если его назвал владелец: совет был для другой программы. Не умеет ни одна — как у роли.
 */
export function planStart(models: readonly ModelOption[], role: RoleView | undefined, main = ""): RoleStart {
  const start = roleStart(models, role, main);
  const other = plans(models, start.model) ? "" : mainRef(models.filter((m) => m.plan !== false), main);
  if (!other) return start;
  const prog = (v: string) => progOf(models.find((m) => m.value === v)!);
  return { ...start, model: other, effort: role?.pick.effort ?? "", from: `Режима «Сначала план» у ${prog(start.model)} нет — взята рабочая модель ${prog(other)}`, swapped: true };
}

/** Что владелец поменял в окне сам: остальное держится роли и меняется вместе с ней. */
export interface OwnPick {
  model?: string;
  effort?: string;
  fallbacks?: string[];
}

/**
 * Выбор окна сейчас: своё поверх роли. Модель, ушедшая из списка (программу выключили при открытом окне), возвращается к
 * роли; уровень, которого у модели нет, — «по умолчанию», а не заведомый отказ ядра; выбор не стоит в своих же резервах,
 * а резерв роли на выключенной программе не берётся: ядро отказало бы всему запуску.
 */
export function pickNow(models: readonly ModelOption[], start: RoleStart, own: OwnPick): Required<OwnPick> {
  const find = (v: string) => models.find((m) => m.value === v);
  const model = own.model && find(own.model) ? own.model : start.model;
  const effort = displayedLevel(find(model), own.effort ?? start.effort);
  return {
    model,
    effort: longLevel(find(model), effort) ? effort : effort && (find(model)?.efforts?.includes(effort) ?? true) ? effort : "",
    fallbacks: (own.fallbacks ?? start.fallbacks.filter(find)).filter((f) => f !== model),
  };
}

/**
 * Режим, модель, мышление и резервы окна «Новая сессия». Режим выбирает роль, а роль — модель, поэтому годность плана судится
 * по модели, которая пойдёт именно в нём, а не по стоящей сейчас: иначе при ролях на разных программах план не включить или
 * не вернуть. asked — режим, который назвал владелец; не назван (null) — план, если его ведёт программа самой роли, иначе
 * работа с подтверждением: на чужую программу окно само не уходит. plan — предлагать ли план; нет его только у модели,
 * выбранной в окне, или когда режима плана нет ни у одной программы. Выбор asked не теряется: с годной моделью он вернётся.
 */
export function sessionPick(models: readonly ModelOption[], starts: { plan: RoleStart; work: RoleStart }, own: OwnPick, asked: Mode | null) {
  const planned = pickNow(models, starts.plan, own);
  const plan = plans(models, planned.model);
  const want: Mode = asked ?? (starts.plan.swapped ? "default" : "plan");
  const mode: Mode = want === "plan" && !plan ? "default" : want;
  return mode === "plan" ? { mode, plan, start: starts.plan, ...planned } : { mode, plan, start: starts.work, ...pickNow(models, starts.work, own) };
}

/**
 * Что выбрано у ведущего. У Джарвиса — его роль: из снимка, а без снимка — из настроек (settings); ролей ядро не прислало
 * вовсе — прежние поля тех же настроек. У помощника нет ни того, ни другого: его выбор в профиле. Пустой уровень роли — её «по умолчанию», а не повод смотреть в настройки.
 */
export function leadPick(
  lead: Pick<LeadView, "model" | "effort" | "fallbacks"> | null | undefined,
  role: RolePick | undefined,
  settings: Partial<Pick<Settings, "roles" | "jarvisModel" | "jarvisEffort" | "jarvisFallbacks">> | undefined,
): { model: string; effort: string; fallbacks: string[] | undefined } {
  const own = role ?? settings?.roles?.lead ?? { model: settings?.jarvisModel, effort: settings?.jarvisEffort, fallbacks: settings?.jarvisFallbacks };
  return { model: own.model || lead?.model || "default", effort: own.effort ?? lead?.effort ?? "", fallbacks: own.fallbacks ?? lead?.fallbacks };
}
