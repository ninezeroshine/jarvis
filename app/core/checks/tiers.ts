// Уровни моделей и консультант старшей модели (решение владельца 06.12): реестр уровней у движков, разовый переезд
// настроек и профилей, порог и отклонённое окно своего лимита старшей модели, полномочия self_config, утренний обход,
// консультант в запуске исполнителя — счёт, порог, вложенный зов, замер. Без модели: подменённые SDK и временные файлы.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { claude, claudeQuota, claudeTierRef } from "../engines/claude.ts";
import { Engines, type Engine } from "../engines/types.ts";
import { parseTier, tierRaise } from "../engines/tiers.ts";
import { defaultFamily, familyTier, freshest } from "../antigravity/models.ts";
import { Leads } from "../leads.ts";
import { preGate, type PolicyFacts } from "../policy.ts";
import { TIERS_REV, loadSettings, validWorkerCompact } from "../schedule.ts";
import { endTurn, fakeSettings, init, multiSdk, ok, picks, tick, type FakeSession, until } from "./kit.ts";

/** Служебный процесс Claude Code с заданным списком моделей (supportedModels). */
const listSdk = (list: unknown[]) => () =>
  Object.assign((async function* () {})(), { supportedModels: async () => list, interrupt: async () => undefined, close: () => undefined }) as any;

export async function tiers() {
  // ---------- Реестр: уровень по семье, ссылка на уровень, свой лимит ----------
  {
    const bare = new Engines([claude({ query: listSdk([]) })]);
    ok("уровень модели Claude — по семье: новая версия семьи без правки кода, псевдоним, семья без объявления — «не объявлен», но запускается", () => {
      assert.deepEqual(["claude-opus-6-0", "opus", "fable", "claude-fable-9-1", "sonnet", "claude-haiku-7-0"].map((m) => bare.tierOf(m)), ["mid", "mid", "top", "top", "low", "low"]);
      assert.equal(bare.tierOf("claude-newfam-1"), null);
      assert.ok(bare.knows("claude-newfam-1"));
      // «default» без списка Claude Code: что за ним стоит, ядро не знает
      assert.equal(bare.tierOf("default"), null);
      // ссылка для переезда — только у семьи, которая ведёт свой уровень: «haiku» не становится tier:low (там Sonnet)
      assert.deepEqual(["claude-opus-5-5", "opus", "fable", "sonnet", "haiku", "claude-newfam-1", "default", "gemini-4-neon"].map(claudeTierRef), ["tier:mid", "tier:mid", "tier:top", "tier:low", null, null, null, null]);
    });
    ok("имя модели — без регистра и хвоста в скобках: «Sonnet» — лёгкая, «fable[1m]» — старшая со своим лимитом; семья — по реестру", () => {
      assert.deepEqual(["Sonnet", "HAIKU", "Opus", "fable[1m]", "claude-opus-5-5[1m]"].map((m) => bare.tierOf(m)), ["low", "low", "mid", "top", "mid"]);
      assert.deepEqual([bare.resolve("Fable[1M]"), bare.ownLimit("fable[1m]"), bare.ownLimit("Fable")], ["fable[1m]", "Fable", "Fable"]);
      assert.deepEqual([bare.family("claude-opus-5-5"), bare.family("Opus"), bare.family("opus[1m]")], ["opus", "opus", "opus"]);
    });
    ok("ссылка на уровень: tier:mid и tier:TOP — псевдонимы семей; модель уровня у движка; свой лимит есть только у старшей", () => {
      assert.deepEqual([bare.resolve("tier:mid"), bare.resolve("tier:TOP"), bare.resolve("tier:low"), bare.resolve("tier:huge")], ["opus", "fable", "sonnet", null]);
      assert.deepEqual([bare.pick("top", "claude"), bare.pick("mid", "claude")], ["fable", "opus"]);
      assert.deepEqual([bare.ownLimit("claude-fable-5-2"), bare.ownLimit("fable"), bare.ownLimit("opus"), bare.ownLimit("claude-newfam-1")], ["Fable", "Fable", null, null]);
      assert.deepEqual([parseTier("tier:mid"), parseTier(" TIER:low "), parseTier("opus")], ["mid", "low", null]);
    });
    ok("«старшая» для счёта, порога и обхода — только объявленный верхний уровень или свой лимит: «Sonnet», «default» до списка и новая семья — нет", () => {
      assert.deepEqual(["fable", "claude-fable-5-2", "Fable[1m]", "Sonnet", "Haiku", "default", "claude-newfam-1", "opus"].map((m) => bare.isTop(m)), [true, true, true, false, false, false, false, false]);
    });
    ok("подъём модели по умолчанию (self_config): по ступени; на модель без объявленного уровня — подъём с рабочей и лёгкой, не со старшей", () => {
      assert.deepEqual([tierRaise("mid", "top"), tierRaise("low", "mid"), tierRaise("top", "mid"), tierRaise("mid", "mid")], [true, true, false, false]);
      assert.deepEqual([tierRaise("mid", null), tierRaise("low", null), tierRaise("top", null), tierRaise(null, null), tierRaise(null, "top"), tierRaise(null, "mid")], [true, true, false, false, true, false]);
    });
    ok("уровни Antigravity — по имени линейки, а не по версии: «gemini-5-neon» — старшая без правки", () => {
      assert.deepEqual(["gemini-4-neon", "gemini-5-neon", "gemini-4-carbon", "gemini-3.8-flash", "gemini-helium", "gemini-4-hydrogen", "gemini-4-orbit"].map(familyTier), ["top", "top", "mid", "low", "low", "low", null]);
    });
    ok("семья Gemini без номера версии — самая свежая: Helium впереди Hydrogen, Argon и Flash в любом порядке списка; с номерами — больший", () => {
      for (const list of [["gemini-4-hydrogen", "gemini-helium", "gemini-4-argon"], ["gemini-helium", "gemini-4-hydrogen", "gemini-3.8-flash"]]) assert.equal(freshest(list, "low"), "gemini-helium");
      assert.deepEqual([freshest(["gemini-3.8-flash", "gemini-4-hydrogen"], "low"), freshest(["gemini-4-neon", "gemini-5-neon"], "top"), freshest(["gemini-4-neon"], "mid")], ["gemini-4-hydrogen", "gemini-5-neon", null]);
    });
    ok("умолчание Gemini: Neon, пока программа не сказала обратного; на плане без Neon — предложенная семья, а не недоступная и не чужая группа", () => {
      const list = (...ids: string[]) => ids.map((id) => ({ id, title: id, levels: ["high"] }));
      assert.deepEqual([defaultFamily([]), defaultFamily(list("gemini-helium", "gemini-4-neon"))], ["gemini-4-neon", "gemini-4-neon"]);
      assert.equal(defaultFamily(list("claude-opus-5-5", "gemini-pro-orchestrator", "gemini-4-hydrogen", "gemini-helium")), "gemini-helium");
      assert.equal(defaultFamily(list("claude-opus-5-5")), "gemini-4-neon");
    });
    const listed = new Engines([claude({ query: listSdk([{ value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "" }, { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2", description: "" }]) })]);
    const models = await listed.models(true);
    ok("«default» узнаётся по resolvedModel из списка Claude Code; строки списка несут уровень и свой лимит", () => {
      assert.equal(listed.tierOf("default"), "mid");
      assert.deepEqual(models.map((m) => [m.id, m.tier, m.ownLimit ?? null]), [["default", "mid", null], ["fable", "top", "Fable"]]);
    });
    // Другой движок: ссылка с префиксом разбирается его реестром; выключенный движок ссылку не разбирает
    const other: Engine = {
      id: "other", title: "Other CLI", traits: { classifier: true, browser: false, subagents: false, transcript: false, plan: true, readOnly: true, lead: false, worker: true, ownerMcp: false, projectRules: false },
      resolve: (n) => (n === "o-big" || n === "o-mid" ? n : null), tierOf: (m) => (m === "o-big" ? "top" : m === "o-mid" ? "mid" : null), tierModel: (t) => (t === "top" ? "o-big" : t === "mid" ? "o-mid" : null),
      models: async () => [], efforts: () => [], available: async () => ({ ok: true }), query: (() => undefined) as any,
    };
    let on = true;
    const two = new Engines([claude({ query: listSdk([]) }), other], (id) => (id === "other" ? on : undefined));
    const onRes = [two.resolve("other/tier:mid"), two.pick("top", "other"), two.tierOf("other/o-big")];
    on = false;
    const offRes = [two.resolve("other/tier:mid"), two.pick("top", "other")];
    ok("ссылка на уровень другого движка: other/tier:mid — модель уровня у него; выключенный движок ссылку не разбирает", () => {
      assert.deepEqual(onRes, ["other/o-mid", "other/o-big", "top"]);
      assert.deepEqual(offRes, [null, null]);
    });
  }

  // ---------- Разовый переезд настроек и профилей (временные файлы) ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-tiers-"));
    const file = path.join(dir, "settings.json");
    const original = JSON.stringify({ jarvisModel: "claude-fable-5-2", inspectModel: "opus", fableGuardPct: null, limitGuardPct: 98 });
    fs.writeFileSync(file, original);
    const moved: string[] = [];
    const first = loadSettings({ file, migrate: claudeTierRef, onMigrated: (m) => void moved.push(m.jarvisFrom) });
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    const backup = fs.readFileSync(`${file}.before-tiers-${TIERS_REV}`, "utf8");
    const second = loadSettings({ file, migrate: claudeTierRef, onMigrated: (m) => void moved.push(m.jarvisFrom) });
    // владелец после переезда выбрал «как общий»: переезд больше не возвращает 80 %
    fs.writeFileSync(file, JSON.stringify({ ...onDisk, topGuardPct: null }));
    const later = loadSettings({ file, migrate: claudeTierRef });
    fs.writeFileSync(file, JSON.stringify({ jarvisModel: "default", inspectModel: "haiku", fableGuardPct: 90 }));
    const own = loadSettings({ file, migrate: claudeTierRef });
    const backupKept = fs.readFileSync(`${file}.before-tiers-${TIERS_REV}`, "utf8");
    fs.writeFileSync(file, JSON.stringify({ jarvisModel: "opus" }));
    const readOnly = loadSettings({ file });
    ok("переезд настроек: Джарвис — на рабочий уровень, имя разведки — ссылка на уровень, порог Fable не задан — 80 %; идёт один раз, пишет файл, копия прежнего рядом, прежнее поле порога на месте для отката", () => {
      assert.deepEqual([first.mainEngine, first.roles.lead.model, first.roles.inspect.model, first.topGuardPct, first.tiersRev, first.consultCap], ["claude", "", "tier:mid", 80, TIERS_REV, 2]);
      assert.deepEqual([onDisk.jarvisModel, onDisk.topGuardPct, "fableGuardPct" in onDisk, onDisk.fableGuardPct], ["tier:mid", 80, true, null]);
      assert.equal(backup, original);
      assert.deepEqual(moved, ["claude-fable-5-2"]);
      assert.deepEqual([second.roles, second.topGuardPct], [first.roles, 80]);
    });
    ok("переезд не трогает выбор владельца: «как общий» остаётся, свой порог Fable переносится и сохраняется, «haiku» разведки остаётся, копия первого переезда не перезаписана; без migrate файл только читается", () => {
      assert.equal(later.topGuardPct, null);
      assert.deepEqual([own.topGuardPct, own.fableGuardPct, own.roles.inspect.model, own.roles.lead.model], [90, 90, "haiku", ""]);
      assert.equal(backupKept, original);
      assert.deepEqual([readOnly.roles.lead.model, readOnly.tiersRev, JSON.parse(fs.readFileSync(file, "utf8")).jarvisModel], ["opus", undefined, "opus"]);
    });
    ok("поля 06.12 без переезда: в старом файле их нет — сжатие 400 тыс., подсказка у ведущего выключена, файл не переписан; негодное значение — умолчание, 0 — годится", () => {
      assert.deepEqual([readOnly.workerCompactK, readOnly.leadSuggestions, "workerCompactK" in JSON.parse(fs.readFileSync(file, "utf8"))], [400, false, false]);
      assert.deepEqual([0, 100, 400, 1000, 50, 1001, 250.5, "400", null].map(validWorkerCompact), [true, true, true, true, false, false, false, false, false]);
      fs.writeFileSync(file, JSON.stringify({ workerCompactK: 50, leadSuggestions: "да" }));
      const bad = loadSettings({ file });
      fs.writeFileSync(file, JSON.stringify({ workerCompactK: 0, leadSuggestions: true }));
      const set = loadSettings({ file });
      assert.deepEqual([bad.workerCompactK, bad.leadSuggestions, set.workerCompactK, set.leadSuggestions], [400, false, 0, true]);
    });
    // Профили помощников: имя с объявленным уровнем — ссылка, один раз (отметка в файле)
    const leadsFile = path.join(dir, "leads.json");
    const prof = (id: string, model: string) => ({ id, name: `П${id.slice(0, 3)}`, model, effort: "", projectId: null, about: "", createdAt: 1, closedAt: null });
    const leadsOriginal = JSON.stringify({ leads: [prof("aaaa1111", "opus"), prof("bbbb2222", "claude-newfam-1"), prof("cccc3333", "haiku")] });
    fs.writeFileSync(leadsFile, leadsOriginal);
    const host = {} as any;
    const move = (m: string) => claudeTierRef(m) ?? m;
    const l1 = new Leads(host, leadsFile, 0, move);
    const saved = JSON.parse(fs.readFileSync(leadsFile, "utf8"));
    const leadsBackup = fs.readFileSync(`${leadsFile}.before-tiers-${TIERS_REV}`, "utf8");
    fs.writeFileSync(leadsFile, JSON.stringify({ tiersRev: TIERS_REV, leads: [prof("aaaa1111", "claude-opus-5-5")] }));
    const l2 = new Leads(host, leadsFile, 0, move);
    ok("переезд профилей помощников: «opus» → tier:mid, семья без уровня и «haiku» остаются, копия прежнего файла рядом; с отметкой в файле модель владельца не трогается", () => {
      assert.deepEqual(l1.helpers().map((l) => l.profile.model), ["tier:mid", "claude-newfam-1", "haiku"]);
      assert.equal(saved.tiersRev, TIERS_REV);
      assert.equal(leadsBackup, leadsOriginal);
      assert.deepEqual(l2.helpers().map((l) => l.profile.model), ["claude-opus-5-5"]);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Отклонённое окно: свой лимит старшей модели закрывает её, а не подписку ----------
  {
    ok("окна события лимита: отклонён только свой лимит старшей — scope own; общий отказ события — all; отказ отдельного окна при разрешённом запросе подписку не закрывает", () => {
      // rejected, scope, срок и отклонённые окна со своим лимитом — то, по чему решает ядро (core/quota.ts)
      const brief = (info: unknown, own?: Record<string, string>) => {
        const s = claudeQuota(info, own);
        return { rejected: s.rejected, scope: s.scope, untilMs: s.untilMs, own: s.windows.filter((w) => w.own && w.rejected).map((w) => w.own) };
      };
      const own = brief({ status: "rejected", rateLimitType: "seven_day_overage_included", unifiedWindows: { seven_day: { utilization: 0.5, status: "allowed" }, seven_day_overage_included: { utilization: 1, status: "rejected", resetsAt: 2e9 } } });
      assert.deepEqual(own, { rejected: true, scope: { own: "Fable" }, untilMs: 2e12, own: ["Fable"] });
      const all = brief({ status: "rejected", rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 1, status: "rejected" } } });
      assert.deepEqual([all.rejected, all.scope, all.own], [true, "all", []]);
      assert.deepEqual(brief({ status: "allowed", unifiedWindows: { seven_day: { utilization: 0.2, status: "allowed" } } }), { rejected: false, scope: "all", untilMs: null, own: [] });
      // запрос разрешён, отклонено отдельное окно — подписку это не закрывает (только свой лимит старшей — по своему окну)
      assert.deepEqual(brief({ status: "allowed", rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 0.5, status: "allowed" }, five_hour: { utilization: 1, status: "rejected" } } }), { rejected: false, scope: "all", untilMs: null, own: [] });
      assert.deepEqual(brief({ status: "allowed", unifiedWindows: { seven_day_overage_included: { utilization: 1, status: "rejected", resetsAt: 2e9 } } }).own, ["Fable"]);
      // имя своего лимита и окно — из реестра движка, а не из кода ядра
      assert.deepEqual(brief({ status: "rejected", rateLimitType: "seven_day_big" }, { seven_day_big: "Big" }), { rejected: true, scope: { own: "Big" }, untilMs: null, own: [] });
    });
    const { q } = multiSdk();
    const c = new Control({ emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(), query: q, persist: false });
    const week = { utilization: 0.4, resetsAt: Math.round(Date.now() / 1000) + 3600, status: "allowed" };
    const event = (info: unknown) => (c as any).onQuota(claudeQuota(info), "opus");
    event({ status: "rejected", rateLimitType: "seven_day_overage_included", unifiedWindows: { seven_day: week, seven_day_overage_included: { utilization: 1, status: "rejected", resetsAt: week.resetsAt } } });
    const afterOwn = [c.limitBlocked("opus"), c.limitBlocked("claude-fable-5-2"), c.limitBlocked("haiku")];
    // запрос разрешён, окно 5 часов отклонено — ничего не закрывается (раньше закрывало бы всю подписку)
    event({ status: "allowed", rateLimitType: "seven_day", unifiedWindows: { seven_day: week, five_hour: { utilization: 1, status: "rejected", resetsAt: week.resetsAt } } });
    const afterWindow = [c.limitBlocked("opus"), c.limitBlocked("fable")];
    event({ status: "rejected", rateLimitType: "seven_day", unifiedWindows: { seven_day: { ...week, status: "rejected" } } });
    ok("событие запуска на рабочей модели с отклонённым окном старшей закрывает только старшую; отказ отдельного окна при разрешённом запросе — ничего; общий отказ — всю подписку", () => {
      assert.deepEqual(afterOwn, [false, true, false]);
      assert.deepEqual(afterWindow, [false, true], "разрешённый запрос без окна старшей её блокировку не снимает");
      assert.deepEqual([c.limitBlocked("opus"), c.limitBlocked("fable")], [true, true]);
    });
  }

  // ---------- Политика: консультация в перехвате ----------
  {
    const facts = (call: boolean, refusal: string | null): PolicyFacts =>
      ({ kind: "worker", role: "work", mode: "auto", cwd: os.tmpdir(), planAuto: false, runGrants: true, ownerServer: false, grants: [], browser: () => ({ kind: "free" }), rememberSite: () => undefined, consult: { call: () => call, refusal: () => refusal } }) as unknown as PolicyFacts;
    const agent = { name: "Agent", input: { subagent_type: "consultant", prompt: "Как лучше?" } };
    ok("перехват: консультация в пределах — без карточки; отказ — deny со словами, не карточка; из субагента — отказ; обычный субагент правило не трогает", () => {
      assert.equal(preGate(agent, facts(true, null), false), null);
      assert.deepEqual(preGate(agent, facts(true, "исчерпаны"), false), { decision: "deny", reason: "исчерпаны" });
      assert.equal(preGate(agent, facts(true, null), true)?.decision, "deny");
      assert.equal(preGate(agent, facts(false, "исчерпаны"), false), null);
    });
  }

  // ---------- Консультант в запуске исполнителя ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-consult-"));
    const projs = [{ id: "doc:lab", name: "Lab", path: dir, kind: "documents", status: "active" }] as any[];
    const { sessions, q } = multiSdk();
    let over: Record<string, unknown> = {};
    let pct: number | null = null;
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings(over), modelLimitPct: () => pct, query: q, persist: false, reportGapMs: 0,
    });
    await c.models();
    const start = async (model: string, role: "work" | "plan" | "inspect") => {
      const r = c.startWorker({ projectId: "doc:lab", task: "Почини кассу", model, mode: role === "plan" ? "plan" : role === "inspect" ? "default" : "auto", role });
      await tick();
      return { run: r, s: sessions.at(-1)! };
    };
    const w = await start("tier:mid", "work");
    const plan = await start("opus", "plan");
    const scout = await start("opus", "inspect");
    // план и разведка дальше не нужны: останавливаем, чтобы их процессы не висели до конца проверки
    plan.run.stop();
    scout.run.stop();
    await tick();
    const onTop = await start("fable", "work");
    ok("исполнителю с правками на рабочей модели ядро объявляет консультанта на старшей (15 шагов) и строку рамки; плану, разведке и запуску на старшей — нет; советник выключен всем", () => {
      assert.equal(w.run.model, "opus");
      assert.deepEqual([w.s.options.agents?.consultant?.model, w.s.options.agents?.consultant?.maxTurns, w.s.options.agents?.consultant?.disallowedTools, w.s.options.agents?.consultant?.effort], ["fable", 15, ["Agent", "Workflow"], "high"]);
      assert.match(w.s.options.systemPrompt.append, /советника \(advisor\) в запусках Jarvis нет: трудное идёт консультанту — субагенту consultant[^\n]*на обычной задаче он не нужен[^\n]*до 2 на задачу/);
      assert.match(w.s.options.agents.consultant.prompt, /Правка — только чтобы проверить совет/);
      for (const x of [plan, scout, onTop]) assert.equal(x.s.options.agents, undefined);
      for (const x of [w, plan, scout, onTop]) assert.equal(x.s.options.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, "1");
    });
    const opts = () => ({ signal: new AbortController().signal });
    let seq = 0;
    const hook = (s: FakeSession, tool_input: Record<string, unknown>, sub = false, tool_name = "Agent") => {
      const id = `t${++seq}`;
      return s.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: id, ...(sub ? { agent_id: "a1" } : {}) }, id, opts());
    };
    // Вызов состоялся: перехват после инструмента для последнего вызова
    const post = (s: FakeSession) => s.options.hooks.PostToolUse[0].hooks[0]({ hook_event_name: "PostToolUse", tool_name: "Agent", tool_input: {}, tool_response: {}, tool_use_id: `t${seq}` }, `t${seq}`, opts());
    const notes = (re: RegExp) => w.run.items.filter((x) => x.k === "note" && re.test(x.text)).map((x) => (x as any).text);
    init(w.s, "w-1");
    const plain = await hook(w.s, { subagent_type: "Explore", prompt: "найди файлы" });
    const lower = await hook(w.s, { subagent_type: "general-purpose", model: "Sonnet", prompt: "лёгкий вопрос" });
    const nested = await hook(w.s, { subagent_type: "consultant", prompt: "вопрос" }, true);
    const one = await hook(w.s, { subagent_type: "consultant", prompt: "вопрос 1", name: "советчик" });
    const beforePost = notes(/^Консультация/).length;
    await post(w.s);
    pct = 85;
    const overGuard = await hook(w.s, { subagent_type: "consultant", prompt: "вопрос при 85 %" });
    pct = 70;
    const two = await hook(w.s, { subagent_type: "general-purpose", model: "fable", prompt: "вопрос 2" });
    await post(w.s);
    const three = await hook(w.s, { subagent_type: "consultant", prompt: "вопрос 3" });
    // продолжение консультанта сообщением по его имени — тоже консультация
    const again = await hook(w.s, { to: "советчик", message: "а если так?" }, false, "SendMessage");
    const other = await hook(w.s, { to: "кто-то", message: "привет" }, false, "SendMessage");
    over = { consultCap: 0 };
    const off = await hook(w.s, { subagent_type: "consultant", prompt: "вопрос 4" });
    over = {};
    const deny = (o: any) => (o.hookSpecificOutput?.permissionDecision === "deny" ? String(o.hookSpecificOutput.permissionDecisionReason) : null);
    ok("консультант: обычный субагент и «Sonnet» не считаются; зов из субагента — отказ; первый зов проходит, засчитан по состоявшемуся вызову; выше порога — отказ без карточки с заметкой; Agent на старшей считается; сверх счётчика, SendMessage консультанту и при выключенном — отказ", () => {
      assert.deepEqual([plain, lower], [{}, {}]);
      assert.match(deny(nested) ?? "", /зовёт только сам исполнитель/);
      assert.deepEqual(one, {});
      assert.equal(beforePost, 0);
      assert.match(deny(overGuard) ?? "", /старшая модель сейчас недоступна — лимит Fable 85 % не ниже порога 80 %\. Реши сам/);
      assert.deepEqual(two, {});
      assert.match(deny(three) ?? "", /по этой задаче исчерпаны \(2 из 2\)\. Реши сам/);
      assert.match(deny(again) ?? "", /исчерпаны/);
      assert.deepEqual(other, {});
      assert.match(deny(off) ?? "", /выключен владельцем/);
      assert.deepEqual(notes(/^Консультация/), ["Консультация старшей модели · 1 из 2 за задачу", "Консультация старшей модели · 2 из 2 за задачу"]);
      assert.equal(notes(/^Консультант старшей модели недоступен: лимит Fable 85 % не ниже порога 80 %\. Исполнитель решает сам$/).length, 1);
      assert.equal(w.run.items.some((x) => x.k === "permission"), false);
    });
    // Замер: modelUsage накопительный — строка на разницу, рабочая модель в замер не идёт
    const usage = (fable: number[], opus = 1000) => ({ "claude-fable-5-2": { inputTokens: fable[0], cacheCreationInputTokens: fable[1], cacheReadInputTokens: fable[2], outputTokens: fable[3] }, "claude-opus-5-5": { inputTokens: opus, outputTokens: 50 } });
    w.s.push({ type: "result", subtype: "success", duration_ms: 10, num_turns: 1, modelUsage: usage([2, 9812, 0, 103]) });
    await tick();
    const lineOne = w.run.takeConsultLine();
    w.s.push({ type: "result", subtype: "success", duration_ms: 10, num_turns: 1, modelUsage: usage([2, 9812, 0, 103], 5000) });
    await tick();
    const lineSame = w.run.takeConsultLine();
    w.s.push({ type: "result", subtype: "success", duration_ms: 10, num_turns: 1, modelUsage: usage([4, 12000, 9812, 300]) });
    await tick();
    const spend = w.run.items.filter((x) => x.k === "note" && /^Расход/.test(x.text)).map((x) => (x as any).text);
    ok("замер старшей модели из modelUsage итога: разница с прошлым итогом, ход без её расхода строки не даёт; строка ядра для отчёта — с прошлого отчёта", () => {
      assert.equal(spend.length, 2);
      assert.match(spend[0]!, /за ход, токенов: вход 10 тыс\., из кэша 0, выход 103$/);
      assert.match(spend[1]!, /вход 2 тыс\., из кэша 10 тыс\., выход 197$/);
      assert.match(lineOne ?? "", /^консультаций старшей модели в этом ходе: 2, по задаче 2 из 2; расход старшей модели, токенов: вход 10 тыс\./);
      assert.equal(lineSame, null);
      assert.deepEqual(w.run.view().consults?.used, 2);
    });
    // Счёт переживает перезапуск ядра: журнал → revive
    const c2 = new Control({ emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(), query: q, persist: false });
    c2.restoreAll([JSON.parse(JSON.stringify(w.run.snapshot()))]);
    const back = c2.runs.get(w.run.id)!;
    ok("счёт консультаций и прошлые итоги расхода переживают перезапуск ядра", () => {
      assert.deepEqual(back.view().consults, w.run.view().consults);
    });
    // Автопродолжение (внутреннее сообщение ядра) счёт не сбрасывает; новое сообщение ведущего или владельца — новая задача
    w.run.sendSystem("Продолжай с того места, где остановился.");
    await tick();
    const afterResume = w.run.view().consults?.used;
    w.run.send("owner", "Теперь почини склад");
    await tick();
    const afterTask = w.run.view().consults?.used ?? 0;
    // Прошёл перехват, но не состоялся (вызов не дошёл до перехвата после инструмента) — к концу хода место возвращается
    const reserved = await hook(w.s, { subagent_type: "consultant", prompt: "вопрос новой задачи" });
    const whileReserved = w.run.view().consults?.used;
    w.s.push({ type: "result", subtype: "success", duration_ms: 10, num_turns: 1 });
    await tick();
    ok("счёт консультаций — на задачу: автопродолжение не сбрасывает, новое сообщение ведущего сбрасывает; несостоявшийся зов к концу хода место не держит", () => {
      assert.equal(afterResume, 2);
      assert.equal(afterTask, 0);
      assert.deepEqual([reserved, whileReserved], [{}, 1]);
      assert.equal(w.run.view().consults?.used ?? 0, 0);
    });
    await endTurn(w.s);
    for (const r of c.runs.values()) r.stop();
    await tick();
    // Ручная сессия владельца с правками получает того же консультанта; список субагентов не получен — повтор и заметка
    const failing = (p: any) => Object.assign(q(p), { supportedAgents: async () => Promise.reject(new Error("нет списка")) });
    const c3 = new Control({ emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(), query: failing as any, persist: false, agentsRetryMs: 1 });
    await c3.models();
    const manual = c3.startWorker({ projectId: "doc:lab", task: "Поправь вёрстку сам", model: "tier:mid", mode: "default" });
    const told = () => manual.items.filter((x) => x.k === "note" && /^Список субагентов программы не получен/.test(x.text)).length;
    await until(() => told() > 0);
    const ms = sessions.at(-1)!;
    ok("ручная сессия владельца с правками получает консультанта по тем же правилам; список субагентов не получен — один повтор и заметка в ленте", () => {
      assert.equal(ms.options.agents?.consultant?.model, "fable");
      assert.equal(told(), 1);
    });
    for (const r of c3.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Полномочия: подъём уровня модели, утренний обход, ссылки в панели ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-tierpow-"));
    const projs = [{ id: "doc:lab", name: "Lab", path: dir, kind: "documents", status: "active" }] as any[];
    const { q } = multiSdk();
    const at = (lead: string) => ({ roles: picks({ lead: { model: lead }, inspect: { model: "tier:low" } }) });
    let ps: Record<string, unknown> = at("tier:mid");
    let pct: number | null = null;
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings(ps), modelLimitPct: () => pct, query: q, persist: false, reportGapMs: 0,
    });
    const list = await c.models();
    const gate = (input: Record<string, unknown>, morning = false) => (c as any).jarvisGate("mcp__jarvis__self_config", input, morning);
    const up = gate({ jarvisModel: "fable" });
    const upInspect = gate({ inspectModel: "opus" });
    const down = gate({ jarvisModel: "tier:low" });
    const morningUp = gate({ jarvisModel: "tier:top" }, true);
    const both = gate({ jarvisModel: "fable", autonomy: "delegate", autoChainLimit: 5 });
    ok("self_config: поднять модель Джарвиса или разведки выше уровнем — карточка владельца со своим заголовком, в утреннем обходе — отказ; понизить — сразу", () => {
      assert.equal(up.card?.title, "Поднять уровень модели роли");
      assert.match(up.card?.detail ?? "", /^Роль «Джарвис»: .+ → .+ \(выше уровнем/);
      assert.match(upInspect.card?.detail ?? "", /^Роль «Разведка»:/);
      assert.equal(down?.card, undefined);
      assert.equal(down?.behavior === "deny", false);
      assert.match(morningUp.message ?? "", /уровень модели любой роли в утреннем обходе нельзя/);
      assert.equal(both.card?.title, "Поднять автономность Джарвиса");
    });
    const morning = (c as any).dispatchFromJarvis(c.jarvis(), { project: "Lab", role: "inspect", task: "Посмотри кассу", model: "fable" }, true) as string;
    const morningMid = (c as any).dispatchFromJarvis(c.jarvis(), { project: "Lab", role: "inspect", task: "Посмотри склад", model: "tier:mid" }, true) as string;
    ok("утренний обход: старшая модель не запускается — отказ со словами, не карточка; рабочая — как обычно", () => {
      assert.match(morning, /^Не отправил: в утреннем обходе старшая модель \(.+\) не запускается/);
      assert.doesNotMatch(morningMid, /Не отправил/);
    });
    // Джарвис на старшей: обход идёт на рабочей; работа без названной модели — на рабочей, разведка — на лёгкой
    ps = at("tier:top");
    const morningModel = c.morningModel();
    for (const r of c.runs.values()) if (r.kind === "worker") r.stop();
    await tick();
    (c as any).dispatchFromJarvis(c.jarvis(), { project: "Lab", role: "work", task: "Почини кассу без модели" }, false);
    (c as any).dispatchFromJarvis(c.jarvis(), { project: "Lab", role: "inspect", task: "Разведай склад без модели" }, false);
    const byTitle = (t: string) => [...c.runs.values()].find((r) => r.kind === "worker" && r.title === t);
    ok("умолчание модели — по уровню, а не по модели ведущего: Джарвис на старшей — работа на рабочей, разведка на лёгкой, утренний обход на рабочей", () => {
      assert.equal(morningModel, "opus");
      assert.equal(byTitle("Почини кассу без модели")?.model, "opus");
      assert.equal(byTitle("Разведай склад без модели")?.model, "sonnet");
    });
    // Продолжение исполнителя на старшей: не ниже порога — карточка, в утреннем обходе — отказ; ниже порога — как обычно
    ps = at("tier:mid");
    for (const r of c.runs.values()) if (r.kind === "worker") r.stop();
    await tick();
    const topRun = c.startWorker({ projectId: "doc:lab", task: "Разбор на старшей", model: "tier:top", mode: "auto", role: "work", parentRunId: c.jarvis().id });
    const cont = (morning: boolean) => (c as any).jarvisGate("mcp__jarvis__message_worker", { runId: topRun.id, text: "продолжай" }, morning);
    pct = 90;
    // Уточнение активного хода отличается от нового хода после остановки.
    const steerAbove = cont(false);
    topRun.stop();
    const contAbove = cont(false);
    const contMorning = cont(true);
    pct = 50;
    const contBelow = cont(false);
    ok("продолжение исполнителя на старшей модели: лимит не ниже порога — карточка владельца, в утреннем обходе — отказ, ниже порога — без карточки", () => {
      assert.equal(topRun.model, "fable");
      assert.equal(steerAbove.card, undefined);
      assert.match(contAbove.card?.detail ?? "", /^Лимит Fable 90 % не ниже порога/);
      assert.match(contMorning.message ?? "", /в утреннем обходе старшая модель/);
      assert.equal(contBelow?.card, undefined);
    });
    // Карточка предложения хранит то, что запустится: ссылку на уровень
    ps = { ...at("tier:mid"), autonomy: "propose" };
    (c as any).dispatchFromJarvis(c.jarvis(), { project: "Lab", role: "work", task: "Спроектируй учёт на старшей", model: "tier:top" }, false);
    (c as any).dispatchFromJarvis(c.jarvis(), { project: "Lab", role: "work", task: "Почини учёт без модели" }, false);
    (c as any).dispatchFromJarvis(c.jarvis(), { project: "Lab", role: "work", task: "Почини учёт на Fable", model: "Fable" }, false);
    const cards = c.jarvis().items.filter((x) => x.k === "proposal") as any[];
    ok("карточка предложения хранит модель, которая запустится: ссылку на уровень (tier:top, tier:mid без названной), названное имя — записью движка", () => {
      assert.deepEqual(cards.slice(-3).map((x) => x.model), ["tier:top", "tier:mid", "fable"]);
    });
    ps = at("tier:mid");
    ok("список моделей панели: ссылки на уровни первыми, с подписью «сейчас …», уровнем и своим лимитом; значение ведущего — ссылка или запись движка", () => {
      const refs = list.filter((m) => m.ref);
      assert.deepEqual(refs.map((m) => [m.value, m.tier, m.ownLimit ?? null]), [["tier:mid", "mid", null], ["tier:low", "low", null], ["tier:top", "top", "Fable"]]);
      assert.match(refs[0]!.label, /^Рабочая — сейчас /);
      assert.deepEqual([c.catalog.leadModelValue("tier:mid", "x"), c.catalog.leadModelValue("Opus", "x")], ["tier:mid", "opus"]);
      assert.throws(() => c.catalog.leadModelValue("tier:huge", "x"), /Неизвестная модель/);
      assert.deepEqual(c.tiersView().levels.map((l) => [l.tier, l.model, l.ownLimit ?? null]), [["top", "fable", "Fable"], ["mid", "opus", null], ["low", "sonnet", null]]);
    });
    // Подпись модели без своей строки в списке Claude Code (в списке подмены — default, claude-haiku-5-2, claude-old-1)
    const label = (m: string) => c.catalog.modelLabel(m);
    ok("подпись модели: строка списка; псевдоним без строки — строка той же семьи, иначе семья с заглавной; полный id — с версией; «default» и чужая версия семьи чужой строки не берут", () => {
      assert.deepEqual(c.tiersView().levels.map((l) => l.title), ["Fable", "Opus", "Sonnet"]);
      assert.deepEqual(["claude-haiku-5-2", "haiku", "fable", "tier:top", "claude-fable-5-2", "claude-opus-6-0", "fable[1m]", "default", "claude-old-1"].map(label), ["Haiku 5.2", "Haiku 5.2", "Fable", "Fable", "Fable 5.2", "Opus 6.0", "Fable [1m]", "По умолчанию", "Old 1"]);
      // версия другой строки той же семьи полному id не подходит: haiku 4.5 — не «Haiku 5.2»
      assert.equal(label("claude-haiku-4-5-20251001"), "Haiku 4.5");
    });
    // Подсказка следующей реплики и окно сжатия исполнителя — настройки владельца (решение 06.12), читаются при подъёме
    // процесса. Отдельное ядро: новый разговор Джарвиса не должен задеть проверки переезда ниже.
    {
      const m = multiSdk();
      let over: Record<string, unknown> = {};
      const c4 = new Control({
        emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
        settings: () => fakeSettings(over), query: m.q, persist: false, reportGapMs: 0,
      });
      await c4.models();
      const launch = async (task: string) => {
        c4.startWorker({ projectId: "doc:lab", task, model: "tier:mid", mode: "auto", role: "work" });
        await tick();
        return m.sessions.at(-1)!;
      };
      const leads = () => m.sessions.filter((s) => s.options.mcpServers?.jarvis);
      c4.sendJarvis("Как дела?");
      await tick();
      const leadDefault = leads().at(-1);
      const workerDefault = await launch("Почини кассу");
      over = { workerCompactK: 0, leadSuggestions: true };
      const workerOff = await launch("Почини склад");
      c4.newJarvis();
      c4.sendJarvis("Ещё вопрос");
      await tick();
      const leadOn = leads().at(-1);
      ok("подсказка следующей реплики: у ведущего по настройке владельца (по умолчанию выключена), у исполнителя — никогда", () => {
        assert.equal(leads().length, 2);
        assert.equal(leadDefault?.options.promptSuggestions, false);
        assert.equal(leadOn?.options.promptSuggestions, true);
        assert.equal(workerDefault.options.promptSuggestions, false);
        assert.equal(workerOff.options.promptSuggestions, false);
      });
      ok("окно сжатия исполнителя: по умолчанию 400 тыс. — CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000 токенов; 0 — переменной нет; ведущему не передаётся", () => {
        assert.equal(workerDefault.options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "400000");
        assert.equal("CLAUDE_CODE_AUTO_COMPACT_WINDOW" in workerOff.options.env, false);
        assert.equal("CLAUDE_CODE_AUTO_COMPACT_WINDOW" in leadDefault!.options.env, false);
        // советник выключен по-прежнему: переменная сжатия env не подменяет
        assert.equal(workerDefault.options.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, "1");
      });
    }
    // Переезд при старте ядра: живой разговор Джарвиса получает рабочую модель, заметка — только если модель была другой
    await c.tiersMoved("claude-fable-5-2");
    const j = c.jarvis();
    const moveNotes = () => j.items.filter((x) => x.k === "note" && /^Уровни моделей: Джарвис переведён/.test(x.text)).length;
    const afterOld = [j.model, moveNotes()];
    await c.tiersMoved("tier:mid");
    await c.tiersMoved("claude-opus-5-5");
    // Разговор Джарвиса восстановлен из журнала со старой моделью — при старте он приводится к настройкам
    await j.setModel("fable");
    await c.syncLeadModels();
    ok("переезд при старте: разговор Джарвиса — на модели рабочего уровня, заметка в ленте с прежней моделью; с рабочего уровня или той же семьи — без заметки; модель разговора при старте — из настроек", () => {
      assert.deepEqual(afterOld, ["opus", 1]);
      assert.equal(moveNotes(), 1);
      assert.equal(j.model, "opus");
      assert.match((j.items.find((x) => x.k === "note" && /^Уровни моделей/.test(x.text)) as any).text, /прежняя — Fable 5\.2\. .+Вернуть прежнюю можно в настройках Джарвиса/);
    });
    for (const r of c.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Счётчик 0: консультанта нет, зов старшей в обход — отказ ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-consult0-"));
    const projs = [{ id: "doc:lab", name: "Lab", path: dir, kind: "documents", status: "active" }] as any[];
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ consultCap: 0 }), query: q, persist: false,
    });
    await c.models();
    c.startWorker({ projectId: "doc:lab", task: "Почини склад", model: "tier:mid", mode: "auto", role: "work" });
    await tick();
    const s = sessions.at(-1)!;
    const out = await s.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: "general-purpose", model: "fable", prompt: "x" }, tool_use_id: "t" }, "t", { signal: new AbortController().signal });
    ok("консультант выключен (счётчик 0) при создании запуска: субагента и строки рамки нет, а Agent на старшей модели — отказ со словами", () => {
      assert.equal(s.options.agents, undefined);
      assert.doesNotMatch(s.options.systemPrompt.append, /consultant/);
      assert.match(String(out.hookSpecificOutput?.permissionDecisionReason ?? ""), /выключен владельцем/);
    });
    for (const r of c.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
