// Кто на чём работает: подписка и модель каждой роли, порог лимита, резерв, карточка вместо самовольного подъёма,
// утренний обход и консультант. Программы подменены. Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SettingsPatch } from "../contract.ts";
import { Control } from "../control.ts";
import { claude, claudeTierRef } from "../engines/claude.ts";
import { type EngineMode, levelModes } from "../engines/modes.ts";
import type { Tier } from "../engines/tiers.ts";
import type { Engine } from "../engines/types.ts";
import { failCode } from "../errors.ts";
import { ROLES } from "../roles.ts";
import { DEFAULT_SETTINGS, loadSettings, type Settings, TIERS_REV } from "../schedule.ts";
import { applySettings } from "../settings-patch.ts";
import { code, emptyServices, endTurn, type FakeSession, init, jarvisTools, multiSdk, ok, picks, reply, say, snap, tick, until } from "./kit.ts";

/** Программа на подменённом SDK: модели «<id>-top», «<id>-mid», «<id>-low». */
function program(id: string, q: Engine["query"], traits: Partial<Engine["traits"]> = {}, over: Partial<Engine> = {}): Engine {
  const tiers: Tier[] = ["top", "mid", "low"];
  const tierOf = (m: string) => tiers.find((t) => m === `${id}-${t}`) ?? null;
  return {
    id, title: `${id.toUpperCase()} CLI`, account: `${id.toUpperCase()} Sub`,
    traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: false, projectRules: false, ...traits },
    resolve: (n) => (tierOf(n) ? n : null), tierOf, tierModel: (t) => `${id}-${t}`,
    models: async () => tiers.map((t) => ({ id: `${id}-${t}`, title: `${id} ${t}`, hint: "", efforts: ["low", "high"], tier: t })),
    efforts: () => ["low", "high"], available: async () => ({ ok: true }), query: q, ...over,
  };
}

const HOUR = 3600e3;
const FAST: EngineMode = { id: "fast", group: "speed", title: "Быстро", hint: "", scope: "turn", usage: "heavy", money: "possible", known: true };

/** Ядро с тремя программами: Claude, CX (умеет всё) и GM (только исполнитель); OFF выключена. Настройки правятся настоящей правкой. */
function stand(root: string, over: Partial<Settings> = {}) {
  const dir = fs.mkdtempSync(path.join(root, "demo-"));
  const [cs, xs, gs] = [multiSdk(), multiSdk(), multiSdk()];
  const settings: Settings = { ...structuredClone(DEFAULT_SETTINGS), setupDone: true, autoChainLimit: 50, engines: { cx: { on: true }, gm: { on: true } }, ...over };
  const disk: Settings[] = [];
  /** Израсходовано, %: недельный лимит Claude, подписка CX, свой лимит старшей Claude. */
  const asked = { n: 0 };
  const spent: { claude: number; cx: number; top: number | null } = { claude: 10, cx: 10, top: null };
  const c: Control = new Control({
    emit: () => undefined, projects: () => [{ id: "doc:demo", name: "Demo", kind: "documents", status: "active", path: dir }] as any[], ...emptyServices,
    settings: () => settings, applySettings: async (b) => (await patch(b), settings), query: cs.q, persist: false, reportGapMs: 0,
    weeklyLimitPct: () => spent.claude, modelLimitPct: (n: string) => (n === "Fable" ? spent.top : null),
    engineLimits: () => [{
      engine: "cx", title: "CX CLI", account: "CX Sub", name: "CX", guardPct: 90, probe: { running: false, lastError: null, lastAt: null },
      groups: [{ group: "CX", models: ["cx/cx-top", "cx/cx-mid", "cx/cx-low"], windows: [{ window: "weekly", label: "неделя", pct: spent.cx, at: Date.now(), resetsAt: Date.now() + 24 * HOUR, ms: null, fresh: true, history: [] }] }],
    }] as any[],
    engines: [claude({ query: cs.q }), program("cx", xs.q, { subagents: true }, { ask: async () => void asked.n++, modes: () => [...levelModes(["low", "high", "ultra"]).map((m) => ({ ...m, off: undefined })), FAST], guardPct: 90, limits: async () => [] }), program("gm", gs.q, { lead: false }), program("off", xs.q)],
  });
  const patch = (b: SettingsPatch) =>
    applySettings({
      settings, control: c, consultants: { has: () => false, hasEffort: () => false, canDraft: () => false }, limits: async () => undefined, arsenal: async () => undefined,
      folders: async () => undefined, changed: () => undefined, save: (s) => void disk.push(structuredClone(s)),
    }, b);
  const said = (b: unknown) => patch(b as SettingsPatch).then(() => "принято", (e: Error) => `${failCode(e)} ${e.message}`);
  const workers = () => [...c.runs.values()].filter((r) => r.kind === "worker");
  const cards = () => c.jarvis().items.filter((x) => x.k === "proposal") as any[];
  /** Поручение ведущего: модель запуска, «карточка <модель>» или «нет», и слова ядра. Запущенный сразу снят: папка одна. */
  const order = async (role: string, model?: string, morning = false, want: Record<string, unknown> = {}) => {
    const [n, k] = [workers().length, cards().length];
    const text = (c as any).dispatchFromJarvis(c.jarvis(), { project: "Demo", role, task: `Задача ${n}-${k} для роли ${role}`, ...(model ? { model } : {}), ...want }, morning) as string;
    await tick();
    const w = workers()[n];
    w?.stop();
    await tick();
    return { on: w?.model ?? (cards().length > k ? `карточка ${cards().at(-1).model}` : "нет"), text };
  };
  const gate = (tool: string, input: Record<string, unknown>, morning = false) => {
    const v = (c as any).jarvisGate(`mcp__jarvis__${tool}`, input, morning);
    return v?.card ? `карточка: ${v.card.title}` : v?.behavior === "deny" ? "отказ" : "сразу";
  };
  const talk = async () => {
    const run = c.sendJarvis("Начало разговора");
    const lead = (): FakeSession | undefined => [...cs.sessions, ...xs.sessions].findLast((s) => s.options?.mcpServers?.jarvis);
    await until(() => !!lead());
    init(lead()!, "lead");
    await tick();
    return { run, s: lead()! };
  };
  const stop = async () => {
    for (const r of c.runs.values()) r.stop();
    await tick();
  };
  return { c, dir, settings, disk, spent, asked, said, workers, order, gate, talk, stop, cs, xs, gs };
}

const JOBS = ["work", "plan", "inspect", "review"] as const;

export async function roles() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-roles-"));
  try {
    await subscriptions(root);
    await limitsOfRole(root);
    await patches(root);
    await ownHands(root);
    await morning(root);
    await consultant(root);
    migration(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Одна подписка держит всё; развели роли — каждая на своей; ни одной — везде одни и те же слова. */
async function subscriptions(root: string) {
  const t = stand(root, { engines: { claude: { on: false }, cx: { on: true } } });
  await t.c.models();
  const { run } = await t.talk();
  const ran: string[] = [];
  for (const role of JOBS) ran.push((await t.order(role)).on);
  const helper = t.c.createLead({ name: "Пятница" });
  const manual = t.c.startWorker({ projectId: "doc:demo", task: "Ручная правка", model: "", mode: "auto" });
  await tick();
  ok("подписка одна, и это не Claude: разговор, работа, план, разведка, приёмка, помощник, обход и ручная сессия идут на ней, Claude не вызван", () => {
    assert.equal(run.model, "cx/cx-mid");
    assert.deepEqual(ran, ["cx/cx-mid", "cx/cx-mid", "cx/cx-low", "cx/cx-top"]);
    assert.deepEqual([helper.model, manual.model, t.c.morningModel()], ["cx/tier:mid", "cx/cx-mid", "cx/cx-mid"]);
    assert.equal(t.cs.sessions.length, 0);
  });
  const foreign = await t.order("work", "tier:mid");
  manual.stop();
  await t.said({ engines: { claude: { on: true }, gm: { on: true } } });
  await t.said({ roles: { work: { model: "gm/tier:mid" }, plan: { model: "tier:mid" }, inspect: { model: "gm/tier:low" }, review: { model: "cx/tier:mid" } } });
  const past = t.c.runRoute({ model: "cx/cx-mid", mode: "auto", fallbacks: [], resumes: { tokens: null } as any });
  const split: string[] = [];
  for (const role of JOBS) split.push((await t.order(role)).on);
  ok("роли разведены по подпискам: каждая идёт на своей; названная модель выключенной программы — отказ, а не тихая подмена", () => {
    assert.deepEqual(split, ["gm/gm-mid", "opus", "gm/gm-low", "cx/cx-mid"]);
    assert.equal(foreign.on, "нет");
    assert.match(foreign.text, /^Не отправил: модель «tier:mid» недоступна/);
  });
  ok("разговор из истории Claude Code чужая программа не продолжает: отказ до запуска", () => assert.match(past.why, /продолжает только модель Claude/));
  const engine = t.c.engines.get("cx")!;
  Object.defineProperty(engine, "minEffort", { get: () => t.settings.engineMinEffort.cx ?? "high" });
  let levels = ["medium", "high", "xhigh"];
  engine.modes = () => levelModes([...levels, "ultra", "persistent"]).map(m => ({ ...m, off: undefined }));
  const menu = await t.c.models();
  ok("минимум программы действует и на резерве, не выбирает платные уровни и не меняет Claude", () => {
    assert.deepEqual(menu.find(m => m.value === "cx/tier:mid")?.efforts, ["high", "xhigh", "ultra", "persistent"]);
    for (const [have, asked, expected] of [
      [["medium", "high", "xhigh"], "medium", "high"],
      [["medium", "high", "xhigh"], "xhigh", "xhigh"],
      [["max", "medium", "xhigh"], "default", "xhigh"],
      [["medium", "low"], "low", "medium"],
      [["medium", "low"], "high", "medium"],
      [[], "", null],
    ] as const) {
      levels = [...have];
      assert.equal(t.c.roles.effort("work", "cx/cx-mid", asked), expected);
    }
    assert.equal(t.c.roles.effort("work", "opus", "medium"), "medium");
  });
  levels = ["medium", "high", "xhigh"];
  assert.match(await t.said({ engineMinEffort: { cx: "ultra" } }), /^400/);
  assert.equal(await t.said({ engineMinEffort: { cx: "xhigh" } }), "принято");
  assert.equal(t.c.roles.effort("service", "cx/cx-mid"), "xhigh");
  await t.stop();

  const none = stand(root, { engines: { claude: { on: false } } });
  await none.c.models();
  const words = (fn: () => unknown) => {
    try {
      return String(fn());
    } catch (e) {
      return (e as Error).message;
    }
  };
  ok("ни одной подписки: запуск и помощник просят её подключить, сводки и обход ждут, программы не вызваны", () => {
    assert.match(words(() => none.c.startWorker({ projectId: "doc:demo", task: "Без подписки", model: "", mode: "auto" })), /^Подключи подписку/);
    assert.match(words(() => none.c.createLead({ name: "Среда" })), /^Подключи подписку/);
    assert.match(none.c.serviceWait() ?? "", /^ждут подписку/);
    assert.match(none.c.morningWait() ?? "", /^ждёт подписку/);
    assert.equal(none.cs.sessions.length + none.xs.sessions.length + none.gs.sessions.length, 0);
  });
  await none.stop();
  const deaf = stand(root, { engines: { claude: { on: false }, gm: { on: true } } });
  await deaf.c.models();
  ok("подписка только на исполнителя: основной для разговора она не становится", () => assert.equal(deaf.c.roles.main(), null));
}

/** Порог и квота — по программе самой роли; дорогая модель без слова владельца не запускается. */
async function limitsOfRole(root: string) {
  const t = stand(root, { limitGuardPct: 85, roles: picks({ plan: { model: "cx/tier:mid" } }) });
  await t.c.models();
  const calm = { work: (await t.order("work")).on, plan: (await t.order("plan")).on, inspect: (await t.order("inspect")).on, service: t.c.roleFree("service") };
  t.spent.claude = 97;
  const claude = { work: (await t.order("work")).on, plan: (await t.order("plan")).on, inspect: (await t.order("inspect")).on, service: t.c.roleFree("service"), morning: t.c.morningModel(), named: (await t.order("work", "tier:mid")).on };
  Object.assign(t.spent, { claude: 10, cx: 92 });
  const cx = { work: (await t.order("work")).on, plan: (await t.order("plan")).on };
  t.settings.engineGuards = { cx: 95 };
  const moved = (await t.order("plan")).on;
  ok("порог лимита держит роли своей программы: они идут на лёгкой модели или ждут клика, сводки ждут; роли другой программы не замечают; порог программы двигает владелец", () => {
    assert.deepEqual(calm, { work: "opus", plan: "cx/cx-mid", inspect: "sonnet", service: true });
    assert.deepEqual(claude, { work: "sonnet", plan: "cx/cx-mid", inspect: "sonnet", service: false, morning: "sonnet", named: "opus" });
    assert.deepEqual(cx, { work: "opus", plan: "карточка cx/tier:low" });
    assert.equal(moved, "cx/cx-mid");
  });
  t.settings.engineGuards = {};
  Object.assign(t.spent, { cx: 10 });

  t.c.quota.set("claude", Date.now() + HOUR);
  t.settings.roles.lead.fallbacks = ["gm/tier:mid"];
  const alone = await t.order("work");
  t.settings.roles.service.model = "cx/tier:low";
  t.c.quota.set("cx", Date.now() + HOUR);
  const service = await t.c.roles.ask({ prompt: "Сводка", cwd: root } as any).then(() => "ушла", (e: Error) => e.message);
  t.c.quota.set("cx", 0);
  t.settings.roles.work.fallbacks = ["tier:low", "cx/tier:top", "gm/tier:mid"];
  t.settings.roles.inspect.fallbacks = ["gm/tier:low"];
  const spare = await t.order("work");
  const own = await t.order("inspect", undefined, true);
  t.c.quota.set("claude", 0);
  t.settings.engines = { claude: { on: false }, cx: { on: true }, gm: { on: true } };
  t.settings.roles.work.model = "tier:mid";
  const off = await t.order("work");
  const offNamed = await t.order("work", "opus");
  t.settings.roles.work.model = "cx/nope";
  const typo = await t.order("work");
  ok("резерв берётся у самой роли и не дороже выбора; без него — отказ со сроком сброса; названную ведущим модель и опечатку резерв не прячет", () => {
    assert.equal(alone.on, "нет");
    assert.match(alone.text, /исчерпан, ядро ждёт сброса до /);
    assert.match(service, /^Сводки: .*исчерпан/);
    assert.equal(t.asked.n, 0, "служебный вызов при исчерпанном лимите не уходит");
    assert.deepEqual([spare.on, off.on], ["gm/gm-mid", "gm/gm-mid"]);
    assert.match(spare.text, /идёт резерв gm\/tier:mid/);
    assert.deepEqual([offNamed.on, typo.on, own.on], ["нет", "нет", "нет"], "обход без владельца на резерв не переезжает");
  });
  await t.stop();

  // Старшая модель: свой порог, цена сверх подписки
  const d = stand(root, { topGuardPct: 80, roles: picks({ work: { model: "cx/tier:mid" } }) });
  await d.c.models();
  const [free, above] = [(await d.order("work", "tier:top")).on, (d.spent.top = 85, (await d.order("work", "tier:top")).on)];
  const top = d.c.startWorker({ projectId: "doc:demo", task: "Разбор на старшей", model: "tier:top", mode: "auto", role: "work", parentRunId: d.c.jarvis().id } as any);
  const go = () => d.gate("message_worker", { runId: top.id, text: "продолжай" });
  top.stop();
  await tick();
  const again = go();
  d.spent.top = 50;
  const calmAgain = go();
  d.c.engines.get("cx")!.paid = (m) => (m === "cx-top" ? "за деньги" : null);
  const paid = [(await d.order("review")).on, (await d.order("work", "cx/tier:top")).on, d.gate("self_config", { roles: { work: { model: "cx/tier:top" } } })];
  d.settings.roles.review.model = "cx/tier:top";
  const chosen = (await d.order("review")).on;
  d.settings.roles.work.model = "cx/tier:top";
  d.c.engines.get("cx")!.paid = (m) => (m === "cx-mid" ? "за деньги" : null);
  const cheaper = d.gate("self_config", { roles: { work: { model: "cx/tier:mid" } } });
  d.settings.roles.work.model = "cx/tier:mid";
  d.c.engines.get("cx")!.paid = undefined;
  ok("старшая модель: выше её порога запуск и продолжение — карточкой; платную сверх подписки ведущий сам не берёт, выбранная владельцем для роли идёт", () => {
    assert.deepEqual([free, above], ["fable", "карточка tier:top"]);
    assert.deepEqual([again, calmAgain], [`карточка: Продолжить исполнителя «${top.title}»`, "сразу"]);
    assert.notEqual(paid[0], "cx/cx-top");
    assert.equal(paid[1], "карточка cx/tier:top");
    assert.match(paid[2]!, /^карточка/);
    assert.equal(chosen, "cx/cx-top");
    assert.match(cheaper, /^карточка/, "уровнем ниже, но за деньги — тоже слово владельца");
  });

  d.settings.autonomy = "propose";
  const propose = [(await d.order("work")).on, (await d.order("inspect")).on];
  d.settings.autonomy = "inspect";
  const inspect = [(await d.order("work")).on, (await d.order("inspect")).on];
  d.settings.autonomy = "delegate";
  ok("«спрашивать всё» — любой запуск карточкой, «только разведка» — правки карточкой, разведка сразу", () => {
    assert.deepEqual(propose, ["карточка cx/tier:mid", "карточка tier:low"]);
    assert.deepEqual(inspect, ["карточка cx/tier:mid", "sonnet"]);
  });

  d.settings.jarvisAccess = "turbo";
  const costly = [(await d.order("work", undefined, false, { effort: "ultra" })).on, (await d.order("work", undefined, false, { speed: "fast" })).on];
  d.settings.roles.work.effort = "ultra";
  costly.push((await d.order("work")).on);
  ok("дорогой уровень мышления и быстрый режим ведущий сам не включает и на Турбо; поставленный владельцем для роли идёт", () => {
    assert.deepEqual(costly, ["карточка cx/tier:mid", "карточка cx/tier:mid", "cx/cx-mid"]);
  });

  // Карточка легла на одних условиях, а клик пришёл на других
  Object.assign(d.settings, { autonomy: "propose", jarvisAccess: "normal" });
  await d.order("inspect");
  const card = d.c.jarvis().items.findLast((x) => x.k === "proposal")!;
  const n = d.workers().length;
  d.settings.jarvisAccess = "turbo";
  const stale = code(() => d.c.answerProposal(d.c.jarvis().id, card.id, true, {}));
  const kept = d.workers().length;
  d.c.answerProposal(d.c.jarvis().id, card.id, true, {});
  ok("допуск сменился, пока карточка ждала: первый клик не запускает, а показывает новые условия, второй запускает", () => {
    assert.deepEqual([stale, kept, d.workers().length], [409, n, n + 1]);
  });
  await d.stop();

  // Предел шагов: продолжать ли исполнителя самому — таблица по причинам
  const cut = stand(root, { limitGuardPct: 85 });
  await cut.c.models();
  const w = cut.c.startWorker({ projectId: "doc:demo", task: "Долгая правка", model: "tier:mid", mode: "auto", role: "work", parentRunId: cut.c.jarvis().id } as any) as any;
  const plan = (loop: string | null = null, streak = 0) => (cut.c as any).cutPlan(w, loop, streak).act;
  const act: Record<string, string> = { "обычный": plan(), "зациклился": plan("одно и то же"), "много раз подряд": plan(null, 99) };
  cut.settings.autoChainLimit = 0;
  act["автоцепочка выключена"] = plan();
  cut.settings.autoChainLimit = 5;
  cut.spent.claude = 90;
  act["порог лимита"] = plan();
  cut.spent.claude = 10;
  cut.c.quota.set("claude", Date.now() + HOUR);
  act["лимит исчерпан"] = plan();
  cut.c.quota.set("claude", 0);
  w.softStop = { kind: "lead", at: 1, why: "смена плана" };
  act["мягко остановлен"] = plan();
  ok("исполнитель упёрся в предел шагов: ядро продолжает его само, только пока это не зацикливание, не против слова владельца и не у края лимита", () => {
    assert.deepEqual(act, { "обычный": "resume", "зациклился": "wrap", "много раз подряд": "wrap", "автоцепочка выключена": "wrap", "порог лимита": "wrap", "лимит исчерпан": "report", "мягко остановлен": "report" });
  });
  await cut.stop();
}

/** Правка настроек: отказ не оставляет следа ни в памяти, ни на диске. */
async function patches(root: string) {
  const t = stand(root);
  await t.c.models();
  const before = structuredClone(t.settings);
  const refused: Record<string, unknown> = {
    "опечатка в модели": { roles: { lead: { model: "opsu" } } },
    "выключенная программа": { roles: { work: { model: "off/tier:mid" } } },
    "ведущий на программе без разговора": { roles: { lead: { model: "gm/tier:mid" } } },
    "обход на старшей": { roles: { morning: { model: "tier:top" } } },
    "сводки на программе без служебных вызовов": { roles: { service: { model: "gm/tier:low" } } },
    "чужое мышление": { roles: { work: { effort: "ultra" } } },
    "резерв с опечаткой": { roles: { work: { fallbacks: ["cx/tier:huge"] } } },
    "неизвестная роль": { roles: { boss: { model: "" } } },
    "основная — выключенная": { mainEngine: "off" },
    "основная — без разговора": { mainEngine: "gm" },
    "верное рядом с неверным": { limitGuardPct: 70, roles: { work: { model: "cx/tier:mid" }, lead: { model: "opsu" } } },
  };
  const said: string[] = [];
  for (const b of Object.values(refused)) said.push(await t.said(b));
  const after = structuredClone(t.settings);
  const good = await t.said({ mainEngine: "cx", roles: { work: { model: "gm/tier:mid", fallbacks: ["tier:mid"] } } });
  ok("правка ролей с ошибкой отклоняется целиком: память и файл настроек прежние; верная записана", () => {
    Object.keys(refused).forEach((what, i) => assert.match(said[i]!, /^400 /, what));
    assert.deepEqual(after, before);
    assert.equal(t.disk.length, 1);
    assert.equal(good, "принято");
    assert.deepEqual([t.disk[0]!.mainEngine, t.disk[0]!.roles.work.model, t.disk[0]!.roles.work.fallbacks], ["cx", "gm/tier:mid", ["tier:mid"]]);
  });
  await t.stop();
}

/** Джарвис сам себе полномочий не добавляет: дороже, другая программа, больше свободы — клик владельца, ночью — отказ. */
async function ownHands(root: string) {
  const t = stand(root, { autonomy: "propose", autoChainLimit: 3, limitGuardPct: 80 });
  await t.c.models();
  t.settings.morning.enabled = false;
  const set = (model: string) => void (t.settings.roles = picks(Object.fromEntries(ROLES.map((id) => [id, { model }]))));
  const both = (input: Record<string, unknown>) => [t.gate("self_config", input), t.gate("self_config", input, true)];
  set("tier:low");
  const up = ROLES.map((id) => [id, both({ roles: { [id]: { model: "tier:mid" } } })] as const);
  const moved = ROLES.filter((id) => id !== "consult").map((id) => [id, both({ roles: { [id]: { model: "cx/tier:low" } } })] as const);
  const old = both({ jarvisModel: "tier:top" });
  set("tier:mid");
  const down = ROLES.map((id) => [id, both({ roles: { [id]: { model: "tier:low", effort: "low" } } })] as const);
  const freedom = [{ autonomy: "delegate" }, { autoChainLimit: 9 }, { limitGuardPct: 99 }, { morningEnabled: true }].map((x) => [JSON.stringify(x), both(x)] as const);
  ok("self_config: дороже или на другой программе — карточка владельца по каждой роли, в утреннем обходе отказ; дешевле — сразу; больше свободы — тоже карточка", () => {
    for (const [id, v] of up) assert.deepEqual(v, ["карточка: Поднять уровень модели роли", "отказ"], id);
    for (const [id, v] of moved) assert.deepEqual(v, ["карточка: Сменить программу роли", "отказ"], id);
    assert.deepEqual(old, ["карточка: Поднять уровень модели роли", "отказ"]);
    for (const [id, v] of down) assert.deepEqual(v, ["сразу", "сразу"], id);
    for (const [what, v] of freedom) assert.deepEqual(v, ["карточка: Поднять автономность Джарвиса", "отказ"], what);
  });
  await t.stop();
}

/** Утренний обход идёт без владельца: ничего дорогого, ничего не пишет, чужой программе ничего не отдаёт. */
async function morning(root: string) {
  const t = stand(root, { roles: picks({ lead: { model: "tier:top" } }) });
  await t.c.models();
  const model = t.c.morningModel();
  const [top, work, foreign, look] = [await t.order("inspect", "tier:top", true), await t.order("work", undefined, true), await t.order("inspect", "gm/tier:low", true), await t.order("inspect", undefined, true)];
  const w = t.c.startWorker({ projectId: "doc:demo", task: "Правки владельца", model: "tier:mid", mode: "auto", role: "work", parentRunId: t.c.jarvis().id } as any);
  await until(() => t.cs.sessions.some((s) => s.prompts[0]?.includes("Правки владельца")));
  const ws = t.cs.sessions.find((s) => s.prompts[0]?.includes("Правки владельца"))!;
  init(ws, "w");
  reply(ws, say("Сделал."));
  await endTurn(ws);
  const n = ws.prompts.length;
  const reader = t.c.startWorker({ projectId: "doc:demo", task: "Разведка на старшей", model: "tier:top", mode: "default", role: "inspect", parentRunId: t.c.jarvis().id } as any);
  await until(() => t.cs.sessions.some((s) => s.prompts[0]?.includes("Разведка на старшей")));
  const rs = t.cs.sessions.find((s) => s.prompts[0]?.includes("Разведка на старшей"))!;
  init(rs, "r");
  reply(rs, say("Посмотрел."));
  await endTurn(rs);
  const m = rs.prompts.length;
  void t.c.morningStart("Обход", () => undefined);
  await until(() => t.cs.sessions.some((s) => s !== ws && s.options?.mcpServers?.jarvis && s.prompts.some((p) => p.includes("Обход"))));
  const night = t.cs.sessions.findLast((s) => s.options?.mcpServers?.jarvis)!;
  init(night, "night");
  await tick();
  const told = (await jarvisTools(night).message_worker.handler({ runId: w.id, text: "Поправь ещё" }, {})).content[0].text as string;
  await jarvisTools(night).message_worker.handler({ runId: reader.id, text: "Посмотри ещё" }, {});
  await tick();
  ok("утренний обход идёт не на старшей, старшую и чужую программу не запускает и не продолжает, правки кладёт карточкой и исполнителя с правками не продолжает", () => {
    assert.equal(model, "opus");
    assert.deepEqual([top.on, foreign.on], ["нет", "нет"]);
    assert.match(work.on, /^карточка /);
    assert.equal(look.on, "sonnet");
    assert.deepEqual([ws.prompts.length, rs.prompts.length], [n, m], told);
  });
  await t.stop();
  t.c.quota.set("claude", Date.now() + HOUR);
  const was = t.cs.sessions.length + t.xs.sessions.length;
  let done: boolean | null = null;
  await t.c.morningStart("Обход при закрытом лимите", (good) => (done = good));
  ok("лимит исчерпан: обход не начинается и не считается сделанным", () => {
    assert.deepEqual([done, t.cs.sessions.length + t.xs.sessions.length], [false, was]);
  });
  await t.stop();
}

/** Консультант старшей модели: счётчик на задачу, порог, кто его зовёт. */
async function consultant(root: string) {
  const t = stand(root, { topGuardPct: 80, consultCap: 2 });
  await t.c.models();
  const start = async (model: string, role: "work" | "inspect") => {
    const run = t.c.startWorker({ projectId: "doc:demo", task: `Почини кассу ${model} ${role}`, model, mode: role === "work" ? "auto" : "default", role });
    await until(() => t.cs.sessions.some((s) => s.prompts[0]?.includes(`${model} ${role}`)));
    return { run, s: t.cs.sessions.at(-1)! };
  };
  const scout = await start("tier:mid", "inspect");
  scout.run.stop();
  const onTop = await start("tier:top", "work");
  onTop.run.stop();
  await tick();
  const w = await start("tier:mid", "work");
  init(w.s, "w");
  await tick();
  let n = 0;
  const opts = () => ({ signal: new AbortController().signal });
  const call = async (tool_input: Record<string, unknown>, sub = false, tool_name = "Agent") => {
    const id = `t${++n}`;
    const o = await w.s.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: id, ...(sub ? { agent_id: "a1" } : {}) }, id, opts());
    const no = o.hookSpecificOutput?.permissionDecision === "deny";
    if (!no && !sub) await w.s.options.hooks.PostToolUse[0].hooks[0]({ hook_event_name: "PostToolUse", tool_name, tool_input, tool_response: {}, tool_use_id: id }, id, opts());
    return no ? String(o.hookSpecificOutput.permissionDecisionReason) : "можно";
  };
  const ask = { subagent_type: "consultant", prompt: "Как лучше?" };
  const got: Record<string, string> = {
    "обычный субагент": await call({ subagent_type: "Explore", prompt: "найди" }),
    "из субагента": await call(ask, true),
    "первый": await call({ ...ask, name: "советчик" }),
  };
  t.spent.top = 85;
  got["выше порога"] = await call(ask);
  t.spent.top = 50;
  got["второй — субагент на старшей"] = await call({ subagent_type: "general-purpose", model: "fable", prompt: "вопрос" });
  got["третий"] = await call(ask);
  got["третий сообщением"] = await call({ to: "советчик", message: "а если так?" }, false, "SendMessage");
  const back = stand(root, { consultCap: 2 });
  back.c.restoreAll([snap(w.run)]);
  w.run.sendSystem("Продолжай.");
  await tick();
  got["после автопродолжения"] = await call(ask);
  w.run.send("owner", "Теперь почини склад");
  await tick();
  got["новая задача"] = await call(ask);
  t.settings.consultCap = 0;
  got["выключен"] = await call(ask);
  ok("консультант старшей модели есть только у работы на рабочей; два зова на задачу, счёт переживает перезапуск и не сбрасывается автопродолжением; выше порога, из субагента и при нуле — отказ", () => {
    assert.equal(w.s.options.agents?.consultant?.model, "fable");
    for (const x of [scout, onTop]) assert.equal(x.s.options.agents?.consultant, undefined);
    const free = ["обычный субагент", "первый", "второй — субагент на старшей", "новая задача"];
    for (const [what, v] of Object.entries(got)) free.includes(what) ? assert.equal(v, "можно", what) : assert.notEqual(v, "можно", what);
    assert.match(got["выше порога"]!, /85 % не ниже порога/);
    assert.match(got["третий"]!, /исчерпаны/);
    assert.equal(back.c.runs.get(w.run.id)!.view().consults?.used, 2);
  });

  // Старшая программы платная сверх подписки: сама она консультантом не становится
  t.c.engines.get("cx")!.paid = (m) => (m === "cx-top" ? "за деньги" : null);
  const cx = t.c.startWorker({ projectId: "doc:demo", task: "Правка на CX", model: "cx/tier:mid", mode: "auto" });
  w.run.stop();
  await until(() => t.xs.sessions.some((s) => s.prompts[0]?.includes("Правка на CX")));
  const s = t.xs.sessions.at(-1)!;
  init(s, "cx");
  await tick();
  t.settings.consultCap = 2;
  const o = await s.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: ask, tool_use_id: "p1" }, "p1", opts());
  ok("старшая, которая стоит денег сверх подписки, консультантом сама не работает", () => {
    assert.equal(cx.model, "cx/cx-mid");
    assert.equal(s.options.agents?.consultant, undefined);
    assert.match(String(o.hookSpecificOutput?.permissionDecisionReason), /за деньги/);
  });
  await t.stop();
  await back.stop();
}

/** Старый файл настроек: выбор владельца переезжает на роли, полномочия не меняются. */
function migration(root: string) {
  const file = path.join(root, "settings.json");
  const old = {
    tiersRev: TIERS_REV, jarvisModel: "codex/tier:mid", jarvisFallbacks: ["tier:mid"], inspectModel: "haiku", jarvisEffort: "high", workerEffort: "xhigh", inspectEffort: "low",
    morning: { enabled: true, time: "07:15" }, autonomy: "propose", limitGuardPct: 66, consultCap: 1, autoChainLimit: 7, webDomains: ["docs.example"], engines: { codex: { on: true } },
  };
  fs.writeFileSync(file, JSON.stringify(old));
  const s = loadSettings({ file, migrate: claudeTierRef });
  ok("старый файл настроек: модель, мышление и резервы владельца переезжают на роли, автономность, пороги и выключатели прежние, рядом копия", () => {
    assert.deepEqual([s.roles.lead.model, s.roles.lead.effort, s.roles.lead.fallbacks], ["codex/tier:mid", "high", ["tier:mid"]]);
    assert.deepEqual([s.roles.inspect.model, s.roles.work.effort, s.roles.work.fallbacks], ["haiku", "xhigh", ["tier:mid"]]);
    assert.deepEqual([s.mainEngine, s.setupDone, s.autonomy, s.limitGuardPct, s.consultCap, s.autoChainLimit, s.webDomains], ["claude", true, "propose", 66, 1, 7, ["docs.example"]]);
    assert.equal(fs.readFileSync(`${file}.before-roles`, "utf8"), JSON.stringify(old));
  });
}
