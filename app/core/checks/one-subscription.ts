// Хватает любой одной подписки. Каждый мир — свой набор включённых программ, и Jarvis проходит в нём весь путь: разговор,
// правки, план, разведка, приёмка, сводка, утренний обход, помощник, исчерпанный лимит. Программы настоящие (id, способности,
// советы, рамка), подменено только то, чем они ходят к процессу, и каждое обращение считается: к выключенной — ноль.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Briefs } from "../briefs.ts";
import type { SettingsPatch } from "../contract.ts";
import { Control } from "../control.ts";
import { engineList } from "../engines/index.ts";
import type { Tier } from "../engines/tiers.ts";
import { coreToolsOf } from "../engines/coretools.ts";
import type { Engine } from "../engines/types.ts";
import type { RoleId } from "../roles.ts";
import { DEFAULT_SETTINGS, type Settings } from "../schedule.ts";
import { applySettings } from "../settings-patch.ts";
import { liveState, type LiveFacts } from "../views.ts";
import { WORKER_REVIEW } from "../worker-frame.ts";
import { endTurn, init, jarvisTools, multiSdk, ok, reply, say, tick, until, type FakeSession } from "./kit.ts";

const IDS = ["claude", "codex", "antigravity"] as const;
type Id = (typeof IDS)[number];
/** Модели программ в этих мирах: уровень → модель и её название. */
const MODELS: Record<Id, Record<Tier, [id: string, title: string]>> = {
  claude: { top: ["fable", "Fable"], mid: ["opus", "Opus"], low: ["sonnet", "Sonnet"] },
  codex: { top: ["gpt-6-astra", "GPT-6 Astra"], mid: ["gpt-6-terra", "GPT-6 Terra"], low: ["gpt-6-luna", "GPT-6 Luna"] },
  antigravity: { top: ["gemini-4-neon", "Gemini 4 Neon"], mid: ["gemini-4-carbon", "Gemini 4 Carbon"], low: ["gemini-4-helium", "Gemini 4 Helium"] },
};
const TIERS = ["top", "mid", "low"] as const;
/** Слова, по которым ведущий узнал бы программу: её название, модели и ссылки. Имена файлов вроде CLAUDE.md не в счёт. */
const TRACES: Record<Id, RegExp> = {
  claude: /\bClaude\b|\b(?:Fable|Opus|Sonnet|Haiku)\b|(?<![\w/])tier:(?:top|mid|low)/,
  codex: /\bCodex\b|ChatGPT|\bGPT\b|codex\//,
  antigravity: /Antigravity|Gemini|Google|antigravity\//,
};

/** Одна программа мира: настоящая запись реестра, у которой процессные вызовы подменены и записаны. */
function program(real: Engine, calls: string[]) {
  const id = real.id as Id;
  const sdk = multiSdk();
  const rights: unknown[] = [];
  const own = MODELS[id];
  const tierOf = (m: string) => TIERS.find((t) => own[t][0] === m) ?? null;
  const seen = <A extends unknown[], R>(name: string, fn: (...a: A) => R) => (...a: A): R => (calls.push(name), fn(...a));
  const engine: Engine = {
    ...real,
    resolve: (n) => TIERS.map((t) => own[t]).find(([m, title]) => m === n || title === n)?.[0] ?? null,
    tierOf, family: (m) => m, modelTitle: (m) => own[tierOf(m) ?? "mid"][1], tierModel: (t) => own[t][0], efforts: () => ["low", "medium", "high"],
    models: seen("models", async () => TIERS.map((t) => ({ id: own[t][0], title: own[t][1], hint: "", efforts: ["low", "medium", "high"], tier: t }))),
    available: seen("available", async () => ({ ok: true as const })),
    query: seen("query", ((p) => (rights.push(p.run?.role), sdk.q(p))) as Engine["query"]),
    ask: seen("ask", async (o) => ({ now: `${id}: ${o.model} ${o.effort}`, next: "", you: "" })),
    ...(real.status ? { status: seen("status", () => Promise.reject(new Error("карточку здесь не спрашивают"))) } : {}),
    ...(real.limits ? { limits: seen("limits", async () => []) } : {}),
    ...(real.login ? { login: seen("login", () => Promise.reject(new Error("входа здесь нет"))) } : {}),
    watchLimits: () => undefined,
  };
  return { engine, sdk, calls, rights };
}

function world(root: string, on: readonly Id[], over: Partial<Settings> = {}) {
  const dir = fs.mkdtempSync(path.join(root, "demo-"));
  const real = engineList({ claude: { query: () => assert.fail("настоящий Claude Code в проверке не зовётся") as never } });
  const programs = Object.fromEntries(real.map((e) => [e.id, program(e, [])])) as Record<Id, ReturnType<typeof program>>;
  const settings: Settings = {
    ...structuredClone(DEFAULT_SETTINGS), setupDone: true, autoChainLimit: 20,
    engines: Object.fromEntries(IDS.map((id) => [id, { on: on.includes(id) }])), ...over,
  };
  const project = { id: "doc:demo", name: "Demo", kind: "documents", status: "active", path: dir, lastAt: Date.now() - 86400e3, sessionIds: [] };
  // Замер недельного лимита остался от прошлой подписки: чужих процентов и моделей ведущий видеть не должен
  const weekly = { pct: 41, at: Date.now(), source: "usage" };
  const facts = {
    machine: { mem: () => null, cpuPct: () => null, top: async () => ({ list: [], groups: null }) }, resources: { alarmActive: false, reserved: () => 0 },
    settings, projects: [project], live: [], limits: { weekly, resetsAt: null, models: [{ name: "Fable", ...weekly, resetsAt: null }], engines: [] }, keysExpiring: [],
  };
  /** Свой лимит модели, %: имя строчными. Пусто — замера нет. */
  const spent: Record<string, number> = {};
  const control: Control = new Control({
    modelLimitPct: (name) => spent[name.toLowerCase()] ?? null,
    emit: () => undefined, projects: () => [project] as any[], liveState: () => liveState({ control, ...facts } as unknown as LiveFacts), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
    settings: () => settings, applySettings: async (b) => (await patch(b), settings), persist: false, reportGapMs: 0, engines: Object.values(programs).map((p) => p.engine),
  });
  const patch = (b: SettingsPatch) =>
    applySettings({
      settings, control, consultants: { has: () => false, hasEffort: () => false, canDraft: () => false }, limits: async () => undefined, arsenal: async () => undefined,
      folders: async () => undefined, changed: () => undefined, save: () => undefined,
    }, b);
  const briefs = new Briefs({
    projects: () => [project] as any[], sessionsOf: () => [], titleOf: () => "", waits: () => control.serviceWait(), onChange: () => undefined, persist: false,
    ask: (o) => control.roles.ask({ ...o, cwd: path.join(root, "service") }),
  });
  /** Сессии программы с этого места: чей процесс поднял последний шаг. */
  const sessions = () => IDS.flatMap((id) => programs[id].sdk.sessions.map((s) => ({ id, s })));
  /** Выполнить шаг и назвать программу и модель новых сессий: «codex gpt-6-terra». */
  const step = async (fn: () => unknown): Promise<{ on: string[]; got: FakeSession[] }> => {
    const was = new Set(sessions().map((x) => x.s));
    await fn();
    await until(() => sessions().some((x) => !was.has(x.s)), 300);
    const fresh = sessions().filter((x) => !was.has(x.s));
    return { on: fresh.map((x) => `${x.id} ${x.s.options.model}`), got: fresh.map((x) => x.s) };
  };
  const stop = async () => {
    for (const r of control.runs.values()) r.stop();
    await tick();
  };
  return { dir, control, settings, programs, patch, briefs, step, stop, spent };
}
type World = ReturnType<typeof world>;

/** «codex gpt-6-terra» — модель уровня этой программы, какой её увидит процесс. */
const at = (id: Id, tier: Tier) => `${id} ${MODELS[id][tier][0]}`;

/** Весь путь в мире, где есть хотя бы одна подписка. who — на чём должна идти каждая роль. */
async function road(name: string, w: World, off: readonly Id[], who: Partial<Record<RoleId, string>>) {
  const { control } = w;
  await control.models();

  await control.rolesChanged();
  const table = control.roles.view();
  ok(`${name}: таблица ролей называет ту же программу и модель, на которой роль и пойдёт, и ни на что не жалуется; консультант — там, где у программы правок есть свои субагенты`, () => {
    for (const r of table) {
      if (r.id === "consult") continue;
      assert.deepEqual([`${r.now?.engine} ${r.now?.model.replace(/^.*\//, "")}`, r.problem], [who[r.id], null], r.id);
      // Помощнику программы отдельного совета не дают: мышление он берёт у модели
      if (r.id !== "helper") assert.match(r.advice ?? "", /^(low|medium|high) — ./, r.id);
    }
    const consult = table.find((r) => r.id === "consult")!;
    const own = who.work!.split(" ")[0] as Id;
    if (w.programs[own].engine.traits.subagents) assert.deepEqual([`${consult.now?.engine} ${consult.now?.model.replace(/^.*\//, "")}`, consult.problem], [at(own, "top"), null]);
    else assert.deepEqual([consult.now, /^Недоступен: /.test(consult.problem ?? "")], [null, true]);
  });

  const talk = await w.step(() => control.sendJarvis("Начало разговора"));
  const lead = talk.got[0]!;
  init(lead, "lead");
  await tick();
  const use = async (tool: string, a: Record<string, unknown>) => (await jarvisTools(lead)[tool].handler(a, {})).content[0].text as string;
  const ran: Record<string, string[]> = { lead: talk.on };
  const said: string[] = [];
  const jobs = [["work", "Поправь текст на главной"], ["plan", "Составь план переделки меню"], ["inspect", "Посмотри устройство проекта"], ["review", "Прими правку главной: изменён index.html"]] as const;
  const workers: Record<string, FakeSession> = {};
  for (const [role, task] of jobs) {
    const r = await w.step(async () => said.push(await use("dispatch_worker", { project: "Demo", role, task })));
    ran[role] = r.on;
    workers[role] = r.got[0]!;
  }
  ok(`${name}: разговор, правки, план, разведка и приёмка идут каждая на программе своей роли`, () => {
    for (const s of said) assert.match(s, /^Агент-исполнитель запущен/);
    for (const role of ["lead", ...jobs.map(([r]) => r)] as const) assert.deepEqual(ran[role], [who[role as RoleId]], role);
  });

  // Приёмка: права разведки в ядре и в самой программе, а задание — своё; работе с правками то же самое можно
  const call = async (role: string, tool: string, input: Record<string, unknown>) =>
    Promise.race([workers[role]!.options.canUseTool(tool, input, { signal: new AbortController().signal }).then((r: { behavior: string }) => r.behavior), tick().then(() => "карточка")]);
  const file = path.join(w.dir, "index.html");
  fs.writeFileSync(file, "<h1>Demo</h1>");
  const tries = {
    write: await call("review", "Write", { file_path: file, content: "" }), shell: await call("review", "Bash", { command: "npm run build" }), read: await call("review", "Read", { file_path: file }),
    work: await call("work", "Write", { file_path: path.join(w.dir, "new.html"), content: "" }),
  };
  const told = (s: FakeSession) => String(s.options.systemPrompt.append);
  const rights = (role: RoleId) => w.programs[who[role]!.split(" ")[0] as Id].rights;
  ok(`${name}: приёмка только читает — правка и команда ей закрыты, программа поднята с правами разведки; рамка говорит, что проверять`, () => {
    assert.deepEqual([tries.write, tries.shell, tries.read], ["deny", "deny", "allow"]);
    assert.notEqual(tries.work, "deny", "исполнителю с правками запись открыта");
    assert.equal(rights("review").at(-1), "inspect");
    assert.ok(rights("work").includes("work"));
    assert.ok(told(workers.review!).includes(WORKER_REVIEW));
    for (const role of ["work", "plan", "inspect"]) assert.ok(!told(workers[role]!).includes(WORKER_REVIEW), role);
  });

  // Всё, что читает ведущий и исполнители: рамка, описания инструментов, снимок live_state
  const tools = (s: FakeSession) => Object.values(s.options.mcpServers ?? {}).flatMap((x) => coreToolsOf(x) ?? []).map((t) => `${t.name}: ${t.description} ${JSON.stringify(z.toJSONSchema(t.schema))}`);
  const read = { "live_state": await use("live_state", {}), "ведущий": told(lead), "инструменты ведущего": tools(lead).join("\n"), ...Object.fromEntries(Object.entries(workers).map(([role, s]) => [role, `${told(s)}\n${tools(s).join("\n")}\n${JSON.stringify(s.options.agents ?? {})}`])) };
  ok(`${name}: ведущему и исполнителям не названа ни одна выключенная программа, а модели включённых — полными ссылками`, () => {
    assert.match(read["инструменты ведущего"], /^dispatch_worker: .*workerModels/m);
    for (const [where, text] of Object.entries(read)) for (const id of off) assert.doesNotMatch(text, TRACES[id], `${where}: ${id}`);
    for (const role of ["work", "plan", "inspect", "review"] as const) {
      const [id, model] = who[role]!.split(" ") as [Id, string];
      const label = TIERS.map((t) => MODELS[id][t]).find(([m]) => m === model)![1];
      assert.ok(read["ведущий"].includes(`${role} — ${label}`), `${role}: ${label}`);
      assert.ok(JSON.parse(read.live_state).roles.some((r: { role: string; model: string }) => r.role === role && r.model === label));
    }
  });

  const helper = await w.step(() => control.sendLead(control.createLead({ name: "Пятница" }).id, "Привет"));
  w.briefs.force("doc:demo");
  await w.briefs.tick();
  reply(lead, say("Начал"));
  await endTurn(lead);
  let morning: boolean | null = null;
  const round = await w.step(() => control.morningStart("Обход", (good) => (morning = good)));
  const walk = round.got[0]!;
  init(walk, "morning");
  reply(walk, say("Всё спокойно"));
  await endTurn(walk);
  await until(() => morning !== null);
  ok(`${name}: помощник, сводка и утренний обход — на программах своих ролей`, () => {
    assert.deepEqual(helper.on, [who.helper]);
    assert.equal(w.briefs.lastError, null);
    assert.equal(w.briefs.store["doc:demo"]?.now, `${who.service!.replace(" ", ": ")} low`);
    assert.deepEqual([round.on, morning], [[who.morning], true]);
  });

  // Лимит кончился, резерва нет: роль ждёт сброса словами и на другую программу не переезжает
  const workOn = who.work!.split(" ")[0] as Id;
  for (const id of new Set(Object.values(who).map((x) => x.split(" ")[0] as Id))) control.quota.set(id, Date.now() + 3600e3);
  Object.assign(w.settings.roles.work, { fallbacks: [] });
  const shut = await w.step(async () => said.push(await use("dispatch_worker", { project: "Demo", role: "work", task: "Правка после лимита" })));
  w.briefs.force("doc:demo");
  await w.briefs.tick(true);
  const { account, title } = w.programs[workOn].engine;
  ok(`${name}: лимит кончился, резерва нет — запуск, сводка и обход ждут сброса словами, никто никуда не переезжает`, () => {
    assert.deepEqual(shut.on, []);
    assert.match(said.at(-1)!, new RegExp(`^Не отправил: Лимит подписки ${account ?? title} исчерпан, ядро ждёт сброса до `));
    assert.match(control.serviceWait() ?? "", /^ждут сброса: Лимит подписки .+ исчерпан, ядро ждёт сброса до /);
    assert.equal(w.briefs.pending, 1);
    assert.match(control.morningWait() ?? "", /^ждёт сброса: Лимит подписки .+ исчерпан, ядро ждёт сброса до /);
    for (const r of control.roles.view()) if (r.now) assert.match(r.problem ?? "", /исчерпан/, r.id);
  });
  await w.stop();
  ok(`${name}: ни одного обращения к выключенным программам`, () => {
    for (const id of off) assert.deepEqual(w.programs[id].calls, [], id);
  });
}

export async function oneSubscription() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-one-"));
  for (const id of IDS) {
    const [top, mid, low] = TIERS.map((t) => at(id, t)) as [string, string, string];
    await road(`только ${id}`, world(root, [id]), IDS.filter((x) => x !== id), { lead: mid, helper: mid, work: mid, plan: mid, inspect: low, review: top, service: low, morning: mid });
  }

  const split = world(root, IDS, { mainEngine: "claude" });
  await split.patch({ rolesPreset: "split" });
  const main = at("claude", "mid");
  await road("обязанности врозь", split, [], { lead: main, helper: main, work: main, plan: main, inspect: at("antigravity", "low"), review: at("codex", "top"), service: at("antigravity", "low"), morning: main });

  await nobody(world(root, []));
  await signedOut(world(root, ["codex"]));
  await smallPlan(world(root, ["claude"]));
  await lateList(world(root, ["claude", "codex"], { mainEngine: "claude" }));
  fs.rmSync(root, { recursive: true, force: true });
}

const NONE = "Подключи подписку: Настройки → Подписки";

/** Ни одной подписки: каждый запуск отвечает одними словами, ядро живёт, программы не зовутся. */
async function nobody(w: World) {
  const { control } = w;
  const models = await control.models();
  const words = (fn: () => unknown) => {
    try {
      return String(fn());
    } catch (e) {
      return (e as Error).message;
    }
  };
  const run = control.sendJarvis("Есть кто?");
  await until(() => run.status === "error");
  w.briefs.force("doc:demo");
  await w.briefs.tick(true);
  let morning: boolean | null = null;
  await control.morningStart("Обход", (good) => (morning = good));
  await control.rolesChanged();
  const table = control.roles.view();
  const start = (mode: "auto" | "plan") => words(() => control.startWorker({ projectId: "doc:demo", task: "Без подписки", model: "", mode }));
  ok("ни одной подписки: разговор, запуск, план, помощник и каждая строка таблицы ролей отвечают «Подключи подписку», сводка и обход её ждут, программы не вызваны", () => {
    assert.deepEqual(models, []);
    assert.match(run.error ?? "", new RegExp(NONE));
    assert.deepEqual([start("auto"), start("plan"), words(() => control.createLead({ name: "Пятница" }))], [NONE, NONE, NONE]);
    assert.match(control.serviceWait() ?? "", /^ждут подписку/);
    assert.deepEqual(table.map((r) => [r.now, r.problem]), table.map(() => [null, NONE]));
    assert.deepEqual([w.briefs.pending, morning], [1, false]);
    for (const id of IDS) assert.deepEqual(w.programs[id].calls, [], id);
  });
  await w.stop();
}

/**
 * Программа включена, а входа ещё нет: списка моделей она не отдаёт, и «авто» не во что разобрать. Модель никто не называл,
 * поэтому ответ — просьба войти, а не «неизвестная модель»: только по ней владелец узнаёт, что делать.
 */
async function signedOut(w: World) {
  const { control } = w;
  const cx = w.programs.codex.engine;
  const signedIn = { ...cx };
  // Что программа знает о моделях до списка, отвечает её настоящая запись: здесь проверяется именно она
  const { resolve, tierModel, efforts } = engineList().find((e) => e.id === "codex")!;
  let auth: string | undefined;
  Object.assign(cx, { resolve, tierModel, efforts, models: async () => [], available: async () => ({ ok: true, ...(auth ? { auth } : {}) }) });
  const talk = await w.step(() => control.sendJarvis("Есть кто?"));
  init(talk.got[0]!, "lead");
  await tick();
  const use = async (tool: string, a: Record<string, unknown>) => (await jarvisTools(talk.got[0]!)[tool].handler(a, {})).content[0].text as string;
  const words = (fn: () => unknown) => {
    try {
      return String(fn());
    } catch (e) {
      return (e as Error).message;
    }
  };
  const start = (model = "") => words(() => control.startWorker({ projectId: "doc:demo", task: "Поправь текст", model, mode: "auto" }));
  /** Всё, чем ядро отвечает, когда модель роли разобрать не во что. */
  const ask = async () => {
    await control.models();
    await control.rolesChanged();
    return {
      "новая сессия": start(), "предпросмотр": control.runRoute({ model: "", mode: "auto" }).why, "обход": control.morningWait(), "вкладка": control.leadsView()[0]!.route.why,
      "работа": await use("dispatch_worker", { project: "Demo", role: "work", task: "Поправь текст на главной" }), "разведка": await use("dispatch_worker", { project: "Demo", role: "inspect", task: "Посмотри устройство проекта" }),
      "карточка": await use("propose_session", { project: "Demo", mode: "auto", task: "Почини форму заявки", why: "заметил ошибку" }), "названная модель": await use("dispatch_worker", { project: "Demo", role: "work", model: "codex/tier:mid", task: "Поправь текст на главной" }),
      "выбор владельца": await w.patch({ roles: { work: { model: "codex/tier:mid" } } }).then(() => "принято", (e: Error) => e.message), "таблица ролей": control.roles.view().find((r) => r.id === "work")!.problem,
    };
  };
  auth = "Войди в ChatGPT: Настройки → Подписки";
  const out = await ask();
  // Сводка: не вошла — проект не виноват и остаётся первым в очереди, а не уходит в паузу на четыре часа
  w.briefs.force("doc:demo");
  await w.briefs.tick(true);
  const kept = [w.briefs.pending, w.briefs.lastError];
  auth = undefined;
  const silent = await ask();
  Object.assign(cx, signedIn);
  const back = await ask();
  const typo = start("codex/gpt-6-tera");
  ok("только codex, вход не выполнен: новая сессия, предпросмотр, dispatch_worker, карточка, обход, вкладка и правка роли просят войти, как и таблица ролей; список просто не пришёл — говорят это; вошёл — всё идёт, а «неизвестная модель» остаётся опечатке", () => {
    for (const [answers, words] of [[out, /Войди в ChatGPT: Настройки → Подписки/], [silent, /список моделей (?:программы )?ChatGPT \(Codex\) ещё не получен/i]] as const)
      for (const [where, text] of Object.entries(answers)) {
        assert.match(text ?? "", words, where);
        assert.doesNotMatch(text ?? "", /неизвестная модель/i, where);
      }
    assert.deepEqual([back["обход"], back["вкладка"], back["предпросмотр"], back["выбор владельца"], back["таблица ролей"]], [null, "", "", "принято", null]);
    for (const where of ["работа", "разведка", "названная модель"] as const) assert.match(back[where], /^Агент-исполнитель запущен/, where);
    assert.equal(typo, "Неизвестная модель");
    assert.deepEqual(kept, [1, "Demo: Сводки: Войди в ChatGPT: Настройки → Подписки"]);
    for (const id of ["claude", "antigravity"] as const) assert.deepEqual(w.programs[id].calls, [], id);
  });
  await w.stop();
}

/**
 * Тариф, в который старшая модель не входит: сам Jarvis на неё не ставит ни роль, ни консультанта, ни запуск по слову
 * ведущего. Выбрал владелец — идёт без лишних вопросов. Обратная сторона (модель в тарифе) — весь путь «только claude».
 */
async function smallPlan(w: World) {
  const { control } = w;
  const WORDS = "Fable не входит в тариф Claude Pro: расход списал бы отдельные деньги";
  w.programs.claude.engine.paid = (m) => (m === "fable" ? WORDS : null);
  const models = await control.models();
  await control.rolesChanged();
  const role = (id: RoleId) => control.roles.view().find((r) => r.id === id)!;
  const auto = { review: role("review").now?.model, consult: [role("consult").now, role("consult").problem] };
  const talk = await w.step(() => control.sendJarvis("Начало"));
  const lead = talk.got[0]!;
  init(lead, "lead");
  await tick();
  const use = async (a: Record<string, unknown>) => (await jarvisTools(lead).dispatch_worker.handler({ project: "Demo", ...a }, {})).content[0].text as string;
  const work = await w.step(() => use({ role: "work", task: "Поправь текст на главной" }));
  const review = await w.step(() => use({ role: "review", task: "Прими правку" }));
  const processes = () => w.programs.claude.sdk.sessions.length;
  const was = processes();
  const named = await use({ role: "plan", task: "Составь план", model: "tier:top" });
  await tick();
  const started = processes() - was;
  const hook = work.got[0]!.options.hooks.PreToolUse[0].hooks[0];
  const agent = async (input: Record<string, unknown>) =>
    (await hook({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { prompt: "Посмотри", ...input }, tool_use_id: "a1" }, "a1", { signal: new AbortController().signal })).hookSpecificOutput;
  const [sly, plain] = [await agent({ model: "fable" }), await agent({ model: "opus" })];
  const asks = [control.roles.raises({ roles: { review: { model: "tier:top" } } }).up, control.roles.raises({ roles: { consult: { model: "tier:top" } } }).up, control.roles.raises({ roles: { review: { model: "tier:mid" } } }).up];
  ok("старшая модель не входит в тариф: приёмка на авто — на рабочей, консультанта нет, ведущему старшая не предложена, а названная им ложится карточкой; субагент на ней — отказ", () => {
    assert.deepEqual(models.filter((m) => m.paid).map((m) => [m.value, m.hint, m.spend]), [["tier:top", WORDS, "отдельные деньги, а не подписку"], ["fable", WORDS, "отдельные деньги, а не подписку"]]);
    assert.deepEqual(auto, { review: "opus", consult: [null, `Недоступен: ${WORDS}. Согласен — выбери уровень «старшая» сам`] });
    assert.deepEqual([work.on, review.on], [["claude opus"], ["claude opus"]]);
    assert.equal(work.got[0]!.options.agents, undefined);
    assert.doesNotMatch(String(lead.options.systemPrompt.append), /tier:top|Fable/);
    assert.deepEqual([started, named.includes(WORDS)], [0, true]);
    assert.equal(sly?.permissionDecision, "deny");
    assert.ok(sly.permissionDecisionReason.includes(WORDS));
    assert.equal(plain, undefined);
    assert.deepEqual(asks.map((up) => up.map((line) => line.includes(WORDS))), [[true], [true], []]);
  });
  // Карточка на платную модель, а лимит этой модели уже у порога: предупреждение на ней — о деньгах, клик один
  const card = control.jarvis().items.find((x) => x.k === "proposal" && x.state === "open") as { id: string; why: string };
  w.spent.fable = 99;
  const clicked = await w.step(() => control.answerProposal(control.jarvis().id, card.id, true));
  w.spent.fable = 0;
  ok("карточка запуска на модели вне тарифа: порог лимита её не перевыпускает — слова о деньгах остаются, запуск с первого клика", () => {
    assert.ok(card.why.includes(WORDS));
    assert.deepEqual(clicked.on, ["claude fable"]);
  });
  await w.patch({ roles: { review: { model: "tier:top" }, consult: { model: "tier:top" } } });
  const chosen = await w.step(() => use({ role: "review", task: "Прими ещё одну правку" }));
  const helped = await w.step(() => use({ role: "work", task: "Поправь подвал" }));
  ok("старшая модель не входит в тариф, но владелец выбрал её сам: приёмка идёт на ней без карточки, консультант у исполнителя есть", () => {
    assert.deepEqual([chosen.on, helped.on], [["claude fable"], ["claude opus"]]);
    assert.deepEqual(Object.values(helped.got[0]!.options.agents ?? {}).map((a) => (a as { model: string }).model), ["fable"]);
    assert.deepEqual([role("consult").now?.model, role("consult").problem], ["fable", null]);
  });
  await w.stop();
}

/** Владелец выключает программу, на которой идёт Джарвис, а следующая списка моделей ещё не отдала. */
async function lateList(w: World) {
  const { control } = w;
  const cx = w.programs.codex.engine;
  const ready = { ...cx };
  const { resolve, tierModel, efforts } = engineList().find((e) => e.id === "codex")!;
  Object.assign(cx, { resolve, tierModel, efforts, models: async () => [] });
  await control.models();
  const talk = await w.step(() => control.sendJarvis("Начало"));
  init(talk.got[0]!, "lead");
  reply(talk.got[0]!, say("Слушаю"));
  await endTurn(talk.got[0]!);
  const said = await w.patch({ engines: { claude: { on: false } } }).then(() => "принято", (e: Error) => e.message);
  const wait = control.roles.view()[0]!.problem;
  // Обратная сторона: негодный выбор самого владельца по-прежнему отказ, и прежний выбор на месте
  const picked = await w.patch({ roles: { lead: { model: "codex/tier:top" } } }).then(() => "принято", (e: Error) => e.message);
  Object.assign(cx, ready);
  await control.models();
  const next = await w.step(() => control.sendJarvis("Продолжаем"));
  ok("выключена программа Джарвиса, а список моделей следующей ещё не пришёл: выключатель сохранён без ошибки, причина — в таблице ролей; пришёл — разговор идёт на ней", () => {
    assert.deepEqual([said, w.settings.engines.claude], ["принято", { on: false }]);
    assert.match(wait ?? "", /ещё не получен/);
    assert.match(picked, /ещё не получен/);
    assert.equal(w.settings.roles.lead.model, "");
    assert.deepEqual(next.on, [at("codex", "mid")]);
  });
  await w.stop();
}
