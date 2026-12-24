// Роли на виду: что панель показывает о каждой роли, когда ей это приходит и какими словами роль говорит, что ей мешает.
// Здесь же — окно контекста запуска и сбой входа в подписку посреди хода. Программы подменены, модели не зовутся.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SettingsPatch } from "../contract.ts";
import { Control } from "../control.ts";
import { signInText } from "../engines/signin.ts";
import { Engines, type Engine, type EngineModel } from "../engines/types.ts";
import type { RoleView } from "../role-desk.ts";
import type { RoleId } from "../roles.ts";
import { DEFAULT_SETTINGS, type Settings } from "../schedule.ts";
import { applySettings } from "../settings-patch.ts";
import { endTurn, init, jarvisTools, multiSdk, ok, picks, reply, say, tick, until, type FakeSession } from "./kit.ts";
import { program } from "./role-desk.ts";

/** Ядро с двумя программами: Claude (со своими субагентами) и CX (умеет сводки, отдаёт лимит, порог 90 %). */
function stand(over: Partial<Settings> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-view-"));
  const [cs, xs] = [multiSdk(), multiSdk()];
  const settings: Settings = { ...structuredClone(DEFAULT_SETTINGS), setupDone: true, autoChainLimit: 10, engines: { cx: { on: true } }, ...over };
  /** Что CX сказала о себе: готовность, окна моделей и список моделей; news — «список обновился в фоне». */
  const cx = {
    ready: { ok: true } as Awaited<ReturnType<Engine["available"]>>, windows: {} as Record<string, number>, mute: false, extra: [] as EngineModel[], asked: 0, news: () => {}, pct: 10, claude: 10,
  };
  const names = ["top", "mid", "low"] as const;
  const engines = [
    program("claude", "Claude", cs.q, {
      defaultOn: true, metered: true, ask: async () => ({}), traits: { subagents: true, classifier: true, plan: true, browser: true },
      advice: { work: { effort: "low", why: "правки короткие" }, consult: { effort: "high", why: "трудная развилка" } },
    }),
    program("cx", "CX CLI", xs.q, {
      account: "CX Sub", guardPct: 90, limits: async () => [], ask: async () => ({}),
      advice: { inspect: { effort: "low", why: "много чтения" } },
      available: async () => cx.ready,
      models: async () => {
        cx.asked++;
        return cx.mute ? [] : [...names.map((t) => ({ id: `cx-${t}`, title: `CX CLI ${t}`, hint: "", efforts: ["low", "high"], tier: t, window: cx.windows[`cx-${t}`] ?? null })), ...cx.extra];
      },
      // Без списка своих моделей программа не знает и уровней
      tierModel: (t) => (cx.mute ? null : `cx-${t}`),
      watchModels: (fn) => void (cx.news = fn),
      status: async () => ({ account: cx.ready.ok && !cx.ready.auth ? { kind: "cx", email: null, plan: null } : null }) as any,
      login: async () => ({ url: "https://example.com" }),
    }),
  ];
  const sent: { type: string; payload: any }[] = [];
  const limits = () => [{
    engine: "cx", title: "CX CLI", account: "CX Sub", name: "CX", guardPct: 90, probe: { running: false, lastError: null, lastAt: null },
    groups: [{ group: "CX", models: names.map((t) => `cx/cx-${t}`), windows: [{ window: "weekly", label: "неделя", pct: cx.pct, at: Date.now(), resetsAt: Date.now() + 86400e3, ms: null, fresh: true, history: [] }] }],
  }] as any[];
  const control: Control = new Control({
    emit: (type, payload) => void sent.push({ type, payload: structuredClone(payload) }),
    projects: () => [{ id: "doc:demo", name: "Demo", kind: "documents", status: "active", path: dir }] as any[], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
    settings: () => settings, persist: false, reportGapMs: 0, retryPauseMs: 1, engines, weeklyLimitPct: () => cx.claude, engineLimits: limits,
  });
  const patch = (b: SettingsPatch) =>
    applySettings({
      settings, control, consultants: { has: () => false, hasEffort: () => false, canDraft: () => false }, limits: async () => undefined, arsenal: async () => undefined,
      folders: async () => undefined, changed: () => undefined, save: () => undefined,
    }, b);
  /** Сделать и назвать события ролей и вкладок, которые из этого вышли. */
  const news = async (fn: () => unknown): Promise<string[]> => {
    await settle();
    sent.length = 0;
    await fn();
    await settle();
    return sent.map((e) => e.type).filter((t) => t === "roles" || t === "leads");
  };
  const role = (id: RoleId): RoleView => control.roles.view().find((r) => r.id === id)!;
  /** Роль после того, как ядро переспросило программы. */
  const seen = async (id: RoleId) => (await control.rolesChanged(), role(id));
  const stop = async () => {
    for (const r of control.runs.values()) r.stop();
    await settle();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { control, settings, cx, cs, xs, sent, patch, news, role, seen, stop };
}

/** События ролей идут следом за действием, без ожидания: дать им дойти. Пачка снимков запусков уходит через 80 мс. */
const settle = () => new Promise((r) => setTimeout(r, 100));
const on = (r: RoleView) => (r.now ? `${r.now.engineTitle}: ${r.now.modelLabel} · ${r.now.effort || "—"} (${r.now.effortFrom})` : null);

export async function roleView() {
  await table();
  await stuck();
  await events();
  await lateLists();
  await windows();
  await signedOut();
}

/** Таблица ролей: выбор, на чём роль идёт и откуда мышление. */
async function table() {
  const t = stand({ mainEngine: "claude", roles: picks({ inspect: { model: "cx/tier:low" }, plan: { effort: "high" } }) });
  await t.control.models();
  const all = t.control.roles.view();
  const consultCx = (t.settings.roles.work.model = "cx/tier:mid", t.role("consult"));
  t.settings.roles.work.model = "";
  ok("роли для панели: все девять по порядку, у каждой — название, уровень «авто», выбор владельца, программа и модель сейчас, мышление и откуда оно, совет программы", () => {
    assert.deepEqual(all.map((r) => r.id), ["lead", "helper", "work", "plan", "inspect", "review", "consult", "service", "morning"]);
    const by = Object.fromEntries(all.map((r) => [r.id, r]));
    assert.deepEqual(by.inspect, {
      id: "inspect", title: "Разведка", about: "Ищет и читает, файлы не меняет", tier: "low", pick: { model: "cx/tier:low", effort: "", fallbacks: [] },
      now: { engine: "cx", engineTitle: "CX CLI", model: "cx/cx-low", modelLabel: "CX CLI low", tier: "low", effort: "low", effortFrom: "advice", why: "" }, problem: null, advice: "low — много чтения",
    });
    assert.deepEqual([on(by.work!), on(by.plan!), on(by.lead!)], ["Claude: Claude mid · low (advice)", "Claude: Claude mid · high (owner)", "Claude: Claude mid · — (model)"]);
    assert.deepEqual([on(by.review!), on(by.service!), on(by.consult!)], ["Claude: Claude top · — (model)", "Claude: Claude low · — (model)", "Claude: Claude top · high (advice)"]);
    assert.deepEqual(all.map((r) => r.problem), all.map(() => null));
    assert.equal(by.lead!.advice, null, "совета нет — поля нет");
  });
  ok("консультант у программы без своих субагентов — «недоступен» словами, а не чужая модель", () => {
    assert.equal(consultCx.now, null);
    assert.match(consultCx.problem ?? "", /^Недоступен: у программы CX CLI нет своих субагентов/);
  });
  await t.stop();
}

/** Что роли мешает: каждая причина — своими словами, и ни одной, когда ничего не мешает. */
async function stuck() {
  const t = stand({ mainEngine: "claude", roles: picks({ work: { model: "cx/tier:mid" }, service: { model: "cx/tier:low" }, morning: { model: "cx/tier:mid" } }) });
  await t.control.models();
  const free = await t.seen("work");

  t.cx.ready = { ok: true, auth: signInText("CX Sub") };
  const out = await t.seen("work");
  const outOther = t.role("lead").problem;
  t.cx.ready = { ok: false, error: "Программа cx не найдена" };
  const missing = await t.seen("work");
  t.cx.ready = { ok: true };
  ok("роль на программе без входа просит войти, на пропавшей программе говорит об этом её словами; роли других программ это не задевает, вошла — просьбы нет", () => {
    assert.equal(free.problem, null);
    assert.deepEqual([out.problem, out.now?.model], ["Войди в CX Sub: Настройки → Подписки", "cx/cx-mid"]);
    assert.equal(outOther, null);
    assert.equal(missing.problem, "Программа cx не найдена");
  });
  const again = await t.seen("work");

  t.settings.engines = { cx: { on: false } };
  const offAlone = await t.seen("work");
  t.settings.roles.work.fallbacks = ["tier:mid"];
  const offSpare = await t.seen("work");
  t.settings.engines = { cx: { on: true } };
  t.control.quota.set("cx", Date.now() + 3600e3);
  const shutSpare = await t.seen("work");
  t.settings.roles.work.fallbacks = [];
  const shut = await t.seen("work");
  const shutService = t.role("service");
  const shutMorning = t.role("morning");
  // Резервы есть и у сводок: названы владельцем — идут на них
  t.settings.roles.service.fallbacks = ["tier:low"];
  const spareService = [t.role("service").now?.model, t.role("service").problem, t.control.serviceWait()];
  t.settings.roles.service.fallbacks = [];
  t.control.quota.set("cx", 0);
  ok("программа роли выключена или её лимит исчерпан: с резервом роль показывает резерв и не жалуется, без резерва — причину словами и срок сброса; резерв сводок работает так же, у обхода его нет", () => {
    assert.equal(again.problem, null);
    assert.deepEqual([offAlone.now, /^CX CLI выключен в настройках/.test(offAlone.problem ?? "")], [null, true]);
    for (const r of [offSpare, shutSpare]) assert.deepEqual([r.now?.model, r.problem], ["claude-mid", null]);
    assert.deepEqual([/^идёт резерв: CX CLI выключен в настройках/.test(offSpare.now?.why ?? ""), /^идёт резерв: Лимит подписки CX Sub исчерпан/.test(shutSpare.now?.why ?? ""), shut.now?.why], [true, true, ""]);
    assert.equal(shut.now?.model, "cx/cx-mid", "ждёт свою модель");
    for (const r of [shut, shutService, shutMorning]) assert.match(r.problem ?? "", /^Лимит подписки CX Sub исчерпан, ядро ждёт сброса до /, r.id);
    assert.deepEqual(spareService, ["claude-low", null, null]);
  });

  t.cx.pct = 95;
  const near = ["work", "service", "morning"].map((id) => t.role(id as RoleId));
  t.cx.pct = 10;
  const calm = ["work", "service", "morning"].map((id) => t.role(id as RoleId).problem);
  ok("лимит у порога: роль уходит на лёгкую модель; фоновые сводки и обход ждут и говорят об этом, работа с кликом владельца — нет; порог отпустил — причин нет", () => {
    assert.deepEqual(near.map((r) => r.now?.model), ["cx/cx-low", "cx/cx-low", "cx/cx-low"]);
    assert.deepEqual(near.map((r) => r.now?.why), ["бережёт остаток: лимит CX Sub 95 %", "", "бережёт остаток: лимит CX Sub 95 %"]);
    assert.deepEqual([near[0]!.problem, near[1]!.problem], [null, "Фоновые сводки ждут: лимит CX Sub 95 % не ниже порога."]);
    assert.match(near[2]!.problem ?? "", /^Лимит CX Sub 95 % не ниже порога/);
    assert.deepEqual(calm, [null, null, null]);
  });

  t.settings.roles.plan.model = "cx/cx-huge";
  const typo = t.role("plan");
  t.settings.engines = { claude: { on: false }, cx: { on: false } };
  const none = t.control.roles.view();
  ok("модели у программы нет — роль называет её; ни одной подписки — каждая роль просит подключить", () => {
    assert.deepEqual([typo.now, /Неизвестная модель «cx\/cx-huge»/.test(typo.problem ?? "")], [null, true]);
    assert.deepEqual(none.map((r) => [r.now, r.problem]), none.map(() => [null, "Подключи подписку: Настройки → Подписки"]));
  });
  await t.stop();
}

/** Когда панель узнаёт о ролях: по делу — один раз, без перемен — ни разу. */
async function events() {
  const t = stand({ mainEngine: "claude", engines: { cx: { on: false } } });
  const first = await t.news(() => t.control.models());
  const quiet = await t.news(async () => {
    for (let i = 0; i < 3; i++) await t.control.models();
    await t.control.rolesChanged();
    await t.patch({ workerTurns: 400 });
  });
  const lead = await t.news(() => t.patch({ roles: { lead: { model: "tier:low" } } }));
  const sent = [t.sent.findLast((e) => e.type === "roles")!.payload as RoleView[], t.sent.findLast((e) => e.type === "leads")!.payload[0].model];
  const work = await t.news(() => t.patch({ roles: { work: { effort: "high" } } }));
  const switched = await t.news(() => t.patch({ engines: { cx: { on: true } } }));
  const main = await t.news(() => t.patch({ mainEngine: "cx" }));
  ok("событие ролей: уходит после смены роли, выключателя и основной подписки, с той же таблицей, что в снимке; повторный список моделей и чужая настройка его не шлют; с ролью Джарвиса уходит и список вкладок", () => {
    assert.deepEqual([first, quiet], [["roles", "leads"], []]);
    assert.deepEqual([lead.includes("roles"), lead.includes("leads")], [true, true]);
    assert.deepEqual([on((sent[0] as RoleView[])[0]!), sent[1]], ["Claude: Claude low · — (model)", "tier:low"]);
    assert.deepEqual(work, ["roles"], "роль исполнителя вкладок не меняет");
    assert.deepEqual([switched.filter((x) => x === "roles"), main.includes("roles")], [["roles"], true]);
    assert.deepEqual(t.sent.findLast((e) => e.type === "roles")!.payload, JSON.parse(JSON.stringify(t.control.roles.view())));
  });

  await t.patch({ roles: { lead: { model: "" } } });
  const signedOutAt = await t.news(() => {
    t.cx.ready = { ok: true, auth: signInText("CX Sub") };
    return t.control.engineStatus("cx");
  });
  const asks = t.role("lead").problem;
  const signedIn = await t.news(() => {
    t.cx.ready = { ok: true };
    return t.control.engineStatus("cx");
  });
  const near = await t.news(() => {
    t.cx.pct = 95;
    return t.control.rolesChanged();
  });
  t.cx.pct = 10;
  const shut = await t.news(() => (t.control as any).onQuota({ rejected: true, scope: "all", untilMs: Date.now() + 3600e3, windows: [] }, "cx/cx-mid"));
  const opened = await t.news(() => (t.control as any).onQuota({ rejected: false, scope: "all", untilMs: null, windows: [] }, "cx/cx-mid"));
  ok("событие ролей: выход из подписки и вход, порог лимита, отказ по квоте и её возврат панель видит сразу", () => {
    assert.deepEqual([signedOutAt, asks, signedIn], [["roles"], "Войди в CX Sub: Настройки → Подписки", ["roles"]]);
    assert.ok(near.includes("roles"));
    assert.ok(shut.includes("roles") && shut.includes("leads"));
    assert.ok(opened.includes("roles") && opened.includes("leads"));
  });

  // Помощник на выключенной программе: роли целы, а маршрут его вкладки — нет
  await t.patch({ mainEngine: "claude" });
  const helper = t.control.createLead({ name: "Пятница", model: "cx/tier:mid" });
  await settle();
  const off = await t.news(() => t.patch({ engines: { cx: { on: false } } }));
  const view = t.control.leadsView().find((l) => l.id === helper.id)!;
  ok("программу помощника выключили: вкладка сразу получает причину, хотя роли остались на своей программе", () => {
    assert.ok(off.includes("leads"));
    assert.equal(view.route.model, null);
    assert.match(view.route.why, /^CX CLI выключен в настройках/);
  });
  await t.stop();
}

/** Список моделей, который программа отдала позже, чем его ждали, или обновила в фоне. */
async function lateLists() {
  let answer: (list: EngineModel[]) => void = () => {};
  const model = (id: string): EngineModel => ({ id, title: id, hint: "", efforts: [], tier: "mid" });
  let asked = 0;
  const slow = program("cx", "CX CLI", (() => assert.fail()) as never, { models: () => (asked++, new Promise((r) => (answer = r))) });
  let isOn = true;
  const reg = new Engines([slow], () => isOn, 5);
  let told = 0;
  reg.watchModels(() => told++);
  const empty = await reg.models();
  answer([model("cx-mid")]);
  await tick();
  const [afterLate, cold] = [told, reg.cold("cx")];
  await reg.models();
  answer([model("cx-mid")]);
  await tick();
  const sameAgain = told;
  await reg.models();
  isOn = false;
  answer([model("cx-mid"), model("cx-top")]);
  await tick();
  ok("список моделей пришёл позже срока: реестр отдаёт прежний и говорит о новом, когда тот пришёл; прежний же ответ и выключенная программа — молчат, круга «спросить — опоздать» нет", () => {
    assert.deepEqual([empty, asked], [[], 3]);
    assert.deepEqual([afterLate, cold, sameAgain, told], [1, false, 1, 1]);
  });

  const t = stand({ mainEngine: "cx" });
  t.cx.mute = true;
  await t.control.models();
  const waits = t.role("lead");
  const gate = (input: unknown) => (t.control as any).jarvisGate("mcp__jarvis__self_config", input, false) as { card?: { title: string } } | null;
  t.settings.mainEngine = "claude";
  const [unseen, unseenName] = [gate({ roles: { work: { model: "cx/tier:low" } } }), gate({ roles: { inspect: { model: "cx/cx-new" } } })];
  t.settings.mainEngine = "cx";
  ok("список моделей программы ещё не пришёл, а Джарвис уже отдаёт ей роль — карточка владельца, как и с готовым списком", () => {
    for (const v of [unseen, unseenName]) assert.ok(v?.card, "к записи настроек список придёт, и правка прошла бы без владельца");
  });
  const come = await t.news(() => {
    t.cx.mute = false;
    t.cx.news();
  });
  const now = t.role("lead");
  const extra = await t.news(() => {
    t.cx.extra = [model("cx-new")];
    t.cx.news();
  });
  const rows = await t.control.models();
  ok("программа ответила в фоне: роли и список моделей в панели оживают без её запроса; новая модель, которой роли не касаются, тоже шлёт событие — по нему панель перечитает список", () => {
    assert.deepEqual([waits.now, waits.problem], [null, "Список моделей CX CLI ещё не получен"]);
    assert.ok(come.includes("roles"));
    assert.deepEqual([now.now?.model, now.problem], ["cx/cx-mid", null]);
    assert.deepEqual(extra, ["roles"]);
    assert.ok(rows.some((m) => m.value === "cx/cx-new"));
  });
  // Вошёл в карточке подписки, а списка ещё нет: ядро спрашивает его само
  t.cx.mute = true;
  await t.stop();
  const late = stand({ mainEngine: "cx" });
  late.cx.mute = true;
  await late.control.models();
  late.cx.mute = false;
  const asks = late.cx.asked;
  await late.control.engineStatus("cx");
  await settle();
  ok("вход замечен карточкой подписки, а моделей ещё нет — ядро спрашивает список само, роль оживает", () => {
    assert.equal(late.cx.asked, asks + 1);
    assert.equal(late.role("lead").now?.model, "cx/cx-mid");
  });
  await late.stop();
}

/** Окно контекста: слово программы в ходе сильнее её же списка моделей, а без обоих поля нет — панель берёт общее. */
async function windows() {
  const t = stand({ mainEngine: "claude" });
  t.cx.windows = { "cx-mid": 400_000 };
  await t.control.models();
  const start = (model: string) => t.control.startWorker({ projectId: "doc:demo", task: "Посмотри проект", model, mode: "default", role: "inspect" });
  const plain = start("tier:mid");
  const listed = start("cx/tier:mid");
  await tick();
  const before = [plain.view().ctxWindow, listed.view().ctxWindow];
  const s = t.xs.sessions.at(-1)!;
  init(s, "w-1");
  s.push({ type: "window", window: 272_000 });
  await tick();
  const told = [listed.view().ctxWindow, t.control.list().find((r) => r.id === listed.id)!.ctxWindow];
  const saved = JSON.parse(JSON.stringify(listed.snapshot()));
  await listed.setModel("cx/cx-low");
  const moved = listed.view().ctxWindow;
  const other = stand({ mainEngine: "claude" });
  other.control.restoreAll([{ ...saved, view: { ...saved.view, id: "old-run" } } as never]);
  const back = other.control.get("old-run").view().ctxWindow;
  ok("окно контекста запуска: до первого хода — из списка моделей программы, дальше — из её события; сменилась модель — прежнее не держится, перезапуск ядра его не теряет; программа не назвала — поля нет", () => {
    assert.deepEqual(before, [undefined, 400_000]);
    assert.deepEqual(told, [272_000, 272_000]);
    assert.equal(moved, undefined);
    assert.equal(back, 272_000);
    assert.ok(!("ctxWindow" in plain.view()));
  });
  await t.stop();
  await other.stop();
}

/** Программа не вошла в подписку посреди работы: её просьба войти — в ленте, в отчёте и у роли; повтора нет. */
async function signedOut() {
  const t = stand({ mainEngine: "cx" });
  await t.control.models();
  const talk = t.control.sendJarvis("Начало");
  await until(() => t.xs.sessions.length > 0);
  const lead = t.xs.sessions[0]!;
  init(lead, "lead");
  await tick();
  const order = async (task: string) => {
    const n = t.xs.sessions.length;
    await jarvisTools(lead).dispatch_worker.handler({ project: "Demo", role: "inspect", task }, {});
    await until(() => t.xs.sessions.length > n);
    const s = t.xs.sessions.at(-1)!;
    init(s, `w-${n}`);
    return { s, run: [...t.control.runs.values()].findLast((r) => r.kind === "worker")! };
  };
  const notes = (r: { items: any[] }) => r.items.filter((i) => i.k === "note").map((i) => i.text as string);
  const words = signInText("CX Sub");
  const card = (id: string) => talk.items.find((i: any) => i.k === "delegation" && i.runId === id) as any;

  // Отказ приходит репликой и итогом; 529 рядом с отказом входа не повод повторять
  const a = await order("Посмотри шапку сайта");
  const got = await t.news(async () => {
    t.cx.ready = { ok: true, auth: words };
    a.s.push({ type: "failure", kind: "auth", text: words });
    a.s.push({ type: "assistant", parent_tool_use_id: null, isApiErrorMessage: true, message: { id: "x", model: "<synthetic>", content: [{ type: "text", text: "API Error: 529 overloaded" }] } });
    a.s.push({ type: "result", subtype: "success", is_error: true, api_error_status: 529, result: "API Error: 529 overloaded", duration_ms: 1, num_turns: 0 });
  });
  // Отказ уронил сам процесс программы
  const b = await order("Посмотри подвал сайта");
  b.s.push({ type: "failure", kind: "auth", text: words });
  b.s.push({ crash: `${words}. Профиль не вошёл.` });
  await until(() => b.run.status === "error", 500);
  // Обратная сторона: обычный сбой запроса остаётся «ход оборван»
  t.cx.ready = { ok: true };
  const c = await order("Посмотри меню сайта");
  c.s.push({ type: "result", subtype: "success", is_error: true, api_error_status: 500, result: "API Error: 500", duration_ms: 1, num_turns: 0 });
  await until(() => c.run.turnCut !== null);
  await settle();
  ok("программа не вошла в подписку: в ленте и карточке — её просьба войти, а не «ход оборван», повтора нет, роль просит войти сразу; обычный сбой запроса — по-прежнему «ход оборван»", () => {
    assert.deepEqual([a.run.turnCut?.kind, a.run.retryPending], ["auth", false]);
    assert.match(notes(a.run).at(-1)!, /^Войди в CX Sub: Настройки → Подписки\. Программа не вошла в подписку, поэтому ход не состоялся/);
    for (const r of [a.run, b.run]) assert.ok(!notes(r).some((x) => /Ход оборван|Сессия упала/.test(x)), notes(r).join(" | "));
    assert.deepEqual([card(a.run.id).state, card(a.run.id).summary], ["error", words]);
    assert.ok(got.includes("roles"));
    assert.match(notes(b.run).at(-1)!, /^Войди в CX Sub: Настройки → Подписки/);
    assert.deepEqual([c.run.turnCut?.kind, notes(c.run).some((x) => /^Ход оборван: запрос к серверу модели не прошёл \(500\)/.test(x))], ["api", true]);
  });

  // Отчёты об этих ходах — ведущему: где чинить может только владелец, там так и сказано
  reply(lead, say("Жду"));
  await endTurn(lead);
  await until(() => lead.prompts.length > 1, 500);
  await settle();
  const told = lead.prompts.slice(1).join("\n");
  const part = (id: string) => told.split(/(?=#\/r\/)/).filter((x) => x.startsWith(`#/r/${id}`)).join("\n");
  ok("отчёт ведущему об оборванном входе говорит, что войти может только владелец; об обычном сбое — нет", () => {
    assert.match(part(a.run.id), /не вошла в подписку, а войти может только владелец/);
    assert.match(part(b.run.id), /Войди в CX Sub: Настройки → Подписки/);
    assert.doesNotMatch(part(c.run.id), /войти может только владелец/);
  });
  await t.stop();

  // Сам разговор Джарвиса: вошёл владелец в подписку или нет, первым видно здесь
  const own = async (fail: (s: FakeSession) => void) => {
    const w = stand({ mainEngine: "cx" });
    await w.control.models();
    const run = w.control.sendJarvis("Привет");
    await until(() => w.xs.sessions.length > 0);
    const s = w.xs.sessions[0]!;
    init(s, "lead");
    await tick();
    w.cx.ready = { ok: true, auth: words };
    s.push({ type: "failure", kind: "auth", text: words });
    fail(s);
    await until(() => run.turnCut !== null || run.status === "error", 500);
    await settle();
    const out = { notes: notes(run), error: run.error, retry: run.retryPending, sessions: w.xs.sessions.length, role: w.role("lead").problem };
    // Владелец вошёл: разговор продолжается
    w.cx.ready = { ok: true };
    const next = w.control.sendJarvis("Вошёл, продолжай");
    await until(() => w.xs.sessions.length > 1, 500);
    const alive = [w.xs.sessions.length, next.id === run.id, (await w.seen("lead")).problem];
    await w.stop();
    return { ...out, alive };
  };
  const cut = await own((s) => s.push({ type: "result", subtype: "success", is_error: true, api_error_status: 529, result: "API Error: 529 overloaded", duration_ms: 1, num_turns: 0 }));
  const fell = await own((s) => s.push({ crash: `${words}. Профиль не вошёл.` }));
  ok("Джарвис на программе без входа: в разговоре — просьба войти, а не «ход оборван» и не «сессия упала», повтора при 529 нет; владелец вошёл — следующая реплика идёт", () => {
    for (const x of [cut, fell]) {
      assert.equal(x.notes.length, 1, x.notes.join(" | "));
      assert.match(x.notes[0]!, /^Войди в CX Sub: Настройки → Подписки/);
      assert.deepEqual([x.retry, x.sessions, x.role], [false, 1, words]);
    }
    assert.equal(fell.error, `${words}. Профиль не вошёл.`);
    // Оборванный ход продолжает тот же разговор, упавший — новый
    assert.deepEqual([cut.alive, fell.alive], [[2, true, null], [2, false, null]]);
  });
}
