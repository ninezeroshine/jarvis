// Страница настроек, таблица ролей и первый запуск: правила без React (web/src/lib/settings.ts) и адреса разделов.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as set from "../../web/src/lib/settings.ts";
import type { EngineInfo, EngineStatus, ModelOption, RoleView, Settings, UpdateItem } from "../../web/src/lib/types.ts";
import { ROLE_DEFS, ROLES, autoRoles, roleRef, splitRoles, type RoleEngines, type RoleId } from "../roles.ts";
import { DEFAULT_SETTINGS, validChainLimit, validConsults, validGuardPct, validReportWait, validWorkerCompact, validWorkerTurns } from "../schedule.ts";
import { validHandoffCtx, validHeavyCtx } from "../handoff.ts";
import { validMemFloor } from "../machine.ts";
import { claude } from "../engines/claude.ts";
import { TIERS } from "../engines/tiers.ts";
import { Engines } from "../engines/types.ts";
import { ModelCatalog } from "../models.ts";
import { fakeSettings, ok } from "./kit.ts";

// Три выдуманные программы: первая отдаёт имена без префикса, третья разговор не ведёт и старшей модели не имеет
const ENGINES: EngineInfo[] = [
  { id: "claude", title: "Первая CLI", about: "", on: true, lead: true, limited: false, card: true },
  { id: "codex", title: "Вторая CLI", about: "", on: true, lead: true, limited: true, card: true, guardPct: 90 },
  { id: "antigravity", title: "Третья CLI", about: "", on: true, lead: false, limited: true, card: true },
];
const MODELS: ModelOption[] = [
  { value: "default", label: "по умолчанию", hint: "", group: "Первая CLI" },
  { value: "tier:top", label: "Старшая — сейчас A-top", hint: "", ref: true, tier: "top", group: "Первая CLI", ownLimit: "A-top", efforts: ["low", "high"] },
  { value: "tier:mid", label: "Рабочая — сейчас A-mid", hint: "", ref: true, tier: "mid", group: "Первая CLI", efforts: ["low", "medium", "high"] },
  { value: "tier:low", label: "Лёгкая — сейчас A-low", hint: "", ref: true, tier: "low", group: "Первая CLI", efforts: [] },
  { value: "a-mid-1", label: "A-mid 1", hint: "", tier: "mid", group: "Первая CLI" },
  { value: "codex/tier:top", label: "Старшая — сейчас B-top", hint: "", ref: true, tier: "top", group: "Вторая CLI" },
  { value: "codex/tier:mid", label: "Рабочая — сейчас B-mid", hint: "", ref: true, tier: "mid", group: "Вторая CLI" },
  { value: "codex/default", label: "по умолчанию", hint: "", group: "Вторая CLI" },
  { value: "antigravity/tier:mid", label: "Рабочая — сейчас C-mid", hint: "", ref: true, tier: "mid", group: "Третья CLI", leadWhy: "разговор не ведёт" },
  { value: "antigravity/tier:low", label: "Лёгкая — сейчас C-low", hint: "", ref: true, tier: "low", group: "Третья CLI", leadWhy: "разговор не ведёт" },
];
const NAMES = { claude: "Первая", codex: "Вторая", antigravity: "Третья" };
const settings = (on: string[], over: Partial<Settings> = {}): Settings =>
  ({ ...structuredClone(DEFAULT_SETTINGS), mainEngine: "", roles: autoRoles(), engineList: ENGINES.map((e) => ({ ...e, on: on.includes(e.id) })), ...over }) as unknown as Settings;
const view = (id: RoleId, over: Partial<RoleView> = {}): RoleView => ({ id, ...ROLE_DEFS[id], pick: { model: "", effort: "", fallbacks: [] }, now: null, problem: null, advice: null, ...over });
const views = () => ROLES.map((id) => view(id));
const status = (over: Partial<EngineStatus> = {}): EngineStatus => ({ installed: true, setup: { install: "установить", login: "войти" }, version: "2.1.0", account: { kind: "sub", email: null, plan: "ultra_plan" }, problem: null, auth: null, login: { pending: false, error: null }, windows: [], warning: null, sandbox: null, models: [], at: 1, ...over });

/** Настоящий движок Claude на подменённом Agent SDK: sdk — что ответит программа, процесс не поднимается. */
const claudeSays = (sdk: Record<string, () => Promise<unknown>>, env: Record<string, string> = {}) =>
  claude({ query: (() => ({ ...sdk, interrupt: async () => undefined, close: () => undefined, async *[Symbol.asyncIterator]() {} })) as never, env: () => env });

export async function panelSettings() {
  ok("настройки: умолчания панели совпадают с умолчаниями ядра, а каждый шаг выбора ядро принимает", () => {
    const core = DEFAULT_SETTINGS as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(set.DEFAULTS)) {
      if (!(k in core)) continue;
      if (v !== null && typeof v === "object") for (const [f, x] of Object.entries(v)) assert.deepEqual((core[k] as Record<string, unknown>)[f], x, `${k}.${f}`);
      else assert.deepEqual(core[k], v, k);
    }
    const valid: Record<keyof typeof set.STEPS, (v: unknown) => boolean> = {
      guard: validGuardPct, chain: validChainLimit, handoffCtx: validHandoffCtx, heavyCtx: validHeavyCtx, consults: validConsults,
      workerTurns: validWorkerTurns, compactK: validWorkerCompact, reportWait: validReportWait, memFloor: validMemFloor,
    };
    for (const [k, list] of Object.entries(set.STEPS)) for (const n of list) assert.ok(valid[k as keyof typeof set.STEPS](n), `${k}: ${n}`);
    assert.deepEqual(set.steps([10, 20], 15), [10, 15, 20]);
    assert.deepEqual(set.steps([10, 20], 20), [10, 20]);
  });

  ok("настройки: «изменено» видно по любому полю настройки, а поле, которого ядро не прислало, изменённым не считается", () => {
    const s = settings(["claude"]);
    for (const k of Object.keys(set.DEFAULTS) as set.DefaultKey[]) assert.equal(set.isChanged(s, [k]), false, k);
    assert.equal(set.isChanged({ ...s, autoChainLimit: 3 }, ["autoChainLimit"]), true);
    assert.equal(set.isChanged({ ...s, morning: { ...s.morning, time: "07:30" } }, ["morning"]), true);
    assert.equal(set.isChanged({ ...s, topGuardPct: null }, ["topGuardPct"]), true);
    assert.equal(set.isChanged({ ...s, workerTurns: undefined }, ["workerTurns"]), false);
    assert.equal(set.isChanged({ ...s, autoHandoff: undefined }, ["autoHandoff"]), false);
  });

  ok("настройки: поиск требует все слова в любом порядке, не различает «е» и «ё»; пустой запрос ничего не находит", () => {
    const row = ["Утренний обход", "Каждый день собирает отчёт", undefined, null];
    assert.ok(set.matches("обход утр", row));
    assert.ok(set.matches("ОТЧЕТ", row));
    assert.equal(set.matches("обход лимит", row), false);
    assert.equal(set.matches("   ", row), false);
  });

  ok("роли: каталог панели даёт ядру то же, что реестр: чья модель, уровни, кто умеет вести разговор", () => {
    const e = set.panelEngines(settings(["claude", "antigravity"]).engineList!, MODELS);
    assert.deepEqual(e.on(), ["claude", "antigravity"]);
    assert.deepEqual([e.leads("claude"), e.leads("antigravity")], [true, false]);
    assert.deepEqual([e.idOf("a-mid-1"), e.idOf("codex/tier:top"), e.idOf("codex/ушла"), e.idOf("ушла")], ["claude", "codex", "codex", "claude"]);
    assert.deepEqual([e.has("antigravity", "low"), e.has("antigravity", "top")], [true, false]);
    assert.deepEqual([e.ref("codex", "mid"), e.ref("claude", "low"), e.ref("antigravity", "top")], ["codex/tier:mid", "tier:low", "antigravity/tier:top"]);
    assert.deepEqual([e.tierOf("codex/tier:top"), e.tierOf("a-mid-1"), e.tierOf("ушла")], ["top", "mid", null]);
  });

  ok("список моделей перечитывается по новости ядра, только если отстал: программа ответила поздно, выключена или роль на модели, которой в списке нет", () => {
    const { engineList = [] } = settings(["claude", "codex", "antigravity"]);
    const on = (model: string, modelLabel: string) => view("work", { now: { engine: "codex", engineTitle: "Вторая CLI", model, modelLabel, tier: "mid", effort: "", effortFrom: "model" } });
    assert.equal(set.modelsBehind(views(), engineList, MODELS), false);
    assert.equal(set.modelsBehind(views(), engineList, MODELS.filter((m) => m.group !== "Вторая CLI")), true);
    assert.equal(set.modelsBehind(views(), settings(["claude"]).engineList!, MODELS), true);
    // выбор роли сменился, а модель в списке есть — именем или подписью уровня: лишний круг не нужен
    for (const r of [on("a-mid-1", "A-mid 1"), on("codex/b-mid", "B-mid")]) assert.equal(set.modelsBehind([{ ...r, problem: "лимит" }], engineList, MODELS), false, r.now!.model);
    assert.equal(set.modelsBehind([on("codex/b-new", "B-new")], engineList, MODELS), true);
  });

  {
    // Настоящий каталог ядра: рабочая модель у Claude Code бывает только строкой «default», без своей «opus»
    const row = (value: string, resolvedModel: string, displayName: string) => ({ value, resolvedModel, displayName, description: "" });
    const rows = [row("default", "claude-opus-5-6", "Default (recommended)"), row("fable", "claude-fable-5-2", "Fable 5.2"), row("sonnet", "claude-sonnet-5-6", "Sonnet 5.6")];
    const read = async (list: unknown[]) => {
      const engine = claudeSays({ supportedModels: async () => list });
      const catalog = new ModelCatalog(new Engines([engine], () => true), { settings: () => fakeSettings(), guardPctOf: () => 95, onListed: async () => undefined });
      const models: ModelOption[] = await catalog.models();
      const now = (ref: string, pick = "") => {
        const model = catalog.modelFor(ref);
        return view("work", { pick: { model: pick, effort: "", fallbacks: [] }, now: { engine: "claude", engineTitle: engine.title, model, modelLabel: catalog.modelLabel(model), tier: catalog.tierOf(model), effort: "", effortFrom: "model" } });
      };
      return { models, now, behind: (...roles: RoleView[]) => set.modelsBehind(roles, [{ id: "claude", title: engine.title, about: "", on: true }], models) };
    };
    const bare = await read(rows), full = await read([...rows, row("opus", "claude-opus-5-6", "Opus 5.6")]);
    ok("список моделей без строки «opus» не считается отставшим: подпись уровня и роль называют одну модель; модель, которую человек назвал сам, в списке не ищется", () => {
      assert.equal(bare.models.some((m) => m.value === "opus"), false);
      for (const c of [bare, full]) assert.equal(c.behind(...["tier:mid", "tier:top", "tier:low"].map((t) => c.now(t))), false, c.models[0]!.label);
      assert.deepEqual([bare, full].map((c) => c.models.find((m) => m.value === "tier:mid")!.label), ["Рабочая — сейчас Opus", "Рабочая — сейчас Opus 5.6"]);
      // прежняя версия по полному имени: в списке её нет и после перечитывания; обход идёт на выборе Джарвиса
      const own = full.now("claude-opus-5-5", "claude-opus-5-5");
      assert.equal(full.behind(own, { ...own, id: "morning", pick: view("morning").pick }), false);
      assert.equal(full.behind({ ...own, pick: view("work").pick }), true, "никем не названа — уровень теперь ведёт другая модель");
    });
  }

  ok("роли: «было → станет» совпадает с тем, что ядро запишет по «Разделить обязанности»; с одной подпиской делить нечего", () => {
    const s = settings(["claude", "codex", "antigravity"]);
    // Каталог ядра, записанный от руки: превью обязано сойтись с ним, а не с самим собой
    const has: Record<string, string[]> = { claude: ["top", "mid", "low"], codex: ["top", "mid"], antigravity: ["mid", "low"] };
    const core: RoleEngines = {
      on: () => ["claude", "codex", "antigravity"], leads: (id) => id !== "antigravity", has: (id, t) => has[id]!.includes(t),
      ref: (id, t) => (id === "claude" ? `tier:${t}` : `${id}/tier:${t}`), idOf: (m) => (m.includes("/") ? m.split("/")[0]! : "claude"), tierOf: (m) => TIERS.find((t) => m.endsWith(t)) ?? null,
    };
    const next = splitRoles({ mainEngine: "", roles: autoRoles() }, core)!;
    const rows = set.splitPreview(views(), s, MODELS, NAMES)!;
    const will = Object.fromEntries(rows.map((r) => [r.id, r.will]));
    assert.equal(next.inspect.model, "antigravity/tier:low");
    assert.equal(will.inspect, "Третья · C-low");
    assert.equal(next.review.model, "codex/tier:top");
    assert.equal(will.review, "Вторая · B-top");
    const lead = rows.find((r) => r.id === "lead")!;
    assert.deepEqual([lead.was, lead.will, lead.same, lead.spare], ["Первая · A-mid", "Первая · A-mid", true, "Вторая · B-mid"]);
    assert.deepEqual(next.lead.fallbacks, ["codex/tier:mid"]);
    // модель разговора та же, но запасные появятся — применять есть что; после применения уже нечего
    assert.equal(lead.noop, false);
    assert.ok(set.splitPreview(views(), { ...s, roles: next as Settings["roles"] }, MODELS, NAMES)!.every((r) => r.noop));
    for (const id of ROLES) if (id !== "consult") assert.equal(set.roleTarget(id, { ...s, roles: next as Settings["roles"] }, MODELS), roleRef(id, { mainEngine: "", roles: next }, core), id);
    assert.equal(set.splitPreview(views(), settings(["claude"]), MODELS, NAMES), null);
    // Ядро до ролей поля не шлёт: превью молчит, а не падает
    assert.equal(set.splitPreview(views(), { ...s, roles: undefined }, MODELS, NAMES), null);
  });

  ok("роли: меню — «Авто», дальше по подпискам уровни и модели; Джарвису — только те, что ведут разговор, консультанту — уровни", () => {
    const s = settings(["claude", "codex", "antigravity"]);
    const work = set.roleModelMenu(view("work"), s, MODELS, NAMES);
    assert.deepEqual(work.map((m) => m.value), ["", "tier:top", "tier:mid", "tier:low", "a-mid-1", "codex/tier:top", "codex/tier:mid", "antigravity/tier:mid", "antigravity/tier:low"]);
    assert.deepEqual([work[1]!.group, work.at(-1)!.group, work[1]!.badge], ["Первая", "Третья", "свой лимит"]);
    assert.ok(!set.roleModelMenu(view("lead"), s, MODELS, NAMES).some((m) => m.value.startsWith("antigravity/")));
    assert.deepEqual(set.roleModelMenu(view("consult"), s, MODELS, NAMES).map((m) => m.value), ["", "tier:top", "tier:mid", "tier:low"]);
    // одна подписка — без заголовков групп и без чужих моделей; выбранная, которой больше нет, остаётся на виду
    const one = set.roleModelMenu(view("work", { pick: { model: "codex/tier:mid", effort: "", fallbacks: [] } }), settings(["claude"]), MODELS.filter((m) => !m.value.startsWith("codex/")), NAMES);
    assert.ok(one.every((m) => !m.group));
    assert.deepEqual(one.slice(0, 2).map((m) => [m.value, m.label]), [["", "Авто"], ["codex/tier:mid", "Вторая · рабочая модель"]]);
  });

  ok("режимы запуска: пояснение называет программу этой модели, а без своей проверки — ядро; программа неизвестна — без имён", () => {
    const { engineList = [] } = settings(["claude", "codex"]);
    const list = MODELS.map((m) => ({ ...m, classifier: m.group === "Первая CLI" }));
    const hints = (model: string, models = list, engines = engineList) => set.modeOptions(set.programOf(model, engines, models)).map((m) => m.hint).join("; ");
    // полного имени запуска в списке нет: программа видна по приставке
    for (const model of ["tier:mid", "a-mid-1-20261101"]) assert.match(hints(model), /в настройках Первая CLI.*Первая CLI сам решает/, model);
    assert.match(hints("codex/b-mid-20261101"), /Jarvis положит карточкой\. Своей проверки у Вторая CLI нет/);
    assert.ok(!/Первая/.test(hints("codex/tier:mid")));
    // списка моделей ещё нет или ядро программ не прислало: никого не называем
    for (const said of [hints("codex/tier:mid", []), hints("tier:mid", [], [])]) assert.ok(!/CLI|Claude/.test(said), said);
  });

  ok("модель ведущего: у чужой программы до выбора сказано, что разговор начнётся заново; у своей, без разговора и с одной подпиской — ничего", () => {
    const s = settings(["claude", "codex"]);
    const items = set.roleModelMenu(view("lead"), s, MODELS, NAMES);
    const said = (talk: string | null, over = s) => set.leadTalkMenu(items, talk, over, MODELS, NAMES).filter((o) => /заново, с выжимкой/.test(`${o.group} ${o.hint}`)).map((o) => o.value);
    assert.deepEqual(said("a-mid-1"), ["codex/tier:top", "codex/tier:mid"]);
    // разговор ведёт вторая, основная — первая: заново его начнут и её модели, и «Авто»
    assert.deepEqual(said("codex/b-mid"), ["", "tier:top", "tier:mid", "tier:low", "a-mid-1"]);
    assert.deepEqual(said("codex/b-mid", { ...s, mainEngine: "codex" }), ["tier:top", "tier:mid", "tier:low", "a-mid-1"]);
    assert.deepEqual(said(null), []);
    const menu = set.leadTalkMenu(items, "a-mid-1", s, MODELS, NAMES);
    assert.deepEqual([menu[1]!.group, set.leadTalkMenu([menu[0]!], null, settings(["claude"]), MODELS, NAMES)[0]!.group], ["Первая", undefined]);
    assert.deepEqual([set.movesTalk("codex/tier:mid", "a-mid-1", s, MODELS), set.movesTalk("tier:top", "a-mid-1", s, MODELS)], [true, false]);
  });

  ok("роли: мышление — уровни выбранной модели, «Авто» называет, какое оно сейчас; снятый моделью уровень остаётся на виду", () => {
    const s = settings(["claude"]);
    const now = { engine: "claude", engineTitle: "Первая CLI", model: "a-mid-1", modelLabel: "A-mid", tier: "mid" as const, effort: "medium", effortFrom: "advice" as const };
    assert.deepEqual(set.roleEffortMenu(view("work", { now }), s, MODELS).map((m) => m.label), ["Авто — medium", "low", "medium", "high"]);
    // выбор владельца: «Авто» берётся из совета, а не из его же выбора
    const own = view("work", { pick: { model: "", effort: "max", fallbacks: [] }, now: { ...now, effort: "max", effortFrom: "owner" }, advice: "high — трудная работа" });
    assert.deepEqual(set.roleEffortMenu(own, s, MODELS).map((m) => m.value), ["", "low", "medium", "high", "max"]);
    assert.equal(set.roleEffortMenu(own, s, MODELS)[0]!.label, "Авто — high");
    assert.equal(set.roleNow(view("work", { now }), NAMES, true), "сейчас: Первая · A-mid · medium");
    assert.equal(set.roleNow(view("work", { now }), NAMES, false), "сейчас: A-mid · medium");
    assert.equal(set.roleNow(view("work", { now: { ...now, why: "бережёт остаток: недельный лимит 85 %" } }), NAMES, false), "сейчас: A-mid · medium — бережёт остаток: недельный лимит 85 %");
    assert.equal(set.roleNow(view("work"), NAMES, false), "сейчас: не на чем");
  });

  ok("подписка: состояние одной строкой и чем помочь — поставить, войти, спросить ещё раз", () => {
    const on = { on: true, card: true };
    const say = (st: EngineStatus | null, err: string | null = null, e = on) => { const r = set.engineState(e, st, err); return [r.text, r.need]; };
    assert.deepEqual(say(status()), ["Готова · Ultra plan · версия 2.1.0", null]);
    assert.deepEqual(say(status({ installed: false, version: null, account: null })), ["Программа не установлена", "install"]);
    assert.deepEqual(say(status({ account: null, auth: "Войди в Первую" })), ["Нужен вход", "login"]);
    assert.deepEqual(say(status({ account: null, login: { pending: true, error: null } })), ["Жду входа в браузере", null]);
    // программа не ответила: вход не поможет, даже когда версия известна и без ответа (у Claude она стоит вместе с ядром)
    for (const version of [null, "2.1.0"]) assert.deepEqual(say(status({ version, account: null, problem: "Программа не ответила" })), ["Программа не ответила", "retry"]);
    // сказала, что не вошла, — вход нужен, что бы ещё ни мешало
    assert.deepEqual(say(status({ account: null, auth: "Войди в Первую", problem: "нет Node" })), ["нет Node", "login"]);
    // вошла не тем способом: у программы со входом кнопкой карточки это видно по чужому аккаунту при названной причине
    assert.deepEqual(say(status({ setup: { install: "", login: null }, problem: "вход ключом API" })), ["вход ключом API", "login"]);
    assert.deepEqual(say(status({ problem: "нет Node" })), ["нет Node", "retry"]);
    assert.deepEqual(say(null, "ошибка 500"), ["Не отвечает: ошибка 500", "retry"]);
    // выключенная программа, о которой ядро не отвечает, — не поломка
    assert.deepEqual(say(null, "выключена", { on: false, card: true }), ["Выключена", null]);
    assert.deepEqual(say(null, null), ["Проверяю вход и версию…", null]);
    assert.equal(set.isReady(status({ problem: "вход устарел" })), false);
  });

  ok("подписка: выключение основной и последней говорит, что будет; лишняя выключается без вопроса", () => {
    const s = settings(["claude", "codex"]);
    assert.match(set.offWarning("claude", s, MODELS, [], NAMES)!, /перейдут на Вторая/);
    assert.equal(set.offWarning("codex", s, MODELS, views(), NAMES), null);
    const pinned = views().map((r) => (r.id === "review" ? { ...r, pick: { ...r.pick, model: "codex/tier:top" } } : r));
    assert.match(set.offWarning("codex", s, MODELS, pinned, NAMES)!, /Останутся без модели: «Приёмка»/);
    assert.match(set.offWarning("claude", settings(["claude"]), MODELS, [], NAMES)!, /не на чем/);
    assert.match(set.offWarning("claude", settings(["claude", "antigravity"]), MODELS, [], NAMES)!, /разговор не ведут/);
  });

  ok("первый запуск: «Начать» ждёт готовую отмеченную подписку и говорит, чего не хватает", () => {
    assert.equal(set.startProblem({ checking: false, ready: 1, picked: 1 }), null);
    assert.match(set.startProblem({ checking: false, ready: 2, picked: 0 })!, /Отметь хотя бы одну готовую/);
    assert.match(set.startProblem({ checking: true, ready: 0, picked: 0 })!, /Проверяю/);
    assert.match(set.startProblem({ checking: false, ready: 0, picked: 0 })!, /поставь программу или войди/);
  });

  {
    // Ответ карточки — от настоящего движка: программа стоит, а что она сказала о входе, меняется
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-panel-settings-"));
    for (const f of ["claude", "claude.cmd"]) fs.writeFileSync(path.join(bin, f), "");
    const after = async (said: Record<string, unknown> | Error) => {
      const st = await claudeSays({ accountInfo: async () => { if (said instanceof Error) throw said; return said; } }, { PATH: bin, PATHEXT: ".EXE;.CMD" }).status!();
      const card = { on: true, card: true };
      const { patch } = set.setupPlan([{ id: "claude", on: true }, { id: "codex", on: true }], { state: { claude: set.setupSays(card, st, null), codex: set.setupSays(card, status(), null) }, chosen: {}, again: false, mainPick: null, current: "claude" });
      return [set.engineState(card, st, null).need, patch];
    };
    const [key, provider, free, out, silent, inside] = [
      await after({ apiKeySource: "user", email: "you@example.com", subscriptionType: "Claude Pro" }), await after({ apiProvider: "bedrock" }), await after({ email: "you@example.com" }), await after({}),
      await after(new Error("нет ответа за 20 секунд")), await after({ email: "you@example.com", subscriptionType: "Claude Pro" }),
    ];
    fs.rmSync(bin, { recursive: true });
    ok("первый запуск: Claude с ключом API, чужим поставщиком или без подписки ответил, но не годится — карточка зовёт войти, «Начать» его выключает; не ответил — спросить ещё раз, настройка не тронута", () => {
      for (const [n, got] of Object.entries({ key, provider, free, out })) assert.deepEqual(got, ["login", { engines: { claude: { on: false } }, mainEngine: "codex" }], n);
      assert.deepEqual(silent, ["retry", { mainEngine: "codex" }]);
      assert.deepEqual(inside, [null, { mainEngine: "claude" }]);
    });
  }

  ok("первый запуск: ответившая и не отмеченная выключается, промолчавшая остаётся как была; повторный проход меняет только то, что человек тронул сам", () => {
    const list = [{ id: "a", on: true }, { id: "b", on: false }, { id: "c", on: false, lead: false }];
    const ready = { ready: true, checking: false, answered: true };
    const absent = { ...ready, ready: false };
    const silent = { ...absent, answered: false };
    const on = { on: true }, off = { on: false };
    const start = (state: set.SetupState, chosen: Record<string, boolean> = {}, o: { again?: boolean; mainPick?: string; current?: string | null } = {}) => {
      const p = set.setupPlan(list, { state, chosen, again: o.again ?? false, mainPick: o.mainPick ?? null, current: o.current === undefined ? "a" : o.current });
      return [p.picked.map((e) => e.id).join(" "), p.main?.id, p.patch];
    };
    assert.deepEqual(start({ a: ready, b: ready }), ["a b", "a", { engines: { b: on }, mainEngine: "a" }]);
    assert.deepEqual(start({ a: absent, b: ready }), ["b", "b", { engines: { a: off, b: on }, mainEngine: "b" }]);
    assert.deepEqual(start({ a: silent, b: ready }), ["b", "b", { engines: { b: on }, mainEngine: "b" }]);
    assert.deepEqual(start({ b: ready }), ["b", "b", { engines: { b: on }, mainEngine: "b" }]);
    assert.deepEqual(start({ a: ready, b: ready }, { a: false }), ["b", "b", { engines: { a: off, b: on }, mainEngine: "b" }]);
    assert.deepEqual(start({ a: ready, b: ready }, {}, { mainPick: "b" }), ["a b", "b", { engines: { b: on }, mainEngine: "b" }]);
    // не ведёт разговор — отметить можно, основной не станет
    assert.deepEqual(start({ a: absent, c: ready }), ["c", undefined, { engines: { a: off, c: on } }]);

    const again = { again: true };
    // ничего не тронуто — ничего не меняется: ни выключенная готовая, ни включённая с истёкшим входом, ни промолчавшая
    assert.deepEqual(start({ a: ready, b: ready }, {}, again), ["a", "a", {}]);
    assert.deepEqual(start({ a: absent, b: ready }, {}, again), ["a", "a", {}]);
    assert.deepEqual(start({ a: silent, b: ready }, {}, again), ["a", "a", {}]);
    // тронул человек — меняется ровно это, а основная — только если прежней больше нет среди отмеченных
    assert.deepEqual(start({ a: ready, b: ready }, { b: true }, again), ["a b", "a", { engines: { b: on } }]);
    assert.deepEqual(start({ a: absent, b: ready }, { a: false, b: true }, again), ["b", "b", { engines: { a: off, b: on }, mainEngine: "b" }]);
    assert.deepEqual(start({ a: ready, b: ready }, { b: true }, { again: true, mainPick: "b" }), ["a b", "b", { engines: { b: on }, mainEngine: "b" }]);
    // отметку включённой с истёкшим входом можно снять и вернуть; выключенную без входа не отметить
    const may = (id: string, state: set.SetupState, rerun: boolean) => set.setupMay(list.find((e) => e.id === id)!, state, rerun);
    assert.deepEqual([may("a", { a: absent }, true), may("a", { a: absent }, false), may("b", { b: absent }, true), may("b", { b: ready }, true)], [true, false, false, true]);
  });

  ok("папки: кавычки Проводника снимаются, повтор узнаётся без учёта регистра и последней черты, пустая строка — подсказка", () => {
    assert.deepEqual(set.addFolder(["C:\\A"], ' "D:\\Мои проекты" '), { next: ["C:\\A", "D:\\Мои проекты"] });
    assert.ok("error" in set.addFolder(["C:\\Work"], "c:/work/"));
    assert.ok("error" in set.addFolder([], "  "));
  });

  ok("папка памяти: выбор ждёт перезапуска и отменяется — кнопкой или прежним путём в поле; отмена возвращает настройку, а не путь", () => {
    const usual = { memory: "C:\\Jarvis\\agent", memoryFrom: "repo" as const };
    const own = { memory: "D:\\Память", memoryFrom: "settings" as const };
    assert.deepEqual(set.memoryPlan(usual, undefined), { pending: null, keep: "" });
    assert.deepEqual(set.memoryPlan(usual, "D:\\Не та"), { pending: "D:\\Не та", keep: "" });
    assert.deepEqual(set.memoryPlan(own, "d:/память/"), { pending: null, keep: "D:\\Память" });
    assert.deepEqual(set.memoryPlan(own, "D:\\Не та"), { pending: "D:\\Не та", keep: "D:\\Память" });
    // «Вернуть обычное место» тоже ждёт перезапуска и тоже отменяется
    assert.deepEqual(set.memoryPlan(own, undefined), { pending: "", keep: "D:\\Память" });
    // переменная окружения сильнее настройки: перезапуск ничего не изменит
    assert.equal(set.memoryPlan({ memory: "E:\\Env", memoryFrom: "env" }, "D:\\Не та").pending, null);

    assert.deepEqual(set.memoryChange(usual, undefined, ' "D:\\Новая" '), { dir: "D:\\Новая" });
    assert.deepEqual(set.memoryChange(usual, "D:\\Не та", "c:/jarvis/agent/"), { dir: "" });
    assert.deepEqual(set.memoryChange(own, "D:\\Не та", "D:\\Память"), { dir: "D:\\Память" });
    assert.match((set.memoryChange(usual, undefined, "C:\\Jarvis\\agent") as { error: string }).error, /и так лежит/);
    assert.ok("error" in set.memoryChange(usual, "D:\\Не та", "  "));
  });

  ok("папка памяти: папка проекта узнаётся по пути в любом виде — ведущие будут писать в неё без карточек; соседняя и пустая строка — нет", () => {
    const list = [{ name: "Магазин", path: "C:\\Projects\\Shop" }, { name: "Без папки", path: null }];
    assert.equal(set.memoryProject('"c:/projects/shop/"', list), "Магазин");
    for (const raw of ["C:\\Projects\\Shop2", "C:\\Projects", "", "  "]) assert.equal(set.memoryProject(raw, list), null, raw);
  });

  ok("обновления: отстала, последняя, не проверено; время проверки словами", () => {
    const i: UpdateItem = { id: "codex", title: "Вторая", installed: "1.0", latest: "1.1", tested: null, behind: true, major: false, command: "", notesUrl: "", note: null };
    assert.equal(set.updateState(i).text, "вышла новая");
    assert.equal(set.updateState({ ...i, behind: false }).text, "последняя");
    assert.equal(set.updateState({ ...i, behind: false, latest: null }).text, "не проверено");
    assert.equal(set.updateState({ ...i, behind: false, installed: null }).text, "версия не определена");
    const now = new Date(2030, 0, 1, 15, 0).getTime();
    assert.equal(set.dayTime(new Date(2030, 0, 1, 14, 5).getTime(), now), "сегодня в 14:05");
    assert.equal(set.dayTime(new Date(2029, 11, 31, 9, 20).getTime(), now), "вчера в 09:20");
    assert.equal(set.dayTime(new Date(2029, 11, 12, 18, 0).getTime(), now), "12.12 в 18:00");
  });
}
