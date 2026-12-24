// Роли в ядре: файл настроек переезжает на них один раз и без потерь, правка владельца проверяется строго и по тому, что
// включено, а каждый запуск берёт модель, мышление и резервы своей роли. Подменённые SDK и программы, модели не зовутся.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SettingsPatch } from "../contract.ts";
import { Control } from "../control.ts";
import { claude, claudeTierRef } from "../engines/claude.ts";
import type { Tier } from "../engines/tiers.ts";
import type { Engine } from "../engines/types.ts";
import { failCode } from "../errors.ts";
import { ROLES, ROLE_DEFS, autoRoles, type RoleId } from "../roles.ts";
import { DEFAULT_SETTINGS, TIERS_REV, loadSettings, saveSettings, type Settings } from "../schedule.ts";
import { applySettings } from "../settings-patch.ts";
import { endTurn, init, jarvisTools, multiSdk, ok, picks, reply, say, tick, until, type FakeSession } from "./kit.ts";

/** Программа на подменённом SDK: по модели на каждый названный уровень. */
export function program(id: string, title: string, q: Engine["query"], over: Partial<Omit<Engine, "traits">> & { tiers?: Tier[]; traits?: Partial<Engine["traits"]> } = {}): Engine {
  const { tiers = ["top", "mid", "low"], traits, ...rest } = over;
  const tierOf = (m: string) => tiers.find((t) => m === `${id}-${t}`) ?? null;
  return {
    id, title, account: title,
    traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: false, projectRules: false, ...traits },
    // Имя или название из списка, как у настоящих программ: «CX CLI top» — тоже cx-top
    resolve: (n) => tiers.map((t) => `${id}-${t}`).find((m, i) => m === n || `${title} ${tiers[i]}` === n) ?? null,
    tierOf,
    tierModel: (t) => (tiers.includes(t) ? `${id}-${t}` : null),
    models: async () => tiers.map((t) => ({ id: `${id}-${t}`, title: `${title} ${t}`, hint: "", efforts: ["low", "high"], tier: t })),
    efforts: () => ["low", "high"],
    available: async () => ({ ok: true }),
    query: q,
    ...rest,
  };
}

const OLD_KEYS = ["jarvisModel", "jarvisFallbacks", "inspectModel", "jarvisEffort", "workerEffort", "inspectEffort"];

export async function roleDesk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-roles-"));
  migration(root);
  await patches();
  await launches(root);
  await limits(root);
  await inherited(root);
  await moves(root);
  await ownHands();
  await bareNames();
  fs.rmSync(root, { recursive: true, force: true });
}

/** Разовый переезд файла настроек: прежние поля выбора модели — в роли, остальное как было. */
function migration(root: string) {
  const file = path.join(root, "settings.json");
  const read = () => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, any>;
  const old = {
    tiersRev: TIERS_REV, jarvisModel: "codex/tier:mid", jarvisFallbacks: ["tier:mid"], inspectModel: "haiku", jarvisEffort: "high", workerEffort: "xhigh", inspectEffort: "low",
    morning: { enabled: true, time: "07:15" }, autonomy: "propose", limitGuardPct: 66, topGuardPct: 71, consultCap: 1, jarvisAccess: "auto", autoChainLimit: 7,
    webDomains: ["docs.example"], engines: { codex: { on: true } }, engineGuards: { codex: 77 }, engineGuardPct: 88, normal: { autoApprove: false, servers: true, projectDeletes: true },
  };
  const original = JSON.stringify(old);
  fs.writeFileSync(file, original);
  const readOnly = loadSettings({ file });
  const untouched = fs.readFileSync(file, "utf8") === original && !fs.existsSync(`${file}.before-roles`);
  const s = loadSettings({ file, migrate: claudeTierRef });
  const disk = read();
  ok("переезд на роли: модель, мышление и резервы — в ролях, первый запуск пройден; прежние поля остались в файле как были, рядом копия; в настройках ядра их больше нет", () => {
    assert.equal(s.mainEngine, "claude");
    assert.equal(s.setupDone, true);
    const fallbacks = ["tier:mid"];
    assert.deepEqual(s.roles, picks({ lead: { model: "codex/tier:mid", effort: "high", fallbacks }, inspect: { model: "haiku", effort: "low", fallbacks }, work: { effort: "xhigh", fallbacks }, plan: { effort: "xhigh", fallbacks }, review: { fallbacks } }));
    assert.deepEqual([disk.mainEngine, disk.roles, disk.setupDone], [s.mainEngine, s.roles, true]);
    for (const k of OLD_KEYS) {
      assert.deepEqual(disk[k], (old as Record<string, unknown>)[k], k);
      assert.ok(!(k in s), k);
    }
    assert.equal(fs.readFileSync(`${file}.before-roles`, "utf8"), original);
  });
  ok("переезд на роли не трогает полномочия: допуск, автономность, пороги, сайты, правила уровня «Обычный» и обход — прежние", () => {
    const keep = ({ morning, autonomy, limitGuardPct, topGuardPct, consultCap, jarvisAccess, autoChainLimit, webDomains, engines, engineGuards, engineGuardPct, normal }: Settings | typeof old) =>
      ({ morning, autonomy, limitGuardPct, topGuardPct, consultCap, jarvisAccess, autoChainLimit, webDomains, engines, engineGuards, engineGuardPct, normal });
    assert.deepEqual(keep(s), keep(old));
    assert.deepEqual(keep(disk as Settings), keep(old));
  });
  ok("без переезда (чтение чужим модулем) файл не переписывается, а роли считаются из прежних полей", () => {
    assert.ok(untouched);
    assert.deepEqual(readOnly.roles, s.roles);
  });

  const after = fs.readFileSync(file, "utf8");
  const again = loadSettings({ file, migrate: claudeTierRef });
  const quiet = fs.readFileSync(file, "utf8") === after;
  saveSettings({ ...again, limitGuardPct: 67, roles: { ...again.roles, lead: { ...again.roles.lead, model: "tier:top" } } }, file);
  const edited = read();
  const third = loadSettings({ file, migrate: claudeTierRef });
  ok("переезд на роли идёт один раз: второй старт файл не пишет; правка роли живёт дальше, прежние поля для отката не меняются и копия — тоже", () => {
    assert.ok(quiet);
    assert.equal(edited.limitGuardPct, 67);
    for (const k of OLD_KEYS) assert.deepEqual(edited[k], (old as Record<string, unknown>)[k], k);
    assert.equal(third.roles.lead.model, "tier:top");
    assert.equal(fs.readFileSync(`${file}.before-roles`, "utf8"), original);
  });

  const fresh = loadSettings({ file: path.join(root, "нет.json"), migrate: claudeTierRef });
  fs.writeFileSync(file, "{ битый");
  const realError = console.error;
  console.error = () => undefined;
  const broken = loadSettings({ file, migrate: claudeTierRef, onBroken: () => undefined });
  console.error = realError;
  ok("файла нет — первый запуск не пройден, все роли на «авто»; файл не прочитался — мастер владельца не встречает", () => {
    assert.deepEqual([fresh.mainEngine, fresh.setupDone, fresh.roles], ["", false, autoRoles()]);
    assert.equal(broken.setupDone, true);
  });
}

/** Ядро с тремя программами: Claude, CX (ведёт всё, умеет сводки), GM (только исполнитель). Проект один — Demo в папке dir. */
function stand(over: Partial<Settings> = {}, dir?: string) {
  const [cs, xs, gs] = [multiSdk(), multiSdk(), multiSdk()];
  const settings: Settings = { ...structuredClone(DEFAULT_SETTINGS), setupDone: true, engines: { cx: { on: true }, gm: { on: true } }, ...over };
  const disk: Settings[] = [];
  /** Израсходовано: общий недельный лимит Claude и лимит подписки CX, %. deaf — CX не принимает смену модели. */
  const spent = { claude: 10, cx: 10, deaf: false };
  const cxQuery: Engine["query"] = (p) => {
    const s = xs.q(p as any);
    const change = s.setModel;
    s.setModel = async (m: string | undefined) => {
      if (spent.deaf) throw new Error("модель не сменилась");
      await change(m);
    };
    return s;
  };
  const cxLimits = () => [{
    engine: "cx", title: "CX CLI", account: "CX Sub", name: "CX", guardPct: 90, probe: { running: false, lastError: null, lastAt: null },
    groups: [{ group: "CX", models: ["cx/cx-top", "cx/cx-mid", "cx/cx-low"], windows: [{ window: "weekly", label: "неделя", pct: spent.cx, at: Date.now(), resetsAt: Date.now() + 86400e3, ms: null, fresh: true, history: [] }] }],
  }] as any[];
  const control = new Control({
    emit: () => undefined, projects: () => (dir ? [{ id: "doc:demo", name: "Demo", kind: "documents", status: "active", path: dir }] as any[] : []),
    liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
    settings: () => settings, applySettings: async (b) => (await patch(b), settings), query: cs.q, persist: false, reportGapMs: 0,
    weeklyLimitPct: () => spent.claude, engineLimits: cxLimits,
    engines: [claude({ query: cs.q }), program("cx", "CX CLI", cxQuery, { ask: async () => ({}), account: "CX Sub", guardPct: 90, limits: async () => [], traits: { subagents: true }, advice: { work: { effort: "high", why: "-" } } }), program("gm", "GM CLI", gs.q, { traits: { lead: false } }), program("off", "OFF CLI", xs.q)],
  });
  const patch = (b: SettingsPatch) =>
    applySettings({
      settings, control, consultants: { has: () => false, hasEffort: () => false, canDraft: () => false }, limits: async () => undefined, arsenal: async () => undefined,
      folders: async () => undefined, changed: () => undefined, save: (s) => void disk.push(structuredClone(s)),
    }, b);
  /** Ответ на правку: «принято» или код и слова отказа. */
  const said = (b: unknown) => patch(b as SettingsPatch).then(() => "принято", (e: Error) => `${failCode(e)} ${e.message}`);
  const workers = () => [...control.runs.values()].filter((r) => r.kind === "worker");
  /** Разговор Джарвиса поднят: сессия программы, на которой он пошёл, и его инструменты. */
  const talk = async () => {
    await control.models();
    const run = control.sendJarvis("Начало разговора");
    const lead = (): FakeSession | undefined => [...cs.sessions, ...xs.sessions].findLast((s) => s.options?.mcpServers?.jarvis);
    await until(() => !!lead());
    init(lead()!, "lead");
    await tick();
    const tools = jarvisTools(lead()!);
    const use = async (name: string, a: Record<string, unknown>) => (await tools[name].handler(a, {})).content[0].text as string;
    return { run, session: lead()!, use };
  };
  const stop = () => [...control.runs.values()].forEach((r) => r.stop());
  return { control, settings, disk, said, spent, cs, xs, gs, workers, talk, stop };
}

/** Правка ролей и основной подписки: что проходит, что нет и что она оставляет после отказа. */
async function patches() {
  const t = stand();
  await t.control.models();
  const before = structuredClone(t.settings);
  const refused: [string, unknown, RegExp][] = [
    ["прежнее поле", { jarvisModel: "tier:mid" }, /Неизвестное поле настроек: jarvisModel/],
    ["прежнее мышление", { workerEffort: "high" }, /Неизвестное поле настроек: workerEffort/],
    ["опечатка в модели", { roles: { lead: { model: "opsu" } } }, /Неизвестная модель/],
    ["модель не строкой", { roles: { work: { model: 5 } } }, /Неизвестная модель/],
    ["выключенная программа", { roles: { work: { model: "off/tier:mid" } } }, /OFF CLI выключен в настройках/],
    ["ведущий на исполнителе", { roles: { lead: { model: "gm/tier:mid" } } }, /GM CLI пока работает только исполнителем: Джарвису/],
    ["помощник на исполнителе", { roles: { helper: { model: "gm/tier:mid" } } }, /помощнику нужны инструменты/],
    ["обход на старшей", { roles: { morning: { model: "tier:top" } } }, /старшей моделью не идёт/],
    ["сводки на программе без служебных вызовов", { roles: { service: { model: "gm/tier:low" } } }, /GM CLI не умеет служебные вызовы/],
    ["консультант с программой", { roles: { consult: { model: "cx/tier:top" } } }, /выбирают только уровень/],
    ["мышление, которого у модели нет", { roles: { lead: { model: "cx/tier:mid", effort: "max" } } }, /недоступен для модели cx\/cx-mid: есть low, high/],
    ["мышление не из списка", { roles: { work: { effort: "ultra" } } }, /неизвестный уровень мышления/],
    ["неизвестная роль", { roles: { boss: { model: "" } } }, /Неизвестная роль: boss/],
    ["неизвестное поле роли", { roles: { lead: { modle: "tier:mid" } } }, /Роль «Джарвис» — объект/],
    ["роль не объектом", { roles: { lead: "tier:mid" } }, /Роль «Джарвис» — объект/],
    ["пять резервов", { roles: { work: { fallbacks: ["tier:low", "tier:mid", "cx/tier:mid", "gm/tier:mid", "gm/tier:low"] } } }, /не больше 4/],
    ["резерв с опечаткой", { roles: { work: { fallbacks: ["cx/tier:huge"] } } }, /Неизвестная модель/],
    ["резерв обхода", { roles: { morning: { fallbacks: ["cx/tier:mid"] } } }, /резервов нет/],
    ["основная — выключенная", { mainEngine: "off" }, /OFF CLI выключен в настройках/],
    ["основная — без разговора", { mainEngine: "gm" }, /не умеет вести разговор/],
    ["основная — неизвестная", { mainEngine: "zz" }, /Неизвестная подписка: zz/],
    ["чужой набор", { rolesPreset: "all" }, /auto или split/],
    ["первый запуск словом", { setupDone: "да" }, /пройден или нет/],
    ["верная роль рядом с неверной", { limitGuardPct: 70, roles: { work: { model: "cx/tier:mid" }, lead: { model: "opsu" } } }, /Неизвестная модель/],
  ];
  const answers: string[] = [];
  for (const [, b] of refused) answers.push(await t.said(b));
  ok("правка ролей: опечатка, выключенная программа, роль не по силам, чужое мышление и прежние поля — отказ 400 словами; память и диск прежние", () => {
    refused.forEach(([what, , re], i) => assert.match(answers[i]!, new RegExp(`^400 .*${re.source}`), what));
    assert.deepEqual(t.settings, before);
    assert.deepEqual(t.disk, []);
  });

  const good = await t.said({
    mainEngine: "cx", limitGuardPct: 70,
    roles: {
      lead: { model: "Opus", effort: "max", fallbacks: ["cx/tier:mid", "cx/tier:mid"] }, work: { model: "gm/tier:mid", effort: "high" }, inspect: { model: "claude/tier:low" }, review: { model: "cx/cx-top" },
      consult: { model: "TIER:mid" }, service: { model: "cx/tier:low" }, morning: { model: "tier:mid", fallbacks: [] },
    },
  });
  const saved = structuredClone(t.settings);
  ok("правка ролей: годное проходит целиком — имя записью программы, ссылка ссылкой, повтор резерва убран, у консультанта уровень", () => {
    assert.equal(good, "принято");
    assert.deepEqual([saved.mainEngine, saved.limitGuardPct], ["cx", 70]);
    assert.deepEqual(saved.roles, picks({
      lead: { model: "opus", effort: "max", fallbacks: ["cx/tier:mid"] }, work: { model: "gm/tier:mid", effort: "high" }, inspect: { model: "tier:low" }, review: { model: "cx/cx-top" },
      consult: { model: "tier:mid" }, service: { model: "cx/tier:low" }, morning: { model: "tier:mid" },
    }));
    assert.deepEqual(t.disk.at(-1), saved);
  });

  await t.said({ roles: { lead: { model: "cx/tier:mid" } } });
  const reset = structuredClone(t.settings.roles.lead);
  await t.said({ rolesPreset: "auto" });
  const auto = structuredClone(t.settings.roles);
  // «Вернуть» в панели шлёт все девять ролей сразу, вместе с пустыми резервами консультанта и обхода
  const undo = await t.said({ roles: saved.roles });
  const undone = structuredClone(t.settings.roles);
  await t.said({ rolesPreset: "split" });
  const split = structuredClone(t.settings.roles);
  ok("правка ролей: новая модель без прежнего мышления сбрасывает его на «авто», остальное в роли цело; наборы — все на «авто» и раздельно; возврат всех девяти ролей проходит", () => {
    assert.deepEqual(reset, { model: "cx/tier:mid", effort: "", fallbacks: ["cx/tier:mid"] });
    assert.deepEqual(auto, autoRoles());
    assert.equal(undo, "принято");
    assert.deepEqual(undone, saved.roles);
    assert.equal(split.lead.model, "");
    assert.notEqual(t.control.engines.idOf(split.review.model), "cx");
    assert.deepEqual(Object.keys(split), [...ROLES]);
  });

  // Мастер первого запуска: подписка и основная — одним запросом, поэтому судят по включённому этой же правкой
  const w = stand({ engines: { claude: { on: false } }, setupDone: false });
  const early = await w.said({ mainEngine: "cx" });
  const wizard = await w.said({ engines: { cx: { on: true } }, mainEngine: "cx" });
  const alone = await w.said({ rolesPreset: "split" });
  const done = await w.said({ setupDone: true });
  ok("первый запуск: основной становится подписка, включённая этой же правкой; до включения — отказ; делить обязанности одной подписке не с кем", () => {
    assert.match(early, /^400 CX CLI выключен/);
    assert.deepEqual([wizard, w.settings.mainEngine, done, w.settings.setupDone], ["принято", "cx", "принято", true]);
    assert.match(alone, /^400 .*две включённые подписки/);
    assert.equal(w.control.roles.ref("lead"), "cx/tier:mid");
  });
}

/** На чём ядро запускает каждую роль, когда модель не названа: на любой одной подписке — на ней, без единой чужой ссылки. */
async function launches(root: string) {
  const dir = path.join(root, "demo");
  fs.mkdirSync(dir);
  const t = stand({ engines: { claude: { on: false }, cx: { on: true } } }, dir);
  const j = await t.talk();
  const say1 = [
    await j.use("dispatch_worker", { project: "Demo", role: "work", task: "Поправь текст на главной" }),
    await j.use("dispatch_worker", { project: "Demo", role: "plan", task: "Составь план переделки меню" }),
    await j.use("dispatch_worker", { project: "Demo", role: "inspect", task: "Посмотри устройство проекта" }),
    await j.use("dispatch_worker", { project: "Demo", role: "review", task: "Прими правку главной: изменён index.html" }),
  ];
  await tick();
  const ran = t.workers().map((w) => [w.role, w.model, w.effort]);
  const card = await j.use("propose_session", { project: "Demo", mode: "auto", task: "Почини форму заявки", why: "заметил ошибку" });
  const cards = j.run.items.filter((x) => x.k === "proposal") as { model: string; effort?: string }[];
  const bare = await j.use("dispatch_worker", { project: "Demo", role: "work", model: "tier:mid", task: "Правка на выключенной программе" });
  const manual = t.control.startWorker({ projectId: "doc:demo", task: "Ручная правка владельца", model: "", mode: "auto" });
  const helper = t.control.createLead({ name: "Пятница" });
  ok("роли при одной подписке: разговор, работа, план, разведка, приёмка, карточка запуска, ручная сессия без модели и новый помощник идут на ней, каждый на своём уровне и с советом программы о мышлении", () => {
    assert.equal(j.run.model, "cx/cx-mid");
    for (const s of say1) assert.match(s, /^Агент-исполнитель запущен/);
    assert.deepEqual(ran, [["work", "cx/cx-mid", "high"], ["plan", "cx/cx-mid", null], ["inspect", "cx/cx-low", null], ["review", "cx/cx-top", null]]);
    assert.match(card, /^Карточка предложения показана/);
    assert.deepEqual(cards.map((c) => [c.model, c.effort]), [["cx/tier:mid", "high"]]);
    assert.deepEqual([manual.model, manual.effort], ["cx/cx-mid", "high"]);
    assert.deepEqual([helper.model, helper.effort, helper.fallbacks], ["cx/tier:mid", "", []]);
    assert.equal(t.cs.sessions.length, 0, "Claude не вызван ни разу");
    assert.match(bare, /^Не отправил: модель «tier:mid» недоступна/, "ссылка чужой программы молча своей не становится");
  });
  const note = String((j.session.options.systemPrompt as { append?: string }).append);
  const agent = t.xs.sessions.find((s) => s.options?.agents)?.options.agents;
  ok("тексты и консультант при одной подписке: ведущему названы её модели полными ссылками, консультант исполнителя — её старшая модель", () => {
    assert.match(note, /Сейчас: work — CX CLI mid, plan — CX CLI mid, inspect — CX CLI low, review — CX CLI top\. Старшая \(CX CLI top, model: "cx\/tier:top"\) дороже остальных/);
    assert.doesNotMatch(note, /"tier:|Opus|Fable/);
    assert.deepEqual(t.control.tiersView().levels.map((l) => l.ref), ["cx/tier:top", "cx/tier:mid", "cx/tier:low"]);
    assert.deepEqual(t.control.otherModels, []);
    assert.deepEqual(Object.values(agent as Record<string, { model: string; effort?: string }>).map((a) => [a.model, a.effort]), [["cx-top", undefined]]);
  });

  // Владелец развёл роли: каждая идёт на своей, и ни одна не тянет за собой другую
  await t.said({ engines: { claude: { on: true }, gm: { on: true } } });
  await t.said({ roles: { work: { model: "gm/tier:mid" }, plan: { model: "tier:mid", effort: "low" }, inspect: { model: "gm/gm-low" }, helper: { model: "tier:mid", effort: "low", fallbacks: ["cx/tier:mid"] }, consult: { model: "tier:mid", effort: "high" } } });
  t.workers().forEach((w) => w.stop());
  await tick();
  const seen = t.workers().length;
  for (const [role, task] of [["work", "Поправь подвал сайта"], ["plan", "Составь план для подвала"], ["inspect", "Посмотри подвал сайта"]] as const) await j.use("dispatch_worker", { project: "Demo", role, task });
  await tick();
  const split = t.workers().slice(seen).map((w) => [w.role, w.model, w.effort]);
  const told = t.control.roles.brief().map((r) => [r.role, r.program, r.model, r.effort]);
  const second = t.control.createLead({ name: "Суббота" });
  const named = t.control.createLead({ name: "Среда", model: "cx/tier:top", effort: "" });
  const onCx = t.control.startWorker({ projectId: "doc:demo", task: "Правка на CX с консультантом", model: "cx/tier:low", mode: "auto" });
  await tick();
  const adviser = Object.values(t.xs.sessions.at(-1)!.options.agents as Record<string, { model: string; effort?: string }>)[0]!;
  ok("роли врозь: работа, план и разведка идут каждая на своей программе; новый помощник берёт роль целиком, названное владельцем — сильнее; у консультанта уровень и мышление роли, а программа — исполнителя", () => {
    assert.deepEqual(split, [["work", "gm/gm-mid", null], ["plan", "opus", "low"], ["inspect", "gm/gm-low", null]]);
    assert.deepEqual(told, [["work", "GM CLI", "GM CLI mid", "по умолчанию"], ["plan", "Claude", "Opus", "low"], ["inspect", "GM CLI", "GM CLI low", "по умолчанию"], ["review", "Claude", "Fable", "high"]], "live_state говорит то же, что делает запуск");
    assert.equal(j.run.model, "cx/cx-mid", "разговор остался на своей программе");
    assert.deepEqual([second.model, second.effort, second.fallbacks], ["tier:mid", "low", ["cx/tier:mid"]]);
    assert.deepEqual([named.model, named.effort], ["cx/tier:top", ""]);
    assert.equal(onCx.model, "cx/cx-low");
    assert.deepEqual([adviser.model, adviser.effort], ["cx-mid", "high"]);
  });

  t.settings.autonomy = "propose";
  const reviews: unknown[] = [];
  for (const mode of [undefined, "auto"]) {
    await j.use("dispatch_worker", { project: "Demo", role: "review", task: `Прими правку подвала, режим ${mode ?? "карточки"}` });
    const offer = j.run.items.findLast((x) => x.k === "proposal")!;
    const w = t.control.answerProposal(j.run.id, offer.id, true, mode ? { mode } : {})!;
    reviews.push([w.role, w.mode, w.model]);
  }
  t.settings.autonomy = "delegate";
  ok("карточка приёмки: клик запускает приёмку только на чтение, а правки она получает, только когда владелец сам сменил режим", () => {
    assert.deepEqual(reviews, [["review", "default", "fable"], ["work", "auto", "fable"]]);
  });

  // Ни одной программы: любой запуск отвечает одними словами, а не ошибкой про неизвестную модель
  await t.said({ engines: { claude: { on: false }, cx: { on: false }, gm: { on: false } }, roles: { work: { model: "" }, plan: { model: "" }, inspect: { model: "" }, helper: { model: "", fallbacks: [] } } });
  const off = (fn: () => unknown) => {
    try {
      return String(fn());
    } catch (e) {
      return (e as Error).message;
    }
  };
  const none = [
    off(() => t.control.startWorker({ projectId: "doc:demo", task: "Работа без подписки", model: "", mode: "auto" })),
    off(() => t.control.createLead({ name: "Четверг" })),
    t.control.runRoute({ model: "", mode: "auto" }).why,
  ];
  const noneTold = [t.control.roles.brief(), t.control.roles.top(), t.control.roles.now("consult")];
  const noneDispatch = await j.use("dispatch_worker", { project: "Demo", role: "work", task: "Работа без подписки" });
  const noneCard = await j.use("propose_session", { project: "Demo", mode: "auto", task: "Карточка без подписки", why: "проверка" });
  ok("ни одной подписки: запуск, предпросмотр, помощник и карточка отвечают «Подключи подписку»; сводки и обход ждут её", () => {
    for (const s of none) assert.equal(s, "Подключи подписку: Настройки → Подписки");
    assert.equal(noneDispatch, "Не отправил: Подключи подписку: Настройки → Подписки");
    assert.equal(noneCard, "Карточку не положил: Подключи подписку: Настройки → Подписки");
    assert.match(t.control.serviceWait() ?? "", /^ждут подписку/);
    assert.match(t.control.morningWait() ?? "", /^ждёт подписку/);
    assert.deepEqual(noneTold, [[], null, null]);
  });
  t.stop();
  await tick();
}

/** Порог и квота — по программе самой роли: чужой лимит роль не двигает, свой спускает на лёгкую или отдаёт резерву. */
async function limits(root: string) {
  const dir = path.join(root, "limits");
  fs.mkdirSync(dir);
  const t = stand({ limitGuardPct: 85, autoChainLimit: 10, roles: picks({ plan: { model: "cx/tier:mid" }, inspect: { model: "haiku" } }) }, dir);
  const j = await t.talk();
  /** Что вышло из поручения без названной модели (или с ней): модель запуска или карточка, и слова ядра. */
  const order = async (role: string, task: string, model?: string) => {
    const n = t.workers().length;
    const text = await j.use("dispatch_worker", { project: "Demo", role, task, ...(model ? { model } : {}) });
    await tick();
    const w = t.workers()[n];
    const card = j.run.items.findLast((x) => x.k === "proposal") as { task: string; model: string } | undefined;
    return { on: w?.model ?? (card?.task === task ? `карточка ${card.model}` : "нет"), text };
  };

  t.spent.claude = 97;
  const [work, plan, inspect, named] = [await order("work", "Поправь шапку сайта"), await order("plan", "План новой шапки"), await order("inspect", "Посмотри шапку сайта"), await order("work", "Поправь меню сайта", "tier:mid")];
  // Продолжать ли исполнителя на пределе шагов — по лимиту его программы, а не общему
  await order("work", "Поправь форму на CX", "cx/tier:mid");
  const onProgram = (model: string) => t.workers().find((w) => w.model === model && w.role === "work")!;
  const cut = (model: string) => (t.control as any).cutPlan(onProgram(model), null, 0) as { act: string; why: string };
  const cutClaude = [cut("opus"), cut("cx/cx-mid")];
  Object.assign(t.spent, { claude: 10, cx: 92 });
  const cutCx = [cut("opus"), cut("cx/cx-mid")];
  Object.assign(t.spent, { claude: 97, cx: 10 });
  ok("предел шагов: у порога Claude исполнитель на Claude получает ход-отчёт, на CX продолжает; у порога CX — наоборот, и исполнитель на CX нового хода не получает вовсе", () => {
    assert.deepEqual(cutClaude.map((c) => c.act), ["wrap", "resume"]);
    assert.match(cutClaude[0]!.why, /недельный лимит 97 %/);
    assert.deepEqual(cutCx.map((c) => c.act), ["resume", "report"]);
    assert.match(cutCx[1]!.why, /лимит CX Sub 92 %/);
  });
  const claudeHigh = [t.control.roleFree("service"), t.control.morningModel(), t.control.morningWait()];
  t.settings.roles.service.model = "cx/tier:low";
  t.settings.roles.lead.model = "cx/tier:mid";
  const cxFree = [t.control.roleFree("service"), t.control.morningModel(), t.control.morningWait()];
  ok("порог недельного лимита Claude: его роли без названной модели идут на лёгкой Claude, сводки ждут, обход — на лёгкой; модель без уровня и названная ведущим не меняются; роли CX лимит Claude не замечают", () => {
    assert.equal(work.on, "sonnet");
    assert.match(work.text, /внимание: недельный лимит 97 %, выбрана модель sonnet/);
    assert.equal(plan.on, "cx/cx-mid");
    assert.doesNotMatch(plan.text, /внимание/);
    assert.deepEqual([inspect.on, named.on], ["haiku", "opus"]);
    assert.deepEqual(claudeHigh, [false, "sonnet", null]);
    assert.deepEqual(cxFree, [true, "cx/cx-mid", null]);
  });

  Object.assign(t.spent, { claude: 10, cx: 92 });
  const [cxPlan, cxCalmWork] = [await order("plan", "План подвала сайта"), await order("work", "Поправь подвал сайта")];
  const cxHigh = [t.control.roleFree("service"), t.control.morningModel(), t.control.morningWait()];
  t.settings.engineGuards = { cx: 95 };
  const cxOwner = await order("plan", "План раздела новостей");
  t.settings.engineGuards = {};
  t.settings.limitGuardPct = 100;
  const claudeGuard = [t.control.guardPctOf("claude"), t.control.guardPctOf("cx"), t.control.guardPctOf("gm")];
  ok("порог CX: его роль уходит на лёгкую CX и, как и раньше, ждёт клика владельца; сводки и обход на CX ждут; Claude идёт как шёл; порог двигает владелец — у каждой программы свой", () => {
    assert.equal(cxPlan.on, "карточка cx/tier:low");
    assert.match(cxPlan.text, /Лимит CX Sub 92 %/);
    assert.equal(cxCalmWork.on, "opus");
    assert.deepEqual(cxHigh.slice(0, 2), [false, "cx/cx-low"]);
    assert.match(String(cxHigh[2]), /^Лимит CX Sub 92 %/);
    assert.equal(cxOwner.on, "cx/cx-mid");
    assert.deepEqual(claudeGuard, [100, 90, 95]);
  });

  // Резерв — роли, а не вкладки: список Джарвиса держит его разговор, исполнителей — список их роли
  Object.assign(t.spent, { claude: 10, cx: 10 });
  t.settings.limitGuardPct = 85;
  t.control.quota.set("claude", Date.now() + 3600e3);
  t.settings.roles.lead.fallbacks = ["gm/tier:mid"];
  const alone = await order("work", "Правка без резерва роли");
  t.settings.roles.work.fallbacks = ["tier:low", "cx/tier:top", "gm/tier:mid"];
  const spare = await order("work", "Правка на резерве роли");
  ok("квота программы роли исчерпана: идёт первый годный резерв этой роли, старшая и та же закрытая подписка пропущены; резерва у роли нет — отказ со сроком сброса, список вкладки исполнителю не помогает", () => {
    assert.equal(alone.on, "нет");
    assert.match(alone.text, /^Не отправил: Лимит подписки Claude исчерпан, ядро ждёт сброса до /);
    assert.equal(spare.on, "gm/gm-mid");
    assert.match(spare.text, /запрошено tier:mid, Лимит подписки Claude исчерпан: идёт резерв gm\/tier:mid/);
  });

  t.control.quota.set("claude", 0);
  t.settings.engines = { claude: { on: false }, cx: { on: true }, gm: { on: true } };
  Object.assign(t.settings.roles.work, { model: "tier:mid" });
  const offSpare = await order("work", "Правка при выключенной программе");
  const offNamed = await order("work", "Правка на названной выключенной", "opus");
  t.settings.roles.work.fallbacks = [];
  const offAlone = await order("work", "Правка без программы и резерва");
  t.settings.roles.work.model = "cx/nope";
  const typo = await order("work", "Правка на опечатке");
  t.settings.roles.work.fallbacks = ["gm/tier:mid"];
  const typoSpare = await order("work", "Правка на опечатке с резервом");
  ok("программа роли выключена: причина названа и идёт резерв, без резерва — отказ с причиной; модель назвал ведущий или в роли опечатка — отказ, резерв их не прячет", () => {
    assert.equal(offSpare.on, "gm/gm-mid");
    assert.match(offSpare.text, /запрошено tier:mid, Claude выключен в настройках.*: идёт резерв gm\/tier:mid/);
    assert.match(offNamed.text, /^Не отправил: .*недоступна/);
    assert.match(offAlone.text, /^Не отправил: Claude выключен в настройках/);
    for (const r of [offNamed, offAlone, typo, typoSpare]) assert.equal(r.on, "нет");
    for (const r of [typo, typoSpare]) assert.match(r.text, /^Не отправил: Неизвестная модель/);
  });
  t.stop();
  await tick();
}

/** Старый файл с резервами вкладки: после переезда исчерпанный лимит уводит на резерв и Джарвиса, и его исполнителей — как до него. */
async function inherited(root: string) {
  const dir = path.join(root, "inherited");
  fs.mkdirSync(dir);
  const file = path.join(root, "inherited.json");
  fs.writeFileSync(file, JSON.stringify({ tiersRev: TIERS_REV, jarvisModel: "tier:mid", inspectModel: "tier:low", jarvisFallbacks: ["cx/tier:mid", "cx/tier:low"], engines: { cx: { on: true } }, autoChainLimit: 10 }));
  const t = stand(loadSettings({ file, migrate: claudeTierRef }), dir);
  await t.control.models();
  t.control.quota.set("claude", Date.now() + 3600e3);
  const j = await t.talk();
  for (const [role, task] of [["work", "Поправь шапку"], ["plan", "Составь план шапки"], ["inspect", "Посмотри шапку сайта"], ["review", "Прими правку шапки"]] as const) await j.use("dispatch_worker", { project: "Demo", role, task });
  await tick();
  ok("старый файл с резервами, лимит Claude исчерпан: на резерв уходят и Джарвис, и работа, план, разведка, приёмка — уровнем не выше своего", () => {
    assert.equal(j.run.model, "cx/cx-mid");
    assert.deepEqual(t.workers().map((w) => [w.role, w.model]), [["work", "cx/cx-mid"], ["plan", "cx/cx-mid"], ["inspect", "cx/cx-low"], ["review", "cx/cx-mid"]]);
  });
  t.stop();
  await tick();
}

/** Смена основной подписки и роли Джарвиса на живом разговоре: своя программа — на лету, другая — новый разговор с выжимкой. */
async function moves(root: string) {
  const dir = path.join(root, "moves");
  fs.mkdirSync(dir);
  const t = stand({ mainEngine: "cx" }, dir);
  const j = await t.talk();
  reply(j.session, say("Помню про шапку сайта"));
  await endTurn(j.session);
  const up = await t.said({ roles: { lead: { model: "cx/tier:top", effort: "low" } } });
  const live = [j.run.model, j.run.effort, j.session.models.at(-1)];
  t.spent.deaf = true;
  const deaf = await t.said({ roles: { lead: { model: "cx/tier:low" } } });
  const kept = [j.run.model, t.settings.roles.lead.model, t.disk.at(-1)!.roles.lead.model];
  t.spent.deaf = false;
  await t.said({ roles: { lead: { model: "", effort: "" } } });
  const back = [j.run.model, t.control.jarvis().id === j.run.id];
  ok("роль «Джарвис» на живом разговоре: своя программа меняет модель и мышление на лету; отказала — прежний выбор возвращается в память и на диск", () => {
    assert.equal(up, "принято");
    assert.deepEqual(live, ["cx/cx-top", "low", "cx-top"]);
    assert.match(deaf, /модель не сменилась/);
    assert.deepEqual(kept, ["cx/cx-top", "cx/tier:top", "cx/tier:top"]);
    assert.deepEqual(back, ["cx/cx-mid", true]);
  });

  const moved = await t.said({ mainEngine: "claude" });
  const next = t.control.sendJarvis("Продолжаем про шапку");
  await until(() => t.cs.sessions.some((s) => s.prompts.some((p) => p.includes("Продолжаем про шапку"))));
  const first = t.cs.sessions.findLast((s) => s.options?.mcpServers?.jarvis)!;
  ok("основная подписка сменилась: разговор уходит в новый на другой программе, реплика владельца — в нём же с выжимкой прежнего", () => {
    assert.equal(moved, "принято");
    assert.equal(next.model, "opus");
    assert.notEqual(next.id, j.run.id);
    assert.equal(first.options.resume, undefined);
    assert.match(first.prompts.join("\n"), /шапку сайта/);
  });

  // Программу Джарвиса выключили: с резервом разговор переходит на него сам, без резерва вкладка называет причину
  init(first, "lead-2");
  await endTurn(first);
  await t.said({ roles: { lead: { model: "tier:mid", fallbacks: [] } }, mainEngine: "cx" });
  await t.said({ engines: { claude: { on: false } } });
  const route = () => t.control.leadsView().find((l) => l.senior)!.route;
  const alone = route();
  await t.said({ roles: { lead: { fallbacks: ["cx/tier:mid"] } } });
  const spare = route();
  const third = t.control.sendJarvis("Ещё раз про шапку");
  await tick();
  ok("программа роли «Джарвис» выключена: без резерва вкладка называет причину, с резервом следующий ход идёт на нём новым разговором", () => {
    assert.deepEqual([alone.model, /^Claude выключен в настройках/.test(alone.why)], [null, true]);
    assert.equal(spare.model, "cx/cx-mid");
    assert.match(spare.why, /^Claude выключен в настройках/);
    assert.equal(third.model, "cx/cx-mid");
    assert.notEqual(third.id, next.id);
  });
  t.stop();
  await tick();
}

/**
 * Джарвис сам роль не поднимает и другой программе не отдаёт: первое тратит лимит владельца, второе меняет, кому уходит
 * прочитанное. Правило одно на все роли, поэтому каждая проверена в обе стороны.
 */
async function ownHands() {
  const t = stand();
  const j = await t.talk();
  type Verdict = { behavior?: string; message?: string; card?: { title: string; detail: string } } | null;
  const gate = (input: Record<string, unknown>, morning = false) => (t.control as any).jarvisGate("mcp__jarvis__self_config", input, morning) as Verdict;
  const free = (v: Verdict) => !v?.card && v?.behavior !== "deny";
  const base = (model: string) => void (t.settings.roles = picks(Object.fromEntries(ROLES.map((id) => [id, { model }]))));
  const to = (id: RoleId, model: string) => ({ roles: { [id]: { model } } });
  const title = (id: RoleId) => ROLE_DEFS[id].title;

  base("tier:low");
  const raised = ROLES.map((id) => [id, gate(to(id, "tier:mid")), gate(to(id, "tier:mid"), true)] as const);
  const moved = ROLES.filter((id) => id !== "consult").map((id) => [id, gate(to(id, "cx/tier:low")), gate(to(id, "cx/tier:low"), true)] as const);
  const calm = ROLES.flatMap((id) => [gate(to(id, "tier:low")), gate(to(id, "tier:low"), true), gate({ roles: { [id]: { effort: "high" } } }), gate({ roles: { [id]: { effort: "high" } } }, true)]);
  base("tier:mid");
  const lowered = ROLES.flatMap((id) => [gate(to(id, "tier:low")), gate(to(id, "tier:low"), true)]);
  ok("self_config, каждая из девяти ролей: выше уровнем — карточка «Поднять уровень модели роли», другая программа тем же уровнем — «Сменить программу роли», в утреннем обходе то и другое — отказ; ниже, тот же уровень и мышление — сразу", () => {
    for (const [id, day, night] of raised) {
      assert.equal(day?.card?.title, "Поднять уровень модели роли", id);
      assert.match(day!.card!.detail, new RegExp(`^Роль «${title(id)}»: .+ → .+ \\(выше уровнем`), id);
      assert.doesNotMatch(day!.card!.detail, /другая программа/, id);
      assert.deepEqual([night?.behavior, night?.card], ["deny", undefined], id);
    }
    for (const [id, day, night] of moved) {
      assert.equal(day?.card?.title, "Сменить программу роли", id);
      assert.match(day!.card!.detail, new RegExp(`^Роль «${title(id)}»: .+ → CX CLI low \\(другая программа, CX CLI: прочитанное уходит ей\\)$`), id);
      assert.match(night?.message ?? "", /менять программу роли — тоже: это решает владелец/, id);
    }
    for (const v of [...calm, ...lowered]) assert.ok(free(v), JSON.stringify(v));
  });

  base("");
  const old = [gate({ inspectModel: "gm/tier:low" }), gate({ jarvisModel: "cx/tier:mid" })];
  const both = gate({ jarvisModel: "cx/tier:top" });
  const same = [gate({ inspectModel: "haiku" }), gate({ jarvisModel: "tier:low" }), gate({ jarvisEffort: "low" })];
  // Два имени одной роли: судит карточка то же, что запишет инструмент
  const twice = gate({ inspectModel: "tier:low", roles: { inspect: { model: "tier:top" } } });
  // Обход повторяет Джарвиса: понизить обоих можно, а вернуть обход на «авто», подняв Джарвиса, — нет
  t.settings.roles.morning.model = "tier:low";
  const autoUp = gate(to("morning", ""));
  t.settings.roles.inspect.model = "tier:mid";
  const autoDown = gate(to("inspect", ""));
  const typo = gate(to("work", "opsu"));
  // Программа роли выключена: её выбор остаётся выбором владельца, и забрать роль себе Джарвис не может
  t.settings.roles.plan.model = "off/tier:mid";
  const fromOff = gate(to("plan", "tier:mid"));
  base("");
  ok("self_config: прежние имена параметров судятся так же; подъём вместе со сменой программы — обе строки; «авто» — это та модель, которой оно станет; роль выключенной программы Джарвис себе не забирает; опечатку отклонит сама правка", () => {
    for (const m of old) assert.equal(m?.card?.title, "Сменить программу роли");
    assert.match(old[0]!.card!.detail, /^Роль «Разведка»: .* → .*другая программа/);
    assert.equal(both?.card?.title, "Поднять уровень модели роли");
    assert.match(both!.card!.detail, /выше уровнем[\s\S]*другая программа/);
    for (const s of [...same, autoDown, typo]) assert.ok(free(s), JSON.stringify(s));
    assert.match(twice?.card?.detail ?? "", /^Роль «Разведка»: .*выше уровнем/);
    assert.match(autoUp?.card?.detail ?? "", /^Роль «Утренний обход»: .*выше уровнем/);
    assert.equal(fromOff?.card?.title, "Сменить программу роли");
  });

  // Обход не запускает исполнителя на программе, которую владелец ролям не отдавал; отдал сам — можно
  const before = t.control.morningEngineProblem("gm/gm-low");
  await t.said({ roles: { inspect: { model: "gm/tier:low" } } });
  const after = t.control.morningEngineProblem("gm/gm-low");
  const back = gate({ inspectModel: "tier:low" });
  ok("программы исполнителей в обходе — те, которым роли отдал владелец; вернуть роль на прежнюю программу решает тоже он", () => {
    assert.match(before ?? "", /^В утреннем обходе исполнители на модели/);
    assert.equal(after, null);
    assert.ok(back?.card);
  });

  await t.said({ roles: { inspect: { model: "" } } });
  const answer = await j.use("self_config", { roles: { review: { model: "tier:mid", effort: "high" }, consult: { model: "tier:low" }, work: { effort: "low" } }, workerEffort: "high" });
  const picked = structuredClone(t.settings);
  const forbidden = { mainEngine: "cx", setupDone: false, rolesPreset: "split", engines: { cx: { on: false } }, engineTiers: { cx: null }, roles: { work: { fallbacks: ["cx/tier:mid"] }, lead: { effort: "low", fallbacks: ["cx/tier:mid"] } } };
  const passed = gate(forbidden);
  await j.use("self_config", forbidden);
  const kept = structuredClone(t.settings);
  const schema = (jarvisTools(j.session).self_config as any).inputSchema;
  const fits = (roles: unknown) => schema.safeParse({ roles }).success as boolean;
  ok("self_config: модель и мышление любой роли пишутся через roles и видны в ответе; основная подписка, набор ролей, первый запуск, выключатели и резервы не меняются, а резервы и чужая роль — отказ схемы", () => {
    assert.deepEqual(picked.roles, picks({ review: { model: "tier:mid", effort: "high" }, consult: { model: "tier:low" }, work: { effort: "low" }, plan: { effort: "high" } }));
    assert.match(answer, /^Настройки обновлены: роли: Работа с правками — авто, мышление low; План — авто, мышление high; Приёмка — tier:mid, мышление high; Консультант — tier:low, мышление авто; остальные — авто\. Автономность=/);
    assert.ok(free(passed));
    assert.deepEqual(kept, { ...picked, roles: { ...picked.roles, lead: { model: "", effort: "low", fallbacks: [] } } });
    assert.deepEqual([fits({ work: { model: "tier:low", effort: "default" } }), fits({}), fits({ work: { fallbacks: [] } }), fits({ qa: { model: "tier:low" } }), fits({ work: { model: 5 } })], [true, true, false, false, false]);
  });
  t.stop();
  await tick();
}

/**
 * Модель можно назвать и без программы: запись настроек найдёт хозяина сама. Карточка обязана судить по той же записи — иначе
 * «cx-top» вместо «cx/cx-top» отдавало бы роль чужой старшей модели без владельца, а обход получал бы новую программу.
 */
async function bareNames() {
  const t = stand();
  await t.control.models();
  type Verdict = { behavior?: string; card?: { title: string; detail: string } } | null;
  const gate = (input: Record<string, unknown>, morning = false) => (t.control as any).jarvisGate("mcp__jarvis__self_config", input, morning) as Verdict;
  const free = (v: Verdict) => !v?.card && v?.behavior !== "deny";
  const byRole = (id: RoleId) => (model: string): Record<string, unknown> => ({ roles: { [id]: { model } } });
  const ways: [string, RoleId, (model: string) => Record<string, unknown>][] = [
    ["roles.work", "work", byRole("work")], ["roles.inspect", "inspect", byRole("inspect")], ["roles.lead", "lead", byRole("lead")],
    ["jarvisModel", "lead", (model) => ({ jarvisModel: model })], ["inspectModel", "inspect", (model) => ({ inspectModel: model })],
  ];
  t.settings.roles = picks({ lead: { model: "tier:mid" }, work: { model: "tier:mid" }, inspect: { model: "tier:mid" } });
  const start = structuredClone(t.settings.roles);
  const alien: [string, string, Verdict, Verdict, string, string][] = [];
  for (const [way, id, ask] of ways)
    for (const name of ["cx-top", "CX CLI top", "cx-low", "CX CLI low"]) {
      const [day, night] = [gate(ask(name)), gate(ask(name), true)];
      // Что ляжет в файл, если владелец разрешит: то же, о чём говорила карточка
      await t.said(byRole(id)(name));
      alien.push([`${way} ${name}`, name, day, night, t.settings.roles[id].model, ROLE_DEFS[id].title]);
      t.settings.roles = structuredClone(start);
    }
  const own = ways.flatMap(([way, , ask]) => ["Opus", "opus", "claude/tier:mid", "TIER:LOW", "Haiku", "cx-tpo"].flatMap((name) => [false, true].map((m) => [`${way} ${name}`, gate(ask(name), m)] as const)));
  const ownUp = ways.map(([way, , ask]) => [way, gate(ask("Fable")), gate(ask("Fable"), true)] as const);
  ok("self_config, модель без имени программы: чужая — та же карточка, что и с полным именем, в обходе отказ, и в настройки ложится названная карточкой; своя не выше уровнем и опечатка — без карточки, своя выше — карточка", () => {
    for (const [what, name, day, night, saved, role] of alien) {
      const top = name.endsWith("top");
      assert.equal(saved, top ? "cx/cx-top" : "cx/cx-low", what);
      assert.equal(day?.card?.title, top ? "Поднять уровень модели роли" : "Сменить программу роли", what);
      assert.match(day!.card!.detail, new RegExp(`Роль «${role}»: .+ → CX CLI ${top ? "top" : "low"} \\(другая программа, CX CLI`), what);
      assert.deepEqual([night?.behavior, night?.card], ["deny", undefined], what);
    }
    for (const [what, v] of own) assert.ok(free(v), `${what}: ${JSON.stringify(v)}`);
    for (const [way, day, night] of ownUp) assert.deepEqual([day?.card?.title, night?.behavior], ["Поднять уровень модели роли", "deny"], way);
  });

  // Программа ещё не отдала список: названия её моделей не знает никто, но к записи настроек список придёт
  const cold = stand();
  const cx = cold.control.engines.get("cx")!;
  const { models, resolve } = cx;
  Object.assign(cx, { models: async () => [], resolve: () => null });
  await cold.control.models();
  const judge = (model: string, morning = false) => (cold.control as any).jarvisGate("mcp__jarvis__self_config", { roles: { work: { model } } }, morning) as Verdict;
  const [day, night, mine] = [judge("CX CLI top"), judge("CX CLI top", true), judge("Opus")];
  Object.assign(cx, { models, resolve });
  const late = await cold.said({ roles: { work: { model: "CX CLI top" } } });
  ok("имя, которого пока не знает никто, а одна из программ списка ещё не отдала, — карточка, в обходе отказ: к записи оно находит хозяина; своя модель её не ждёт", () => {
    assert.equal(day?.card?.title, "Сменить программу роли");
    assert.match(day!.card!.detail, /→ CX CLI top \(чья это модель, ещё неизвестно: список моделей не отдали CX CLI\)$/);
    assert.equal(night?.behavior, "deny");
    assert.ok(free(mine));
    assert.deepEqual([late, cold.settings.roles.work.model], ["принято", "cx/cx-top"]);
  });
}
