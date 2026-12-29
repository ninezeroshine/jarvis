// Каталог моделей по всем программам: какие модели есть, на каком они уровне, как подписаны, чем их можно назвать и что
// каждая умеет. Отвечает по реестру движков (core/engines) и настройкам владельца, а не по именам программ: какая из них
// основная, каталог не знает — программу называет тот, кто спрашивает. Ведущие, запуски и лимиты — не его дело.
import type { EngineInfo, ModelOption } from "./contract.ts";
import { EFFORTS, validEffort, withFloor, type Effort } from "./effort.ts";
import { levelModes, type EngineMode, type TurnSettings } from "./engines/modes.ts";
import { TIERS, TIER_HINTS, TIER_WORDS, parseTier, tierRef, type Tier } from "./engines/tiers.ts";
import type { Engine, EngineStatus, EngineTraits, Engines } from "./engines/types.ts";
import { fail, failCode } from "./errors.ts";
import { modeRight, modeView, modeWhy, type ModePlace } from "./mode-rights.ts";
import { FALLBACKS_MAX, mainEngine, type RoleEngines } from "./roles.ts";
import type { RunView, WorkerRole } from "./run-types.ts";
import type { Settings } from "./schedule.ts";

/** Что каталогу нужно от ядра управления. */
export interface CatalogHost {
  settings(): Settings;
  /** Порог лимита подписки программы: выбор владельца, реестр или общий. */
  guardPctOf(id: string): number;
  /** Список собран: ядро дозванивается ведущим, чьей модели не было, и пересчитывает роли. */
  onListed(): Promise<void>;
}

/** Сколько включение программы ждёт её список моделей: столько же длится обычный вопрос о нём, первый бывает дольше. */
const WARM_WAIT_MS = 45e3;

/** Имя модели или ссылки без префикса программы: «codex/tier:mid» → «tier:mid». */
const bareName = (model: string) => model.replace(/^[a-z][a-z0-9-]{0,30}\//, "");

/** Какие роли и режимы доступны модели программы — словами для Джарвиса (lineup в live_state). */
function rolesOf(t: EngineTraits): string {
  if (!t.worker) return "только ведущий (вкладка Джарвиса или помощника), исполнителем не запускается";
  const roles = t.readOnly ? (t.plan ? "любая" : "work, inspect, plan, review (план — итоговым текстом, без режима plan с утверждением)") : "только work";
  return t.browser ? roles : `${roles}; без браузера`;
}

export class ModelCatalog implements RoleEngines {
  /** Модели и ссылки на уровни включённых программ по последнему списку, с уровнем и ролями: их Джарвис видит в live_state. */
  lineup: { model: string; title: string; program: string; roles: string; tier: Tier | null }[] = [];
  /** Названия моделей по последнему списку: для подписей в ленте. */
  private modelTitles = new Map<string, string>();
  private versions = new Map<string, string>();

  version(model: string) {
    return this.versions.get(model);
  }
  /** Последний собранный список и он же одной строкой: по ней видно, сменился ли он. */
  list: ModelOption[] = [];
  stamp = "";
  /** Почему включённая программа не готова (не найдена, не вошла в подписку): её слова. Нет записи — готова. */
  private readonly unready = new Map<string, string>();
  private readonly engines: Engines;
  private readonly h: CatalogHost;

  constructor(engines: Engines, host: CatalogHost) {
    this.engines = engines;
    this.h = host;
  }

  // ---------- что о программах знают роли (core/roles.ts) ----------

  on(): string[] {
    return this.engines.list().filter((e) => e.on).map((e) => e.engine.id);
  }

  leads(id: string): boolean {
    return this.engines.get(id)?.traits.lead === true;
  }

  /** Уровень, на который ядро может поставить роль само: модель есть и входит в тариф. Платную выбирает только владелец. */
  has(id: string, tier: Tier): boolean {
    const model = this.engines.pick(tier, id);
    return model !== null && this.engines.paid(model) === null;
  }

  ref(id: string, tier: Tier): string {
    return this.engines.fullName(id, tierRef(tier));
  }

  idOf(model: string): string {
    return this.engines.idOf(model);
  }

  /** Ссылка называет уровень сама: он известен и у выключенной программы, и до её списка моделей. Свой лимит — признак старшей. */
  tierOf(model: string): Tier | null {
    return parseTier(bareName(model)) ?? (this.engines.ownLimit(model) ? "top" : this.engines.tierOf(model));
  }

  // ---------- готовность программ ----------

  /** Спросить включённые программы, готовы ли они: ответ — их последнее слово, процесс и модель не вызываются. */
  async checkReady(): Promise<void> {
    const on = this.engines.list().filter((e) => e.on).map((e) => e.engine);
    const said = await Promise.all(on.map((e) => e.available().then((r) => (r.ok ? r.auth : r.error), (err: Error) => err.message)));
    this.unready.clear();
    on.forEach((e, i) => void (said[i] && this.unready.set(e.id, said[i])));
  }

  /** Почему включённая программа не готова, её словами по последнему checkReady; null — готова или выключена. */
  notReady(id: string): string | null {
    return this.engines.on(id) ? (this.unready.get(id) ?? null) : null;
  }

  /**
   * Программа включена, но списка моделей ещё не отдала, и что это за модель, не ответить никому: причина словами. Не вошла в
   * подписку — её просьба войти, иначе — что список не пришёл. null — список есть или дело не в нём.
   */
  unlisted(model: string): string | null {
    const e = this.engines.program(model);
    if (!e || !this.engines.blind(model) || (!this.prefixed(e) && !this.engines.resolve(model))) return null;
    return this.notReady(e.id) ?? `Список моделей ${e.title} ещё не получен`;
  }

  /**
   * Имена моделей программы пишутся с её префиксом. У программы без префикса псевдонимы реестр знает и без списка, поэтому
   * неизвестное ей имя — опечатка, а не «список не пришёл».
   */
  private prefixed(e: Engine): boolean {
    return this.ref(e.id, "mid") !== tierRef("mid");
  }

  /** Отказ на модель, которой реестр не знает: причина программы, которая своих моделей ещё не назвала, а иначе — опечатка. */
  unknownWords(model: string): string {
    return this.unlisted(model) ?? "Неизвестная модель";
  }

  // ---------- список и подписи ----------

  /**
   * Список моделей — у самих движков (core/engines), а не из кода ядра: новые модели появятся в панели сами, вместе
   * со своими уровнями мышления. force = true обновляет список мимо кэша движка.
   */
  async models(force = false): Promise<ModelOption[]> {
    const all = await this.engines.models(force);
    // Что модель умеет, считает ядро по способностям её программы: панель флагов движков не знает
    const caps = (engine: Engine, model: string, ownLimit: string | null | undefined) => {
      const why = this.leadProblem(model);
      const paid = this.engines.paid(model);
      return {
        group: engine.title, ...(why ? { leadWhy: why } : {}), classifier: engine.traits.classifier,
        // Программа со своим лимитом подписки — её лимит; без него — общий недельный лимит, который ведёт ядро (Claude)
        spend: paid ? "отдельные деньги, а не подписку" : ownLimit ? `свой лимит ${ownLimit}` : engine.limits ? `лимит ${engine.account ?? engine.title}` : `общий недельный лимит ${engine.account ?? engine.title}`,
        plan: engine.traits.plan, browser: engine.traits.browser, ...(paid ? { hint: paid, paid: true as const } : {}),
      };
    };
    // plan у панели — свой режим плана с утверждением: по нему окно новой сессии прячет режим plan
    // Режимы — с ценой и причинами по местам, готовыми словами; efforts — уровни, которые включить можно
    const modes = (engine: Engine, list: EngineMode[]) => {
      const levels = list.filter(m => m.group === "level" && !m.off).map(m => m.id);
      const minEffort = withFloor(null, engine.minEffort, levels);
      const visible = list.filter(m => m.group !== "level" || withFloor(m.id, engine.minEffort, levels) === m.id);
      return { efforts: visible.filter(m => m.group === "level" && !m.off).map(m => m.id), modes: visible.map(modeView), ...(minEffort ? { minEffort } : {}) };
    };
    const list: ModelOption[] = all.map((m) => ({
      value: m.id, label: m.title, hint: m.hint, ...modes(m.engine, this.engines.modes(m.id) ?? levelModes(m.efforts)), ...caps(m.engine, m.id, m.ownLimit),
      ...(m.tier !== undefined ? { tier: m.tier } : {}), ...(m.ownLimit ? { ownLimit: m.ownLimit } : {}),
    }));
    this.modelTitles = new Map(list.map((m) => [m.value, m.label]));
    // У псевдонима с обновлением программы меняется реальная модель. Без версии не даём оценку.
    this.versions = new Map(all.flatMap(m => {
      const version = m.resolved || m.title;
      return /\d/.test(version) ? [[m.id, version] as const] : [];
    }));
    // Ссылки на уровни каждой включённой программы: выбор «рабочая» переживает новую версию модели. Подпись — модель уровня
    // сейчас. Порядок — от рабочей к старшей: дорогая не стоит первой в меню. Программы — в порядке реестра; ссылка
    // пишется полным именем («antigravity/tier:mid», у Claude Code — «tier:mid»).
    const engines = [...new Map(all.map((m) => [m.engine.id, m.engine])).values()];
    const refs: ModelOption[] = engines.flatMap((engine) =>
      (["mid", "low", "top"] as const).flatMap((t) => {
        const model = this.engines.pick(t, engine.id);
        if (!model) return [];
        // Режимы ссылки — тем же поиском, которым сервер проверяет выбор (modesOf): видно ровно то, что можно включить. Имя —
        // из modelLabel: им же подписана роль, и по расхождению двух имён панель узнаёт, что её список отстал
        const words = TIER_WORDS[t];
        const own = this.engines.ownLimit(model);
        return [{
          value: this.engines.fullName(engine.id, tierRef(t)), label: `${words[0]!.toUpperCase()}${words.slice(1)} — сейчас ${this.modelLabel(model)}`, hint: TIER_HINTS[t],
          ...modes(engine, this.modesOf(model)), ...caps(engine, model, own), tier: t, ref: true, ...(own ? { ownLimit: own } : {}),
        }];
      }),
    );
    this.lineup = [
      ...refs.map((r) => ({ model: r.value, title: r.label, program: r.group, roles: rolesOf(engines.find((e) => e.title === r.group)!.traits), tier: r.tier ?? null })),
      ...all.map((m) => ({ model: m.id, title: m.title, program: m.engine.title, roles: rolesOf(m.engine.traits), tier: m.tier ?? null })),
    ];
    const out = [...refs, ...list];
    this.list = out;
    this.stamp = JSON.stringify(out);
    await this.h.onListed();
    return out;
  }

  /**
   * Модель словами. Ссылка на уровень — модель уровня. Порядок: название из списка её программы; у псевдонима семьи без
   * своей строки — строка той же семьи, кроме «default» (как у подписи ссылки на уровень); иначе название у движка по
   * имени («fable» → «Fable», «claude-fable-5-2» → «Fable 5.2»); иначе id без служебных приставок. Было: псевдоним без
   * строки в списке подписывался как есть — «Старшая (fable)» в рамке Джарвиса и в live_state. Модель выключенной
   * программы (старый запуск, выбор роли) называет сама программа: её имён каталог не разбирает.
   */
  modelLabel(model: string): string {
    if (parseTier(bareName(model))) model = this.modelFor(model);
    const listed = this.modelTitles.get(model);
    if (listed) return listed;
    const fam = this.engines.family(model);
    const kin = fam === model ? [...this.modelTitles].find(([id]) => !/(^|\/)default$/.test(id) && this.engines.family(id) === fam)?.[1] : undefined;
    return kin ?? this.engines.modelTitle(model) ?? bareName(model);
  }

  /**
   * Строка ленты, когда запуск идёт не на той модели, которую просили; null — на той же. Ссылка на уровень, ставшая своей
   * моделью, и псевдоним семьи — не замена: о них владельцу говорить нечего.
   */
  swapWords(asked: string, got: string): string | null {
    const [a, b] = [this.modelLabel(asked), this.modelLabel(got)];
    return a === b ? null : `Просили модель ${a}, работает ${b}`;
  }

  /** Модель рабочего уровня программы словами: «Opus 5.5» — для карточек и отказов «можно запустить на …». */
  midLabel(id: string): string {
    const mid = this.engines.pick("mid", id);
    return mid ? this.modelLabel(mid) : TIER_WORDS.mid;
  }

  /**
   * Уровни моделей программы — для live_state и панели: какая модель стоит на каждом уровне сейчас, её свой лимит, порог
   * старшей и счётчик консультаций. id null — ни одной включённой программы: уровней нет.
   */
  tiersView(id: string | null) {
    const s = this.h.settings();
    return {
      levels: id === null ? [] : TIERS.map((t) => {
        const model = this.engines.pick(t, id);
        const own = model ? this.engines.ownLimit(model) : null;
        return { tier: t, words: TIER_WORDS[t], ref: this.ref(id, t), model, title: model ? this.modelLabel(model) : null, ...(own ? { ownLimit: own } : {}) };
      }),
      topGuardPct: s.topGuardPct ?? s.limitGuardPct,
      consultCap: s.consultCap,
    };
  }

  // ---------- выбор модели ----------

  /**
   * Модель для запуска из значения настроек, профиля или вызова: ссылка на уровень разбирается реестром, имя приводится
   * к записи движка. Значение, которого не знает никто (запись старого журнала), уходит как есть.
   */
  modelFor(value: string): string {
    return this.engines.resolve(value.trim()) ?? value.trim();
  }

  resolveModel(requested: string | undefined, fallback: string): string {
    const raw = requested?.trim();
    if (!raw) return this.engines.resolve(fallback) ?? fallback;
    const choices = this.engines.choices(raw);
    if (choices.length !== 1) throw fail(choices.length ? this.namedModelProblem(raw)! : (this.programOff(raw) ?? this.unknownWords(raw)), 400);
    return choices[0]!;
  }

  /**
   * Модель на карточке предложения — то, что реально запустится по клику: ссылка на уровень остаётся
   * ссылкой («tier:top»), её разберёт startWorker в модель уровня на момент клика; имя — разобранная запись движка.
   * Иначе панель не находила «fable» среди пунктов и показывала другой.
   */
  cardModel(requested: string | undefined, fallback: string): string {
    const raw = requested?.trim() && this.engines.resolve(requested.trim()) ? requested.trim() : fallback;
    const m = /^(?:([a-z][a-z0-9-]{0,30})\/)?tier:(top|mid|low)$/i.exec(raw);
    return m ? `${m[1] ? `${m[1]}/` : ""}tier:${m[2]!.toLowerCase()}` : this.resolveModel(requested, fallback);
  }

  /**
   * Джарвис назвал модель другой программы, а её нет: программа выключена или такой модели у неё нет. Молча уйти
   * на модель по умолчанию нельзя — он просил другое. null — имя обычное или модель есть.
   */
  namedModelProblem(raw: string | undefined): string | null {
    const name = raw?.trim() ?? "";
    if (!name) return null;
    const choices = this.engines.choices(name);
    if (choices.length === 1) return null;
    if (choices.length > 1) return `имя «${name.slice(0, 60)}» неоднозначно. Укажи программу и модель: ${choices.join(", ")}.`;
    const program = this.engines.program(name);
    // Пока программа не отдала список, «нет такой модели» было бы догадкой
    if (program && this.prefixed(program) && this.engines.cold(program.id)) {
      const why = this.notReady(program.id);
      return `модель «${name.slice(0, 60)}» пока не проверить: ${why ? `программа ${program.title} не готова. ${why.replace(/\.$/, "")}` : `список моделей программы ${program.title} ещё не получен. Повтори через минуту; если не поможет — владелец проверит вход в программу в настройках панели`}.`;
    }
    const have = [...this.modelTitles].filter(([id]) => id.includes("/")).map(([id, title]) => `${id} (${title})`);
    return `модель «${name.slice(0, 60)}» недоступна: её программа выключена в настройках панели или такой модели у неё нет. ${have.length ? `Сейчас есть: ${have.join(", ")}.` : "Моделей других программ сейчас нет: включает их только владелец."}`;
  }

  isKnownModel(m: string): boolean {
    return this.engines.knows(m);
  }

  /**
   * Чем имя модели ляжет в настройки: ссылка на уровень остаётся ссылкой («claude/tier:mid» → «tier:mid», у другой программы —
   * с префиксом), имя — записью программы («Opus» → «opus», а модель другой программы получает префикс, даже когда названа без
   * него). null — имени не знает никто или его знают несколько программ. По этой же записи судит карточка подъёма
   * (RoleDesk.raises): разбирай она имя иначе, подъём прошёл бы мимо владельца.
   */
  recordOf(name: string): string | null {
    const [model, ...others] = this.engines.choices(name);
    if (model === undefined || others.length) return null;
    const tier = parseTier(bareName(name.trim()));
    return tier ? this.engines.fullName(this.engines.idOf(name.trim()), tierRef(tier)) : model;
  }

  /**
   * Значение модели для настроек, профиля и списка резервов (recordOf). Модель должна быть известна, а её программа включена;
   * чем она не годится ещё, говорит problem. Отказ — словами, до записи.
   */
  modelValue(raw: unknown, problem: (model: string) => string | null): string {
    const v = typeof raw === "string" ? raw.trim().slice(0, 60) : "";
    const record = this.recordOf(v);
    if (record === null) {
      if (this.engines.choices(v).length) throw fail(this.namedModelProblem(v)!, 400);
      throw fail(v ? (this.programOff(v) ?? problem(v) ?? this.unknownWords(v)) : "Неизвестная модель", 400);
    }
    const why = problem(this.modelFor(record));
    if (why) throw fail(why, 400);
    return record;
  }

  /** Модель ведущего (Джарвис, помощник): её программа умеет вести разговор (traits.lead) — у ведущего инструменты ядра. */
  leadModelValue(raw: unknown, who: string): string {
    return this.modelValue(raw, (m) => this.leadProblem(m, who));
  }

  /** Программа этой модели или ссылки ядру известна, но выключена: причина словами. null — включена или её не знает никто. */
  programOff(model: string): string | null {
    const e = this.engines.program(model);
    return !e || this.engines.on(e.id) ? null : `${e.title} выключен в настройках: его модели не работают, пока владелец его не включит`;
  }

  /**
   * Почему модель не годится ведущему (who — кому: «Джарвису», «помощнику»), или null. Считает ядро по программе модели:
   * выключена владельцем, неизвестна, не умеет разговор ведущего (traits.lead). Те же слова видит панель у строки модели.
   */
  leadProblem(model: string, who = "ведущему"): string | null {
    const e = this.engines.program(model);
    if (!e) return "Неизвестная модель";
    const off = this.programOff(model);
    if (off) return off;
    if (!e.traits.lead) return `Модель ${e.title} пока работает только исполнителем: ${who} нужны инструменты Jarvis, а ${e.title} их ещё не получает`;
    return this.engines.knows(model) ? null : this.unknownWords(model);
  }

  /** Модель годится ведущему (Джарвис, помощник, утренний обход): её программа включена и умеет разговор ведущего. */
  isJarvisModel(m: string): boolean {
    return this.leadProblem(m) === null;
  }

  /**
   * Список резервов ведущего от владельца (вкладка Джарвиса или помощника): каждая ссылка проверяется как модель ведущего
   * (leadModelValue), повторы убираются, не больше FALLBACKS_MAX. Уровень против выбора проверяет маршрут при каждом
   * ходе: выбор может смениться позже. Отказ — 400 до записи.
   */
  fallbacksValue(raw: unknown, who: string): string[] {
    if (!Array.isArray(raw)) throw fail("Резервы — список моделей", 400);
    if (raw.length > FALLBACKS_MAX) throw fail(`Резервов не больше ${FALLBACKS_MAX}`, 400);
    return [...new Set(raw.map((x) => this.leadModelValue(x, who)))];
  }

  /**
   * Резервы одного запуска из окна новой сессии: список ссылок, не больше FALLBACKS_MAX, каждая — модель, которую знает
   * реестр (исполнителю годятся и модели без права вести разговор). Пригодность роли и режиму проверяет маршрут при старте.
   */
  runFallbacksValue(raw: unknown): string[] {
    if (!Array.isArray(raw)) throw fail("Резервы — список моделей", 400);
    if (raw.length > FALLBACKS_MAX) throw fail(`Резервов не больше ${FALLBACKS_MAX}`, 400);
    const list = raw.map((x) => (typeof x === "string" ? x.trim() : ""));
    const bad = list.find((x) => !x || this.engines.choices(x).length !== 1);
    if (bad !== undefined) throw fail(`Неизвестная модель резерва «${bad}»`, 400);
    return [...new Set(list.map((x) => this.cardModel(x, x)))];
  }

  // ---------- что модель умеет ----------

  /**
   * Чем заменить модель, чья программа этого не умеет: рабочая модель включённой программы, которая умеет, основная — первой.
   * Заранее ядро не называет ни одной: владелец мог подключить любую.
   */
  private instead(able: (t: EngineTraits) => boolean): string {
    const id = [mainEngine(this.h.settings(), this), ...this.on()].find((x) => x !== null && able(this.engines.get(x)!.traits));
    return id ? `возьми модель «${this.ref(id, "mid")}» (${this.engines.get(id)!.title}, ${this.midLabel(id)})` : "из включённых подписок этого не умеет ни одна";
  }

  /**
   * Почему этой модели нельзя дать такой запуск: её программа не умеет роль, режим или браузер. null — можно.
   * Спрашивается до карточки и до запуска: отказ со словами лучше запуска, который упрётся в отказ позже.
   * Роли «разведка», «приёмка» и «план» (план — итоговым текстом, карточка предложения в режиме plan тоже становится ролью «план»)
   * нужны роли только на чтение (traits.readOnly). Режим plan без такой роли — ручная сессия или работа — ждёт плана
   * на клик и правок в той же сессии: это свой режим плана программы (traits.plan).
   */
  launchProblem(model: string, role: WorkerRole | null, mode: string, browser: boolean): string | null {
    const hit = this.engines.of(model);
    if (!hit) return null;
    const who = `${this.modelLabel(model)} (${hit.engine.title})`;
    const reads = role !== null && role !== "work";
    // Программа только для ведущего (traits.worker): исполнителя на ней нет ни в одной роли и ни в одном режиме
    if (!hit.engine.traits.worker)
      return `Модель ${who} ведёт только разговор Джарвиса или помощника: исполнителем её не запускают — чтение в её песочнице идёт мимо политики ядра. Для исполнителя: ${this.instead((t) => t.worker)}.`;
    if (reads && !hit.engine.traits.readOnly)
      return `Модель ${who} работает только исполнителем с правками: роли «разведка», «план» и «приёмка» ей недоступны. Правки — role: work; для чтения: ${this.instead((t) => t.worker && t.readOnly)}.`;
    if (mode === "plan" && !reads && !hit.engine.traits.plan)
      return `У модели ${who} нет режима плана с утверждением и правками в той же сессии: план на ней даёт роль «план» (итоговым текстом, без правок), правки — роль «работа». Для плана с утверждением: ${this.instead((t) => t.worker && t.plan)}.`;
    if (browser && !hit.engine.traits.browser) return `Модели ${who} браузер владельца не даётся. Для браузера: ${this.instead((t) => t.worker && t.browser)}.`;
    return null;
  }

  /** Почему этому запуску нельзя написать: его модель ведёт программа, которая выключена или ядру неизвестна. null — можно. */
  engineOff(w: Pick<RunView, "kind" | "model">): string | null {
    return w.kind === "worker" && !this.engines.knows(w.model)
      ? `Запуск шёл на модели ${w.model}, а её программа выключена в настройках панели или этому ядру неизвестна: продолжить его нельзя, лента остаётся для чтения. Включить программу может только владелец.`
      : null;
  }

  /**
   * Режимы модели или ссылки на уровень. Пока программа списка не прислала, известны только пять обычных уровней: остальные
   * (Ultra, Persistent, новые) не запускаются, пока список не подтвердит их для этой модели.
   */
  modesOf(model: string): EngineMode[] {
    return this.engines.modes(model) ?? levelModes(EFFORTS);
  }

  /** Уровни мышления, которые на этой модели можно включить в этом месте (modeWhy в core/mode-rights.ts). */
  effortsOf(model: string, place: ModePlace | null = "manual"): string[] {
    return this.modesOf(model).filter((m) => m.group === "level" && !modeWhy(m, place)).map((m) => m.id);
  }

  effectiveEffort(model: string, value: string | null): string | null {
    const floor = this.engines.program(model)?.minEffort;
    return floor ? withFloor(value, floor, this.effortsOf(model)) : value;
  }

  /** Почему этот уровень на этой модели и в этом месте не включить; null — можно. */
  effortProblem(model: string, effort: string, place: ModePlace | null): string | null {
    if (effort && EFFORTS.some(id => id === effort)) effort = this.effectiveEffort(model, effort) ?? effort;
    const mode = this.modesOf(model).find((m) => m.group === "level" && m.id === effort);
    const why = mode ? modeWhy(mode, place) : this.engines.modes(model) === null ? "программа ещё не прислала список своих уровней" : null;
    if (mode && !why) return null;
    const have = this.effortsOf(model, place);
    return `Уровень мышления «${effort.slice(0, 20)}» недоступен для модели ${model}${why ? ` (${why})` : ""}: ${have.length ? `есть ${have.join(", ")}` : "у неё уровней нет, только «по умолчанию»"}`;
  }

  /**
   * Почему переключатель запуска на этой модели и в этом месте не включить; null — можно. Пока программа списка не
   * прислала, ответ — тоже отказ: включать вслепую нечего.
   */
  switchProblem(model: string, id: string, place: ModePlace | null): string | null {
    const mode = this.modesOf(model).find((m) => m.group === "switch" && m.scope === "run" && m.id === id);
    if (mode) return modeWhy(mode, place);
    return this.engines.modes(model) === null ? "программа ещё не прислала список своих режимов" : `у модели ${this.modelLabel(model)} его нет`;
  }

  /** Почему настройки одного хода здесь не подходят; null — подходят. Уровень на ход открывает «Подумать глубже». */
  turnRefusal(model: string, turn: TurnSettings, place: ModePlace): string | null {
    if (this.engines.modes(model) === null) return "программа ещё не прислала список своих режимов";
    const modes = this.modesOf(model);
    const need = (m: EngineMode | undefined, title: string) => {
      if (!m) return `«${title}» у модели ${this.modelLabel(model)} нет`;
      const why = modeWhy(m, place);
      return why && `«${m.title}» сейчас не включить: ${why}`;
    };
    return (turn.speed ? need(modes.find((m) => m.group === "speed" && m.id === turn.speed), turn.speed) : null)
      ?? (turn.effort ? need(modes.find((m) => m.id === "deep"), "Подумать глубже") ?? this.effortProblem(model, turn.effort, place) : null);
  }

  /**
   * Почему ведущий берёт эти уровень, скорость и переключатели только карточкой владельцу: на любом допуске, даже если на
   * обычных запустил бы исполнителя сам. own — выбор владельца у роли: режим, который он поставил ей сам, карточки не просит.
   */
  modeApproval(model: string, want: { effort?: string | null; speed?: string; on?: readonly string[] }, own?: { effort?: string; on?: readonly string[] }): string | null {
    if (!want.speed && !want.effort && !want.on?.length) return null;
    const notes = this.modesOf(model).flatMap((m) => {
      if (!(m.group === "level" ? m.id === want.effort : m.group === "speed" ? m.id === want.speed : want.on?.includes(m.id))) return [];
      const given = m.group === "level" ? own?.effort === m.id : m.group === "switch" && !!own?.on?.includes(m.id);
      if (modeRight(m.id).agent === "card") return given ? [] : [`«${m.title}»${m.scope === "turn" ? " на один ход" : ""}: ${[m.hint, modeView(m).price].filter(Boolean).join("; ")}.`];
      return m.usage === "unknown" ? [`Уровень мышления «${m.title}» новый: сколько лимита он тратит, неизвестно.`] : [];
    });
    return notes.join(" ") || null;
  }

  /** Уровень из настроек для этой модели и места. Тот, которого там нет, молча становится «по умолчанию». */
  effortOr(model: string, fromSettings: string, place: ModePlace | null): Effort | null {
    return this.effectiveEffort(model, validEffort(fromSettings) && !this.effortProblem(model, fromSettings, place) ? fromSettings : null);
  }

  /**
   * Уровень запуска. Не назван — берётся из настроек. Пустая строка или default — умолчание программы.
   * Минимум программы применяется в обоих случаях.
   */
  pickEffort(model: string, requested: string | null | undefined, fromSettings: string, place: ModePlace | null): Effort | null {
    if (requested === undefined || requested === null) return this.effortOr(model, fromSettings, place);
    if (requested === "" || requested === "default") return this.effectiveEffort(model, null);
    const why = this.effortProblem(model, requested, place);
    if (why) throw fail(why, 400);
    return this.effectiveEffort(model, requested);
  }

  // ---------- программы ----------

  /** Все движки: для выключателей в настройках панели. */
  engineList(): EngineInfo[] {
    const s = this.h.settings();
    return this.engines.list().map(({ engine, on }) => ({
      id: engine.id,
      name: this.engines.subscriptionName(engine),
      title: engine.title,
      about: engine.about ?? "",
      on,
      lead: engine.traits.lead,
      limited: !!engine.limits,
      ...(engine.minEffort ? { minEffort: engine.minEffort } : {}),
      card: !!engine.status,
      ...(engine.guardPct !== undefined ? { guardPct: this.h.guardPctOf(engine.id) } : {}),
      ...(engine.tierChoice ? { tiers: { picks: { ...engine.tierChoice.defaults, ...(s.engineTiers?.[engine.id] ?? {}) }, families: engine.tierChoice.families() } } : {}),
    }));
  }

  /** Есть ли движок с таким id. */
  hasEngine(id: string): boolean {
    return !!this.engines.get(id);
  }

  /** Выключатель движка без записи владельца: включён ли он сам по себе (Engine.defaultOn). Неизвестный — нет. */
  engineDefaultOn(id: string): boolean {
    return this.engines.get(id)?.defaultOn === true;
  }

  /** Можно ли включить движок: есть ли такой и готова ли его программа. Отказ — со словами для владельца. */
  async engineProblem(id: string): Promise<string | null> {
    const e = this.engines.get(id);
    if (!e) return `Неизвестный движок исполнителя: ${id.slice(0, 40)}`;
    const ready = await e.available();
    return ready.ok ? null : ready.error;
  }

  /**
   * Владелец включил движок: дождаться списка его моделей у программы, чтобы панель показала их сразу, но не дольше
   * WARM_WAIT_MS — до конца ожидания панель не получает ответа на сохранение. Программа ответила позже — late.
   */
  async warmEngine(id: string, late: () => void): Promise<void> {
    let waited = false;
    const warmed = (async () => {
      await this.engines.warm(id);
      await this.models();
      if (waited && !this.engines.cold(id)) late();
    })();
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<void>((r) => (timer = setTimeout(() => ((waited = true), r()), WARM_WAIT_MS)));
    await Promise.race([warmed, enough]).finally(() => clearTimeout(timer));
  }

  /**
   * Почему владельцу нельзя так назначить уровни движка: движка нет, назначения он не принимает, уровень или семья
   * не из его списка. null — можно. Правка только из панели владельца: в self_config этого поля нет.
   */
  engineTiersProblem(id: string, picks: unknown): string | null {
    const e = this.engines.get(id);
    if (!e?.tierChoice) return `У программы ${id.slice(0, 40)} уровни моделей не назначаются`;
    if (!picks || typeof picks !== "object" || Array.isArray(picks)) return "Назначение уровней — объект: уровень → семья модели или null";
    const known = e.tierChoice.families();
    for (const [t, fam] of Object.entries(picks)) {
      if (!(TIERS as readonly string[]).includes(t)) return `Неизвестный уровень: ${t.slice(0, 20)}`;
      if (fam !== null && (typeof fam !== "string" || !known.includes(fam))) return `У ${e.title} нет семьи моделей «${String(fam).slice(0, 40)}»: на выбор ${known.join(", ")}`;
    }
    return null;
  }

  /**
   * Движок с карточкой подписки; иначе отказ словами для владельца (код 400). Выключатель здесь не важен: состояние и вход
   * спрашивает сам владелец из панели, модель не вызывается, а включают программу, уже зная, что она готова, — на первом
   * запуске выключены все, кроме одной.
   */
  private cardEngine(id: string): Engine {
    const e = this.engines.get(id);
    if (!e?.status) throw fail(`У программы ${id.slice(0, 40)} нет карточки подписки`, 400);
    return e;
  }

  /** Карточка подписки программы: служебные вызовы программы, модель не вызывается. */
  async engineStatus(id: string): Promise<EngineStatus> {
    // Сбой программы — её словами, а не «внутренним сбоем» ядра
    return this.cardEngine(id).status!().catch((err: Error) => {
      throw failCode(err) ? err : fail(err.message, 502);
    });
  }

  /** Начать вход в подписку программы по кнопке владельца: ссылка для его браузера. */
  async engineLogin(id: string, cancel = false): Promise<{ url: string } | null> {
    const e = this.cardEngine(id);
    if (cancel) return void (await e.cancelLogin?.()), null;
    if (!e.login) throw fail(`Вход в ${e.title} делается вне Jarvis`, 400);
    // Сбой программы — её словами и кодом 502, а не «ошибкой ядра»
    return e.login().catch((err: Error) => {
      throw fail(err.message, 502);
    });
  }
}
