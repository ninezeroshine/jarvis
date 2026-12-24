// Помощники без потолка и с несколькими проектами, исполнители без слотов (решение владельца 11.12): перенос профилей
// с одного projectId на список projectIds с копией файла, проверка списка проектов при создании и правке, строка о смене
// зоны в идущий разговор, заметка с несколькими проектами и прямым разрешением работать в любых, запуск в чужом проекте,
// пять исполнителей одного ведущего сразу, двенадцать ждущих чужого исполнителя без отказа и их снятие закрытием.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { BEFORE_PROJECTS, Leads } from "../leads.ts";
import { endTurn, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, tick } from "./kit.ts";

export async function leadsProjects() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-leadprojects-"));
  await migration(dir);
  await projectsAndQueue(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Перенос профилей при чтении: прежний projectId → projectIds, копия файла до первой перезаписи — одна. */
async function migration(dir: string) {
  const file = path.join(dir, "leads.json");
  const prof = (id: string, extra: Record<string, unknown>) => ({ id, name: `П${id.slice(0, 3)}`, model: "tier:mid", effort: "", about: "", createdAt: 1, closedAt: null, ...extra });
  const original = JSON.stringify({
    tiersRev: 1,
    leads: [
      prof("aaaa1111", { projectId: "doc:a" }),
      prof("bbbb2222", { projectId: null }),
      prof("cccc3333", { projectIds: ["doc:a", 5, "doc:a", "  ", "doc:b"] }),
      { name: "битый, без id", model: "tier:mid" },
    ],
  });
  fs.writeFileSync(file, original);
  const host = {} as any;
  const l1 = new Leads(host, file, 0);
  const backupAfterRead = fs.existsSync(`${file}.${BEFORE_PROJECTS}`) ? fs.readFileSync(`${file}.${BEFORE_PROJECTS}`, "utf8") : null;
  l1.save();
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  ok("перенос профилей: projectId «doc:a» → [doc:a], null → [], мусор и повторы в списке отброшены, битый профиль пропущен; копия прежнего файла снята до записи", () => {
    assert.deepEqual(l1.helpers().map((l) => [l.id, l.profile.projectIds]), [["aaaa1111", ["doc:a"]], ["bbbb2222", []], ["cccc3333", ["doc:a", "doc:b"]]]);
    assert.equal(backupAfterRead, original);
  });
  ok("после записи в файле только projectIds — старого поля нет", () => {
    assert.ok(written.leads.every((p: Record<string, unknown>) => Array.isArray(p.projectIds) && !("projectId" in p)));
    assert.deepEqual(written.leads.map((p: { projectIds: string[] }) => p.projectIds), [["doc:a"], [], ["doc:a", "doc:b"]]);
  });
  // Второй файл прежнего формата: копия первого переноса не перезаписывается
  fs.writeFileSync(file, JSON.stringify({ leads: [prof("dddd4444", { projectId: "doc:z" })] }));
  const l2 = new Leads(host, file, 0);
  // Новый формат в другой папке: копии нет
  const fresh = path.join(dir, "fresh");
  fs.mkdirSync(fresh);
  const freshFile = path.join(fresh, "leads.json");
  fs.writeFileSync(freshFile, JSON.stringify({ leads: [prof("eeee5555", { projectIds: ["doc:a"] })] }));
  const l3 = new Leads(host, freshFile, 0);
  ok("копия «before-projects» — одна: повторный перенос её не перезаписывает; файл нового формата копии не создаёт", () => {
    assert.equal(fs.readFileSync(`${file}.${BEFORE_PROJECTS}`, "utf8"), original);
    assert.deepEqual(l2.helpers()[0]!.profile.projectIds, ["doc:z"]);
    assert.deepEqual(l3.helpers()[0]!.profile.projectIds, ["doc:a"]);
    assert.equal(fs.existsSync(`${freshFile}.${BEFORE_PROJECTS}`), false);
  });
}

async function projectsAndQueue(root: string) {
  const dirOf = (n: string) => {
    const d = path.join(root, n);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const projs = [
    { id: "doc:a", name: "Alpha", path: dirOf("alpha"), kind: "documents", status: "active" },
    { id: "doc:b", name: "Beta", path: dirOf("beta"), kind: "documents", status: "active" },
    { id: "doc:c", name: "Gamma", path: dirOf("gamma"), kind: "documents", status: "active" },
  ] as any[];
  const { sessions, q } = multiSdk();
  const c = new Control({
    emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
    settings: () => fakeSettings({ autoChainLimit: 5 }), query: q, persist: false, reportGapMs: 0, leadsFile: path.join(root, "leads2.json"),
  });
  await c.models();
  const fail = async (fn: () => unknown) => {
    try {
      await fn();
    } catch (e) {
      return { code: (e as { code?: number }).code, message: (e as Error).message };
    }
    return null;
  };

  // ---------- Создание и правка списка проектов ----------
  const ab = c.createLead({ name: "Двойной", model: "claude-sonnet-5-5", projectIds: ["doc:a", "doc:b", "doc:a"] });
  const count = c.leadsView().length;
  const unknown = await fail(() => c.createLead({ name: "Лишний", model: "claude-sonnet-5-5", projectIds: ["doc:a", "doc:x"] }));
  const notList = await fail(() => c.createLead({ name: "Лишний", model: "claude-sonnet-5-5", projectIds: "doc:a" }));
  const stale = await fail(() => c.createLead({ name: "Лишний", model: "claude-sonnet-5-5", projectId: "doc:a" }));
  ok("создание: два проекта видны в снимке по порядку выбора, повтор схлопнут; неизвестный id, не список и прежнее поле projectId — 400, помощник не заведён", () => {
    assert.deepEqual(ab.projectIds, ["doc:a", "doc:b"]);
    assert.deepEqual(unknown, { code: 400, message: "Проект не найден: doc:x" });
    assert.deepEqual(notList, { code: 400, message: "Проекты помощника — список id проектов" });
    assert.match(stale?.message ?? "", /^Панель устарела: обнови страницу/);
    assert.equal(c.leadsView().length, count);
  });

  // Заметка помощника с двумя проектами
  c.sendLead(ab.id, "Привет");
  await tick();
  const s0 = sessions.at(-1)!;
  init(s0, "ab-1");
  const note = s0.options.systemPrompt.append as string;
  ok("заметка помощника с двумя проектами: оба с картой и страницей, сводка — по ним, в любых других работает без разрешения; «только по делу» нет", () => {
    assert.match(note, /Твои проекты: Alpha \(.+alpha\): карты PROJECT\.md у проекта нет; .+\. Beta \(.+beta\): карты PROJECT\.md у проекта нет; /);
    assert.match(note, /Начинай с их карт и заметок, и сводка в начале разговора у тебя — по ним\./);
    assert.match(note, /В любом другом проекте работаешь так же, когда этого требует задача: dispatch_worker принимает любой проект, разрешения на это спрашивать не нужно\./);
    assert.doesNotMatch(note, /только по делу|Ты свободный помощник/);
  });

  // Помощник с A и B запускает исполнителя в C; неизвестный проект — прежний отказ
  const inC = (await jarvisTools(s0).dispatch_worker.handler({ project: "Gamma", role: "inspect", task: "Посмотри Gamma" }, {})).content[0].text as string;
  const nowhere = (await jarvisTools(s0).dispatch_worker.handler({ project: "Nowhere", role: "inspect", task: "Посмотри Nowhere" }, {})).content[0].text as string;
  ok("помощник с проектами Alpha и Beta запускает исполнителя в Gamma без отказа; неизвестный проект — прежний отказ", () => {
    assert.match(inC, /^Агент-исполнитель запущен: #\/r\/\w+ \(Gamma/);
    assert.match(nowhere, /^Проект «Nowhere» не найден/);
  });
  reply(s0, say("Отправил."));
  await endTurn(s0);
  for (const r of c.runs.values()) if (r.kind === "worker") c.stopRun(r.id);

  // Правка проектов и приписки: строка ядра в идущий разговор, модель не зовётся
  const conv = c.runs.get(c.leads.open(ab.id).runId!)!;
  const n0 = sessions.length;
  const carry0 = conv.carry.length;
  const moved = await c.updateLead(ab.id, { projectIds: ["doc:c"] });
  const zoneLine = conv.carry.at(-1) ?? "";
  const same = await c.updateLead(ab.id, { projectIds: ["doc:c"], name: "Двойной" });
  const carrySame = conv.carry.length;
  const aboutSet = await c.updateLead(ab.id, { about: "  Следит за Gamma и её сайтом  " });
  const aboutLine = conv.carry.at(-1) ?? "";
  const badId = await fail(() => c.updateLead(ab.id, { projectIds: ["doc:a", "doc:x"], about: "Другое" }));
  const longAbout = await fail(() => c.updateLead(ab.id, { about: "я".repeat(601) }));
  const senior = await fail(() => c.updateLead("jarvis", { projectIds: ["doc:a"] }));
  const free = await c.updateLead(ab.id, { projectIds: [], about: "" });
  const freeLine = conv.carry.at(-1) ?? "";
  ok("смена проектов: снимок и строка ядра в идущий разговор с картой нового проекта; модель не зовётся; те же значения строки не кладут", () => {
    assert.deepEqual(moved.projectIds, ["doc:c"]);
    assert.equal(carry0 + 1, carrySame);
    assert.match(zoneLine, /^Владелец изменил твою зону\. Твой проект — Gamma \(.+gamma\): карты PROJECT\.md у проекта нет; /);
    assert.deepEqual(same.projectIds, ["doc:c"]);
    assert.equal(sessions.length, n0);
  });
  ok("приписка о зоне правится там же: обрезана по краям, строка в разговор её называет; пустая — свободный помощник и «прежнюю приписку убрал»", () => {
    assert.equal(aboutSet.about, "Следит за Gamma и её сайтом");
    assert.match(aboutLine, /Владелец о твоей зоне: Следит за Gamma и её сайтом$/);
    assert.deepEqual([free.projectIds, free.about], [[], ""]);
    assert.match(freeLine, /^Владелец изменил твою зону\. Ты свободный помощник: .+ Прежнюю приписку о зоне владелец убрал\.$/);
  });
  ok("правка с неизвестным проектом или длинной припиской — 400, профиль не меняется наполовину; у Джарвиса — 400", () => {
    assert.deepEqual(badId, { code: 400, message: "Проект не найден: doc:x" });
    assert.equal(longAbout?.code, 400);
    assert.match(senior?.message ?? "", /Джарвиса нельзя/);
    assert.equal(c.leads.open(ab.id).profile.about, "");
    assert.deepEqual(c.leads.open(ab.id).profile.projectIds, []);
  });

  // Сейчас он свободный: папку исполнителя называет сам, иначе запуск не уходит
  const freeWorkers = () => [...c.runs.values()].filter((r) => r.kind === "worker").length;
  const w0 = freeWorkers();
  const unnamed = (await jarvisTools(s0).dispatch_worker.handler({ project: "Gamma", role: "inspect", task: "Посмотри, что там" }, {})).content[0].text as string;
  const w1 = freeWorkers();
  const named = (await jarvisTools(s0).dispatch_worker.handler({ project: "Gamma", role: "inspect", task: "Посмотри, что в Gamma" }, {})).content[0].text as string;
  ok("свободный помощник: проект в задаче не назван — отказ говорит, что вписать, и запуска нет; назван — исполнитель стартует", () => {
    assert.match(unnamed, /^Не отправил: у тебя нет своих проектов.+впиши в task, что работа идёт в проекте «Gamma» \(.+gamma\), или выбери проект, о котором задача\.$/);
    assert.equal(w1, w0);
    assert.match(named, /^Агент-исполнитель запущен: #\/r\/\w+ \(Gamma/);
  });
  for (const r of c.runs.values()) if (r.kind === "worker") c.stopRun(r.id);

  // ---------- Пять исполнителей одного ведущего — все сразу ----------
  await c.updateLead(ab.id, { projectIds: ["doc:a", "doc:b"] });
  c.sendLead(ab.id, "Запусти пятерых");
  await tick();
  // процесс разговора жив с прошлого хода: реплика ушла в него же
  const s1 = s0;
  const before = sessions.length;
  const said: string[] = [];
  for (let i = 1; i <= 5; i++) said.push((await jarvisTools(s1).dispatch_worker.handler({ project: "Alpha", role: "work", task: `Правка номер ${i}` }, {})).content[0].text as string);
  await tick();
  const five = c.leads.open(ab.id).workers().filter((r) => r.status !== "stopped");
  const cards = conv.items.filter((x) => x.k === "delegation" && five.some((w) => w.id === (x as { runId: string }).runId)).map((x) => (x as { state: string }).state);
  ok("пять исполнителей одного ведущего: все работают, пять новых процессов, карточки делегирования «работает», ждущих старта ноль", () => {
    assert.ok(said.every((t) => t.startsWith("Агент-исполнитель запущен")));
    assert.deepEqual(five.map((r) => r.status), ["working", "working", "working", "working", "working"]);
    assert.equal(sessions.length, before + 5);
    assert.deepEqual(cards, ["running", "running", "running", "running", "running"]);
    assert.equal(c.leadsView().find((l) => l.id === ab.id)!.workers.queued, 0);
  });

  // ---------- Двенадцать ждущих чужого исполнителя: отказа нет; закрытие помощника их снимает ----------
  const other = c.createLead({ name: "Второй", model: "claude-sonnet-5-5", projectIds: ["doc:a"] });
  c.sendLead(other.id, "Правь Alpha");
  await tick();
  const s2 = sessions.at(-1)!;
  init(s2, "o-1");
  const n1 = sessions.length;
  const waits: string[] = [];
  for (let i = 1; i <= 12; i++) waits.push((await jarvisTools(s2).dispatch_worker.handler({ project: "Alpha", role: "work", task: `Чужая правка ${i}` }, {})).content[0].text as string);
  const held = c.leads.open(other.id).workers();
  const closing = await fail(() => c.closeLead(other.id, false));
  ok("двенадцать правок другого ведущего ждут исполнителей «Двойного» в той же папке: отказа «В очереди уже» нет, процессы не подняты", () => {
    assert.equal(held.length, 12);
    assert.ok(held.every((r) => r.status === "queued"));
    assert.ok(waits.every((t) => t.startsWith("Агент-исполнитель ждёт старта") && !/В очереди уже/.test(t)));
    assert.equal(sessions.length, n1);
    assert.match(closing?.message ?? "", /сниму 12 ждущих старта исполнителей/);
  });
  c.closeLead(other.id, true);
  await tick();
  ok("закрытие помощника снимает его ждущих старта: все остановлены, ни один не стартовал", () => {
    assert.ok(held.every((r) => r.status === "stopped"));
    assert.equal(sessions.length, n1);
  });

  // ---------- Сообщение запуску, который ждёт чужую папку, уходит вместе с задачей ----------
  const third = c.createLead({ name: "Третий", model: "claude-sonnet-5-5", projectIds: ["doc:a"] });
  c.sendLead(third.id, "Правь Alpha");
  await tick();
  const s3 = sessions.at(-1)!;
  init(s3, "t-1");
  await jarvisTools(s3).dispatch_worker.handler({ project: "Alpha", role: "work", task: "Третья правка" }, {});
  const waiting = c.leads.open(third.id).workers()[0]!;
  c.sendRun(waiting.id, "и ещё уточнение");
  await tick();
  const n3 = sessions.length;
  ok("ждущий чужую папку принимает сообщение владельца и не стартует: процесс не поднят", () => {
    assert.equal(waiting.status, "queued");
    assert.equal(sessions.length, n3);
    assert.ok(!sessions.some((s) => s.prompts.some((p) => p.includes("Третья правка"))));
  });
  for (const r of five) r.stop();
  await tick();
  const startedWith = sessions.slice(n3).flatMap((s) => s.prompts).find((p) => p.includes("Третья правка")) ?? "";
  ok("папка освободилась — ждавший стартует сам, и сообщение уходит вместе с задачей одним первым сообщением", () => {
    assert.equal(waiting.status, "working");
    assert.match(startedWith, /Третья правка[\s\S]*\n\nи ещё уточнение$/);
  });

  for (const r of c.runs.values()) r.stop();
}
