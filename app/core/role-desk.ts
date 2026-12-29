// Роли в работе: на чём ядро запускает каждую и что владелец о ней сохранил. Control, инструменты ведущего и правка
// настроек берут модель, мышление и резервы только здесь; сами правила «авто» — чистые функции core/roles.ts, программы
// и модели — каталог (core/models.ts).
import { isDeepStrictEqual } from "node:util";
import type { SettingsPatch } from "./contract.ts";
import { EFFORTS, validEffort, type Effort } from "./effort.ts";
import { TIER_WORDS, parseTier, tierRaise, tierRank, tierRef, type Tier } from "./engines/tiers.ts";
import type { Engine, EngineAsk, Engines } from "./engines/types.ts";
import { RUN_SWITCHES, cleanSwitches } from "./engines/modes.ts";
import { fail } from "./errors.ts";
import { placeOf } from "./mode-rights.ts";
import type { ModelCatalog } from "./models.ts";
import { FALLBACKS_MAX, NO_ENGINE, ROLES, ROLE_DEFS, SWITCH_ROLE, autoRoles, consultTier, isRole, mainEngine, nearestTier, roleRef, splitRoles, type RoleId, type RolePick } from "./roles.ts";
import { route, type Decision, type RouteFacts } from "./route.ts";
import type { WorkerRole } from "./run-types.ts";
import type { Settings } from "./schedule.ts";

export interface RoleHost {
  settings(): Settings;
  /** Лимит программы этой модели не ниже её порога, словами («недельный лимит 85 %»); null — запас есть. */
  over(model: string): string | null;
  /** Чего роль ждёт на этой модели — сброса лимита или спада до порога, — словами владельцу; null — не ждёт. */
  held(role: RoleId, model: string): string | null;
  /** Факты маршрута: что с моделями и программами сейчас. problem — почему модель не годится роли. */
  facts(problem: (model: string) => string | null): RouteFacts;
  /** Ответить так, будто настройки уже такие: правка проверяется до записи, а выключатели программ читаются из настроек. */
  under<T>(s: Settings, fn: () => T): T;
}

/** Роли, которыми запускают исполнителя. */
const WORK_ROLES = ["work", "plan", "inspect", "review"] as const satisfies readonly WorkerRole[];

/** На чём роль работает сейчас: для панели и текстов ведущему. */
export interface RoleNow {
  engine: string;
  engineTitle: string;
  model: string;
  modelLabel: string;
  tier: Tier | null;
  effort: Effort | "";
  /** Откуда уровень мышления: выбор владельца, совет программы или сама модель (уровень не передаётся). */
  effortFrom: "owner" | "advice" | "model";
  /** Почему модель не та, что стоит у роли: лимит у порога или выбор закрыт, и идёт резерв. Пусто — та самая. */
  why: string;
}

/** Роль, как её показывает панель: выбор владельца, на чём она работает сейчас и что ей мешает. */
export interface RoleView {
  id: RoleId;
  title: string;
  about: string;
  /** Уровень, который даёт «авто». */
  tier: Tier;
  pick: RolePick;
  /** null — работать сейчас не на чем. */
  now: RoleNow | null;
  /** Почему роль сейчас не сможет работать, словами владельцу. */
  problem: string | null;
  /** Совет программы по мышлению: «medium — …». */
  advice: string | null;
}

/** Роль, чья модель идёт сама по себе; консультант работает внутри чужого запуска и программу не выбирает. */
export type LaunchRole = Exclude<RoleId, "consult">;

/** Роль запуска исполнителя. Ручная сессия владельца роли не имеет: её выбирает режим. */
export const jobOf = (role: WorkerRole | null | undefined, mode: string): WorkerRole => role ?? (mode === "plan" ? "plan" : "work");

/**
 * Роли из запроса self_config: поле roles и прежние имена параметров — их знают правила Джарвиса. По этому же разбору
 * судит карточка (raises). Берутся только модель и мышление: резервы, основную подписку и набор ролей меняет владелец.
 */
export function selfRoles(a: Record<string, unknown>): NonNullable<SettingsPatch["roles"]> {
  const out: NonNullable<SettingsPatch["roles"]> = {};
  const put = (id: RoleId, key: "model" | "effort", v: unknown) => {
    if (v !== undefined) out[id] = { ...out[id], [key]: key === "effort" && v === "default" ? "" : v };
  };
  put("lead", "model", a.jarvisModel);
  put("inspect", "model", a.inspectModel);
  put("lead", "effort", a.jarvisEffort);
  put("work", "effort", a.workerEffort);
  put("plan", "effort", a.workerEffort);
  put("inspect", "effort", a.inspectEffort);
  const named = (a.roles && typeof a.roles === "object" ? a.roles : {}) as Partial<Record<RoleId, Record<string, unknown> | null>>;
  for (const id of ROLES) {
    put(id, "model", named[id]?.model);
    put(id, "effort", named[id]?.effort);
  }
  return out;
}

export class RoleDesk {
  private readonly engines: Engines;
  private readonly catalog: ModelCatalog;
  private readonly h: RoleHost;

  constructor(engines: Engines, catalog: ModelCatalog, host: RoleHost) {
    this.engines = engines;
    this.catalog = catalog;
    this.h = host;
  }

  // ---------- на чём идёт роль ----------

  pick(role: RoleId): RolePick {
    return this.h.settings().roles[role];
  }

  /** Основная программа сейчас; null — ни одна включённая не ведёт разговор. */
  main(): string | null {
    return mainEngine(this.h.settings(), this.catalog);
  }

  /** Ссылка или имя модели роли, как их понимает реестр; null — работать не на чем. */
  ref(role: LaunchRole): string | null {
    return roleRef(role, this.h.settings(), this.catalog);
  }

  /** Ссылка роли для запуска; работать не на чем — отказ словами. */
  need(role: LaunchRole): string {
    const ref = this.ref(role);
    if (ref === null) throw fail(NO_ENGINE);
    return ref;
  }

  /** Выбор и резервы роли по порядку; пусто — работать не на чем. */
  refs(role: LaunchRole): string[] {
    const ref = this.ref(role);
    return ref === null ? [] : [ref, ...this.pick(role).fallbacks];
  }

  /** Включённые программы, которым владелец отдал работу исполнителей: их роли запуска, без разговора и служебных вызовов. */
  programs(): Set<string> {
    return new Set(WORK_ROLES.flatMap((r) => this.ref(r) ?? []).map((ref) => this.engines.idOf(ref)).filter((id) => this.engines.on(id)));
  }

  /** Старшая модель основной программы для параметра model: ссылка, название, есть ли у неё свой лимит. null — старшей у неё нет. */
  top(): { ref: string; label: string; ownLimit: boolean } | null {
    const main = this.main();
    if (main === null || !this.catalog.has(main, "top")) return null;
    const ref = this.catalog.ref(main, "top");
    return { ref, label: this.catalog.modelLabel(ref), ownLimit: this.engines.ownLimit(ref) !== null };
  }

  /**
   * Маршрут роли сейчас: выбор, резерв владельца, ожидание сброса лимита или отказ словами. Разговор держит выбранную
   * модель и у порога лимита; остальное ядро запускает само и спускает на лёгкую (launch).
   */
  route(role: LaunchRole): Decision {
    const ref = role === "lead" || role === "helper" ? this.ref(role) : this.launch(role);
    if (ref === null) return { kind: "blocked", why: NO_ENGINE };
    const unlisted = this.catalog.unlisted(ref);
    if (unlisted) return { kind: "blocked", why: unlisted };
    return route({ refs: [ref, ...this.pick(role).fallbacks], source: role === "morning" ? "morning" : "owner" }, this.h.facts((m) => this.problem(role, m)));
  }

  /** Программа роли ещё не отдала списка моделей: что с ролью, неизвестно, и ждать ей нечего — список спросит сам вызов. */
  blind(role: LaunchRole): boolean {
    const ref = this.ref(role);
    return ref !== null && this.engines.blind(ref);
  }

  /**
   * На чём роль пошла бы сейчас: модель уже разобрана, порог лимита и резерв учтены; роль ждёт сброса — модель, которой
   * она дождётся. null — не на чем: программ нет, программа выбора выключена, её список моделей ещё не пришёл, а
   * консультанту — у программы исполнителя нет своих субагентов.
   */
  now(role: RoleId): RoleNow | null {
    const model = this.current(role);
    const hit = model === null ? null : this.engines.of(model);
    if (model === null || !hit) return null;
    const effort = this.effort(role, model);
    return {
      engine: hit.engine.id, engineTitle: hit.engine.title, model, modelLabel: this.catalog.modelLabel(model), tier: this.catalog.tierOf(model),
      effort: effort ?? "", effortFrom: effort === null ? "model" : this.pick(role).effort ? "owner" : "advice", why: this.moved(role, model),
    };
  }

  /** Почему роль идёт на model, а не на своей (RoleNow.why): выбор закрыт — его причина, иначе — порог лимита. */
  private moved(role: RoleId, model: string): string {
    if (role === "consult") return "";
    const d = this.route(role);
    if (d.kind === "start" && d.skipped.length) return `идёт резерв: ${d.skipped[0]!.why}`;
    const own = this.model(role);
    const over = own === null || own === model ? null : this.h.over(own);
    return over ? `бережёт остаток: ${over}` : "";
  }

  private current(role: RoleId): string | null {
    if (role === "consult") {
      // Консультант живёт внутри работы с правками: программа — её, модель — выбранного уровня
      const work = this.now("work");
      const engine = work && this.engines.get(work.engine);
      const c = engine ? this.consult(engine) : null;
      return engine && c && !c.paid ? this.engines.fullName(engine.id, c.model) : null;
    }
    const d = this.route(role);
    return d.kind === "blocked" ? null : d.model;
  }

  /** Все роли для панели. Готовность программ — по последнему checkReady каталога. */
  view(): RoleView[] {
    return ROLES.map((id) => {
      const now = this.now(id);
      const ref = now ? now.model : id === "consult" ? this.ref("work") : this.ref(id);
      const advice = ref === null ? undefined : this.engines.program(ref)?.advice?.[id];
      return { id, ...ROLE_DEFS[id], pick: this.pick(id), now, problem: this.stuck(id, now), advice: advice ? `${advice.effort} — ${advice.why}` : null };
    });
  }

  /** Почему роль сейчас не сможет работать; null — сможет. Не вошла в подписку — впереди лимита: без входа он ничего не значит. */
  private stuck(id: RoleId, now: RoleNow | null): string | null {
    if (id === "consult") {
      const work = this.now("work");
      if (!work) return this.stuck("work", null);
      const paid = this.engines.get(work.engine) && this.consult(this.engines.get(work.engine)!)?.paid;
      if (paid) return `Недоступен: ${paid}. Согласен — выбери уровень «старшая» сам`;
      return now ? this.h.held(id, now.model) : `Недоступен: у программы ${work.engineTitle} нет своих субагентов, а консультант работает внутри исполнителя`;
    }
    const ref = this.ref(id);
    const engine = now?.engine ?? (ref === null ? "" : this.engines.idOf(ref));
    const unready = this.catalog.notReady(engine);
    if (unready) return unready;
    if (now) return this.h.held(id, now.model);
    const d = this.route(id);
    return d.kind === "blocked" ? d.why : null;
  }

  /** Роли запусков для live_state: что назвать параметром role и на какой модели оно пойдёт. Роль, которой сейчас не на чем идти, не называется. */
  brief(): { role: WorkerRole; title: string; program: string; model: string; effort: string }[] {
    return WORK_ROLES.flatMap((role) => {
      const n = this.now(role);
      return n ? [{ role, title: ROLE_DEFS[role].title, program: n.engineTitle, model: n.modelLabel, effort: n.effort || "по умолчанию" }] : [];
    });
  }

  /**
   * Ссылка для запуска, чью модель никто не назвал. Лимит программы роли у порога — её лёгкая модель: подписка та же,
   * расход меньше; чужой лимит роль не трогает. Дороже выбора не бывает, а модель без объявленного уровня остаётся: легче
   * ли неё лёгкая, ядро не знает. Обход идёт без владельца, поэтому старшую модель ему заменяет рабочая.
   */
  launch(role: LaunchRole): string | null {
    let ref = this.ref(role);
    if (ref === null) return null;
    const id = this.engines.idOf(ref);
    if (role === "morning" && this.engines.isTop(this.catalog.modelFor(ref)) && this.catalog.has(id, "mid")) ref = this.catalog.ref(id, "mid");
    const tier = this.catalog.tierOf(ref);
    const low = nearestTier(id, "low", this.catalog);
    return tier !== null && tierRank(low) < tierRank(tier) && this.h.over(this.catalog.modelFor(ref)) ? this.catalog.ref(id, low) : ref;
  }

  /** Модель роли сейчас: ссылка на уровень уже разобрана. */
  model(role: LaunchRole): string | null {
    const ref = this.ref(role);
    return ref === null ? null : this.catalog.modelFor(ref);
  }

  /**
   * Модель карточки запуска: названная ведущим или роли. card — значение карточки (ссылка остаётся ссылкой: её разберёт
   * клик), model — на чём она пошла бы сейчас. Программа роли выключена — отказ словами: карточку запускать не на чем.
   */
  offer(role: LaunchRole, named: string | undefined): { card: string; model: string } {
    const ref = named?.trim() || this.need(role);
    const off = this.catalog.programOff(ref);
    if (off) throw fail(off);
    return { card: this.catalog.cardModel(ref, ref), model: this.catalog.resolveModel(ref, ref) };
  }

  /**
   * Уровень мышления запуска роли на этой модели. Назван — он (нет у модели — отказ, пусто — «по умолчанию»). Иначе выбор
   * владельца для роли, а на «авто» — совет программы. null — ядро не передаёт ничего: так и когда у модели такого уровня нет.
   */
  effort(role: RoleId, model: string, asked?: string | null): Effort | null {
    const own = this.pick(role).effort || this.engines.of(model)?.engine.advice?.[role]?.effort;
    return this.catalog.pickEffort(model, asked, own ?? "", placeOf(role));
  }

  /** Консультант внутри запуска на программе engine: её модель выбранного уровня (именем самой программы) и мышление. */
  consult(engine: Engine): { model: string; effort: Effort | null; paid: string | null } | null {
    const has = (id: string, tier: Tier) => this.engines.pick(tier, id) !== null;
    const model = engine.traits.subagents ? (engine.tierModel?.(nearestTier(engine.id, consultTier(this.h.settings()), { has })) ?? null) : null;
    if (model === null) return null;
    const full = this.engines.fullName(engine.id, model);
    // paid — консультант закрыт: его модель не входит в тариф, а владелец её сам не выбирал. Замены уровнем ниже нет: совет
    // той же модели, что ведёт работу, ничего не стоит. Перехват по этому же полю отказывает зову старшей модели в обход
    return { model, effort: this.effort("consult", full), paid: this.pick("consult").model ? null : this.engines.paid(full) };
  }

  /**
   * Служебный вызов ядра без разговора (сводки): программа, модель и мышление — роли «Сводки», остальное называет вызывающий.
   * Поля ответа сверяет он же: схему держит программа. Когда роль ждёт, вызывающий сюда не идёт.
   */
  async ask(o: Omit<EngineAsk, "model" | "effort">): Promise<unknown> {
    // Список моделей программы ещё не пришёл: без него ссылка на уровень не разбирается
    if (this.blind("service")) await this.catalog.models();
    const d = this.route("service");
    if (d.kind !== "start") {
      const err = fail(d.why === NO_ENGINE ? d.why : `Сводки: ${d.why}`);
      // Программа ждёт входа: это не сбой проекта, его сводка остаётся первой в очереди (core/briefs.ts)
      throw this.catalog.notReady(this.engines.idOf(this.ref("service") ?? "")) ? Object.assign(err, { kind: "auth" as const }) : err;
    }
    const { engine, model } = this.engines.of(d.model)!;
    return engine.ask!({ ...o, model, effort: this.effort("service", d.model) ?? "" });
  }

  // ---------- правка Джарвиса и владельца ----------

  /**
   * Что в запросе self_config меняет в ролях такого, что решает владелец, — строками для карточки. up — модель выше
   * уровнем: дороже каждый ход; понизить — сразу. Здесь, и только здесь, модель без объявленного уровня строгая
   * (tierRaise): переход на неё — подъём; модель со своим лимитом считается старшей. moved — другая программа, хотя бы и
   * тем же уровнем: прочитанное уходит другому поставщику, а роли исполнителей ещё и открывают её утреннему обходу.
   * Сравниваются роли до и после всей правки: пустая модель — «авто», а чем оно станет, решают и соседние роли. Имя модели
   * берётся таким, каким оно ляжет в настройки (recordOf): «gpt-6-astra» запись отдаст ChatGPT, и карточка обязана знать то же.
   */
  raises(a: Record<string, unknown>): { up: string[]; moved: string[] } {
    const asked = selfRoles(a);
    const ids = ROLES.filter((id) => typeof asked[id]?.model === "string");
    const s = this.h.settings();
    const next = { ...s, roles: { ...s.roles } };
    for (const id of ids) {
      const model = asked[id]!.model!.trim();
      next.roles[id] = { ...s.roles[id], model: this.catalog.recordOf(model) ?? model };
    }
    const was = ids.map((id) => this.stand(id));
    const now = this.h.under(next, () => ids.map((id) => this.stand(id)));
    const out = { up: [] as string[], moved: [] as string[] };
    ids.forEach((id, i) => {
      const [from, to] = [was[i]!, now[i]!];
      const line = `Роль «${ROLE_DEFS[id].title}»: ${from.label} → ${to.label}`;
      const silent = this.unheard(next.roles[id].model);
      if (silent.length) return void out.moved.push(`${line} (чья это модель, ещё неизвестно: список моделей не отдали ${silent.join(", ")})`);
      // Неизвестное имя отклонит сама проверка настроек; молчащая программа — не «неизвестное»: к записи её список придёт
      if (!to.known) return;
      if (from.engine !== null && to.engine !== from.engine) out.moved.push(`${line} (другая программа, ${this.engines.get(to.engine!)?.title ?? to.engine}: прочитанное уходит ей)`);
      const [old, chosen] = [s.roles[id].model, next.roles[id].model];
      if (to.paid && chosen && chosen !== old) out.up.push(`${line} (${to.paid})`);
      else if (tierRaise(from.tier, to.tier)) out.up.push(`${line} (выше уровнем — дороже по лимиту)`);
    });
    return out;
  }

  /**
   * Программы, чьей моделью может оказаться имя без префикса, которого сейчас не знает никто: включены, а списка моделей ещё
   * не отдали. К записи настроек он придёт, и имя найдёт хозяина уже после карточки.
   */
  private unheard(name: string): string[] {
    if (!name || name.includes("/") || parseTier(name) || this.engines.choices(name).length) return [];
    return this.engines.list().filter((e) => e.on && this.engines.cold(e.engine.id)).map((e) => e.engine.title);
  }

  /**
   * Программа и уровень роли при нынешних настройках. Программа — по ссылке роли, а не по разобранной модели: у
   * выключенной программы модели нет, а выбор владельца есть. У консультанта своей программы нет: он выбирает уровень.
   */
  private stand(id: RoleId): { engine: string | null; tier: Tier | null; label: string; known: boolean; paid: string | null } {
    if (id === "consult") {
      const tier = consultTier(this.h.settings());
      const work = this.ref("work");
      const model = work === null ? null : this.engines.pick(tier, this.engines.idOf(work));
      return { engine: null, tier, label: `${TIER_WORDS[tier]} модель`, known: true, paid: model === null ? null : this.engines.paid(model) };
    }
    const ref = this.ref(id);
    if (ref === null) return { engine: null, tier: null, label: "нет", known: false, paid: null };
    const model = this.engines.resolve(ref);
    return { engine: this.engines.idOf(ref), tier: this.catalog.tierOf(model ?? ref), label: this.catalog.modelLabel(model ?? ref), known: model !== null || this.engines.blind(ref), paid: model === null ? null : this.engines.paid(model) };
  }

  /**
   * Применить к next — копии настроек, где выключатели программ уже новые, — основную подписку, пресет и роли из правки.
   * Каждое значение проверяется так, будто правка уже принята. Возвращает, что сменилось у Джарвиса: действующая ссылка (её
   * меняют и роль, и основная подписка, и выключатель программы) и мышление. Отказ — исключение, next выбрасывает вызывающий.
   */
  apply(live: Settings, next: Settings, b: Pick<SettingsPatch, "mainEngine" | "roles" | "rolesPreset">): { model?: true; effort?: true } {
    const lead = () => {
      const model = this.model("lead");
      return { ref: this.ref("lead"), effort: model === null ? null : this.effort("lead", model) };
    };
    const was = this.h.under(live, lead);
    const now = this.h.under(next, () => {
      if (b.mainEngine !== undefined) next.mainEngine = this.mainValue(b.mainEngine);
      if (b.rolesPreset !== undefined) next.roles = this.preset(b.rolesPreset);
      if (b.roles !== undefined) this.patch(next, b.roles);
      return lead();
    });
    return {
      ...(now.ref !== null && (now.ref !== was.ref || b.roles?.lead?.model !== undefined) ? { model: true as const } : {}),
      ...(now.effort !== was.effort || b.roles?.lead?.effort !== undefined ? { effort: true as const } : {}),
    };
  }

  private mainValue(raw: unknown): string {
    if (raw === "") return "";
    const e = typeof raw === "string" ? this.engines.get(raw) : undefined;
    if (!e) throw fail(`Неизвестная подписка: ${String(raw).slice(0, 40)}`);
    if (!this.engines.on(e.id)) throw fail(`${e.title} выключен в настройках: основной подпиской может быть только включённая`);
    if (!e.traits.lead) throw fail(`${e.title} не умеет вести разговор Джарвиса: основной подпиской она быть не может`);
    return e.id;
  }

  private preset(raw: unknown): Settings["roles"] {
    if (raw === "auto") return autoRoles();
    if (raw !== "split") throw fail("Набор ролей — auto или split");
    const split = splitRoles(this.h.settings(), this.catalog);
    if (!split) throw fail("Делить обязанности не между кем: нужны хотя бы две включённые подписки");
    return split;
  }

  private patch(next: Settings, raw: unknown): void {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("Роли — объект: роль → model, effort, fallbacks");
    const alien = Object.keys(raw).find((k) => !isRole(k));
    if (alien !== undefined) throw fail(`Неизвестная роль: ${alien.slice(0, 40)}`);
    // Порядок ролей, а не тела запроса: обход на «авто» повторяет Джарвиса, поэтому его уровень сверяется после
    for (const id of ROLES) {
      const p = (raw as Record<string, unknown>)[id];
      if (p === undefined) continue;
      const known = ["model", "effort", "fallbacks", ...(id === SWITCH_ROLE ? ["on"] : [])];
      if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some((k) => !known.includes(k))) throw fail(`Роль «${ROLE_DEFS[id].title}» — объект: ${known.join(", ")}`);
      const { model, effort, fallbacks, on } = p as Record<string, unknown>;
      const pick = (next.roles[id] = { ...next.roles[id] });
      if (on !== undefined) this.switches(id, pick, on);
      if (model !== undefined) pick.model = this.modelValue(id, model);
      if (fallbacks !== undefined) pick.fallbacks = this.fallbacksValue(id, fallbacks);
      if (effort !== undefined) pick.effort = this.effortValue(id, effort);
      // У новой модели прежнего уровня мышления может не быть: тогда он возвращается к «авто»
      else if (model !== undefined && pick.effort && this.unfit(id, pick.effort)) pick.effort = "";
    }
  }

  /** Модель роли для настроек: пусто — авто, ссылка остаётся ссылкой, имя — записью программы. */
  private modelValue(id: RoleId, raw: unknown): string {
    if (raw === "") return "";
    if (id === "consult") {
      const tier = typeof raw === "string" ? parseTier(raw) : null;
      if (!tier) throw fail(`У консультанта выбирают только уровень: ${["top", "mid", "low"].map((t) => `tier:${t}`).join(", ")}. Программа у него та же, что у исполнителя`);
      return tierRef(tier);
    }
    return this.catalog.modelValue(raw, (m) => this.problem(id, m));
  }

  /** Почему эта модель не годится роли; null — годится. */
  private problem(id: LaunchRole, model: string): string | null {
    switch (id) {
      case "lead":
        return this.catalog.leadProblem(model, "Джарвису");
      case "helper":
        return this.catalog.leadProblem(model, "помощнику");
      case "morning":
        return this.catalog.leadProblem(model, "утреннему обходу")
          ?? (this.engines.isTop(model) ? "Утренний обход старшей моделью не идёт: без владельца её дорогой лимит не тратится. Выбери рабочую или лёгкую" : null);
      case "service": {
        const e = this.engines.program(model);
        return e?.ask ? null : `${e?.title ?? "Эта программа"} не умеет служебные вызовы: сводки на ней не пишутся`;
      }
      case "work":
        return this.catalog.launchProblem(model, "work", "auto", false);
      case "plan":
        return this.catalog.launchProblem(model, "plan", "plan", false);
      case "inspect":
      case "review":
        return this.catalog.launchProblem(model, id, "default", false);
    }
  }

  private fallbacksValue(id: RoleId, raw: unknown): string[] {
    if (!Array.isArray(raw)) throw fail("Резервы — список моделей");
    // Панель возвращает прежний выбор ролей целиком, поэтому пустой список здесь — не ошибка
    if (raw.length && (id === "consult" || id === "morning"))
      throw fail(`У роли «${ROLE_DEFS[id].title}» резервов нет: ${id === "consult" ? "консультант идёт на программе исполнителя" : "без владельца программу не меняют, обход ждёт сброса"}`);
    if (raw.length > FALLBACKS_MAX) throw fail(`Резервов не больше ${FALLBACKS_MAX}`);
    return [...new Set(raw.map((x) => this.catalog.modelValue(x, (m) => this.problem(id as LaunchRole, m))))];
  }

  /** Переключатели роли. Годен ли он модели, решает каждый запуск: у резерва и у следующей модели ответ свой. */
  private switches(id: RoleId, pick: RolePick, raw: unknown) {
    const list = cleanSwitches(raw);
    if (!Array.isArray(raw) || list.length !== raw.length) throw fail(`${ROLE_DEFS[id].title}: переключатели — список из ${RUN_SWITCHES.join(", ")}`);
    if (list.length) pick.on = list;
    else delete pick.on;
  }

  private effortValue(id: RoleId, raw: unknown): Effort | "" {
    if (raw === "") return "";
    const { title } = ROLE_DEFS[id];
    if (!validEffort(raw)) throw fail(`${title}: неизвестный уровень мышления. Есть: ${EFFORTS.join(", ")} или «по умолчанию»`);
    const bad = this.unfit(id, raw);
    if (bad) throw fail(`${title}: ${bad}`);
    return raw;
  }

  /** Чем уровень не подходит модели роли; null — подходит или модель ещё неизвестна (программа не ответила списком). */
  private unfit(id: RoleId, effort: Effort): string | null {
    // Программа консультанта у каждого запуска своя: пригодность сверяет запуск, а здесь годятся только общие уровни
    if (id === "consult") return (EFFORTS as readonly string[]).includes(effort) ? null : `неизвестный уровень мышления. Есть: ${EFFORTS.join(", ")} или «по умолчанию»`;
    const model = this.model(id);
    if (model === null || !this.engines.knows(model)) return null;
    const why = this.catalog.effortProblem(model, effort, placeOf(id));
    return why && why[0]!.toLowerCase() + why.slice(1);
  }
}

/** Выбор владельца для Джарвиса в двух настройках один и тот же: откат после отказа программы не затирает более поздний. */
export const sameLead = (a: Settings, b: Settings): boolean => a.mainEngine === b.mainEngine && isDeepStrictEqual(a.roles.lead, b.roles.lead);
