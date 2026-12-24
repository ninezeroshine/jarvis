// Границы хода: чьи слова в сообщении, что бывает с ходом без итога (остановка, обрыв, пауза, пересменка), чем кончается
// ожидание и что при этом получает ведущий. Модель не зовётся: подменённый SDK.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { claudeQuota } from "../engines/claude.ts";
import { failCode } from "../errors.ts";
import { Outbox } from "../outbox.ts";
import { decide, UNCHECKED_HINT, type PolicyFacts } from "../policy.ts";
import { uncheckedTrouble, type Run } from "../runner.ts";
import { readSent } from "../tasks.ts";
import { diffRuns } from "../../web/src/lib/derive.ts";
import { endTurn, fakeMsg, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, tick, use, type FakeSession } from "./kit.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const times = (text: string, part: string) => text.split(part).length - 1;
const notes = (r: Run) => r.items.flatMap((x) => (x.k === "note" ? [x.text] : [])).join("\n");
const cutTurn = async (s: FakeSession, over: Record<string, unknown> = {}) => {
  s.push({ type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 300, ...over });
  await tick();
};
const overloaded = (s: FakeSession, status = 529) =>
  cutTurn(s, { subtype: "success", is_error: true, api_error_status: status, terminal_reason: "api_error", result: `API Error: ${status}` });
/** Склад вложений, где годность файлов решает проверка: отказ называет why. */
const fakeStore = (why: (ids: string[]) => string | null) => ({
  documentProblem: (ids: string[]) => (ids.length ? why(ids) : null),
  checkMessage: (ids: string[]) => ids,
  refs: (ids: string[]) => ids.map((id) => ({ id, name: `${id}.pdf`, kind: "pdf", size: 1 })),
  markSent: () => undefined, meta: (id: string) => ({ id, name: `${id}.pdf`, kind: "pdf", size: 1 }),
  // table.csv блоком не встроить: ядро кладёт его в проект
  plan: (ids: string[]) => ({ embed: ids.filter((id) => id !== "table"), rest: ids.filter((id) => id === "table"), missing: [] }),
  copyToProject: (id: string) => `.jarvis-inbox/x/${id}.csv`,
  compose: (body: string, ids: string[]) => ({ content: `${body} [файлы: ${ids.join(",")}]`, mediaBytes: 0 }),
}) as any;
const toolDone = (s: FakeSession, id: string) => s.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

export async function turns() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-turns-"));
  const controls: Control[] = [];
  let made = 0;
  /** Ядро с разговором Джарвиса, чей первый ход закончен, и тремя проектами. */
  const stand = async (over: Record<string, unknown> = {}) => {
    const dir = path.join(root, String(++made));
    const projs = ["a", "b", "c"].map((n) => {
      fs.mkdirSync(path.join(dir, n), { recursive: true });
      return { id: `doc:${n}`, name: n.toUpperCase(), path: path.join(dir, n), kind: "documents", status: "active" };
    }) as any[];
    const { sessions, q } = multiSdk();
    const box = path.join(dir, "outbox.json");
    const notices: any[] = [];
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ autoChainLimit: 10 }), onNotice: (n) => void notices.push(n), query: q, persist: false, reportGapMs: 0,
      outboxFile: box, resumePauseMs: 25, retryPauseMs: 25, bgWaitMs: 40, bgGraceMs: 20, ...over,
    });
    controls.push(c);
    const j = c.sendJarvis("Начнём");
    await tick();
    const js = sessions[0]!;
    init(js, "talk");
    reply(js, say("Начинаю."));
    await endTurn(js);
    const worker = async (p: string, task: string, role: "work" | "inspect" | null = "work") => {
      const r = c.startWorker({ projectId: `doc:${p}`, task, model: "claude-opus-5-5", mode: "auto", ...(role ? { role, parentRunId: j.id } : {}) });
      await tick();
      const s = sessions.find((x) => x.prompts[0]?.includes(task));
      if (s) init(s, `w-${p}`);
      await tick();
      return { r, s: s! };
    };
    return { c, j, js, sessions, box, notices, worker, last: () => sessions.at(-1)!, talk: () => sessions.findLast((s) => s.options?.mcpServers?.jarvis)! };
  };

  try {
    await authorship(stand);
    await unchecked(stand);
    await handoffs(stand);
    await lateMessages(stand);
    await diskFailures(stand);
    await unread(stand);
    await pauses(stand);
    await leftovers(stand);
    await waiting(stand);
    await starts(stand);
  } finally {
    for (const c of controls) for (const r of c.runs.values()) r.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

type Stand = (over?: Record<string, unknown>) => Promise<{
  c: Control; j: Run; js: FakeSession; sessions: FakeSession[]; box: string; notices: any[];
  worker: (p: string, task: string, role?: "work" | "inspect" | null) => Promise<{ r: Run; s: FakeSession }>;
  last: () => FakeSession; talk: () => FakeSession;
}>;

/** Метка человека — только у набранного владельцем. */
async function authorship(stand: Stand) {
  const t = await stand();
  const own = await t.worker("b", "Ручная задача владельца", null);
  const led = await t.worker("a", "Задача ведущего");
  t.c.sendWorker(led.r, "Поправка ведущего");
  t.c.sendRun(led.r.id, "Поправка владельца");
  t.c.sendWorker(led.r, "Пора продолжать", [], [], "Будильник", "system");
  t.c.sendWorker(led.r, "Ответы владельца на лист: да", [], [], "да", "owner");
  led.r.carry.push("строка ядра");
  t.c.sendRun(led.r.id, "Ещё поправка владельца");
  await tick();
  ok("origin human — только текст, который набрал владелец; слова ведущего и ядра уходят исполнителю без метки, но не служебными: служебное режим auto заданием не считает", () => {
    assert.deepEqual(own.s.stamps, ["human"]);
    assert.deepEqual(led.s.stamps, ["", "", "human", "", "", ""]);
  });
  {
    const f = await stand({ attachments: fakeStore(() => null) });
    const start = async (project: string, task: string, attachments: string[]) => {
      f.c.startWorker({ projectId: `doc:${project}`, task, model: "claude-opus-5-5", mode: "auto", attachments });
      await tick();
      return f.last();
    };
    const plain = await start("a", "Задача со снимком", ["shot"]);
    const noted = await start("b", "Задача с таблицей", ["table"]);
    const run = [...f.c.runs.values()].find((r) => r.title === "Задача со снимком")!;
    f.c.sendRun(run.id, "Посмотри снимок", ["shot"]);
    f.c.sendRun(run.id, "Посмотри таблицу", ["table"]);
    await tick();
    ok("вложение, которое ядро кладёт файлом, дописывает к словам владельца указание ядра — метки человека нет ни у задачи, ни у сообщения; вложение блоком метку не снимает", () => {
      assert.deepEqual([plain.stamps, noted.stamps], [["human", "human", ""], [""]]);
      assert.match(noted.prompts[0]!, /Задача с таблицей[^]*Файлы от владельца лежат в папке проекта/);
      assert.match(plain.prompts[2]!, /Посмотри таблицу[^]*нужное перенеси/);
    });
  }
  reply(led.s, say("Готово."));
  await endTurn(led.s);
  t.c.sendJarvis("Спасибо");
  await tick();
  reply(t.js, say("Принял."));
  await endTurn(t.js);
  t.c.newLeadRun("jarvis");
  t.c.sendJarvis("Выбираю первый вариант", undefined, "первый");
  await tick();
  ok("ведущий: реплика владельца — human, отчёт исполнителя и собранный ответ — без метки", () => {
    assert.deepEqual(t.js.stamps, ["human", "", "human"]);
    assert.equal(t.js.attempts.length, 0);
    assert.deepEqual(t.last().stamps, [""]);
  });
}

/** Режим auto не смог проверить действие. */
async function unchecked(stand: Stand) {
  const facts = (over: Partial<PolicyFacts>): PolicyFacts =>
    ({ kind: "worker", role: "work", mode: "auto", cwd: os.tmpdir(), planAuto: false, runGrants: true, ownerServer: false, grants: [], browser: () => ({ kind: "free" }), ...over }) as PolicyFacts;
  const call = { name: "Bash", input: { command: "node scripts/unknown.js" } };
  const post = { name: "mcp__mail__send", input: { to: "a" } };
  const safe = { name: "Bash", input: { command: "git status" } };
  ok("непроверенный режимом auto вызов — карточка на любом уровне допуска; проверенный уровни пропускают как раньше; безопасную команду ядро решает само", () => {
    for (const access of ["normal", "auto", "turbo"] as const) for (const c of [call, post]) {
      const v = decide({ ...c, unchecked: true }, facts({ access }));
      assert.equal(v.do, "card", access);
      assert.equal(v.do === "card" && v.hint, UNCHECKED_HINT);
    }
    assert.equal(decide(call, facts({ access: "turbo" })).do, "answer");
    assert.equal(decide(call, facts({ access: "normal" })).do, "card");
    assert.equal(decide({ ...safe, unchecked: true }, facts({ access: "normal" })).do, "answer");
  });

  const t = await stand();
  const w = await t.worker("a", "Собери выгрузку");
  const signal = () => ({ signal: new AbortController().signal, toolUseID: "x" });
  const asked = w.s.options.canUseTool("Bash", call.input, { ...signal(), autoModeUnchecked: true });
  await tick();
  (w.r as any).init.access = () => "turbo";
  const closed = w.r.recheck();
  const card = w.r.items.findLast((x) => x.k === "permission") as any;
  t.c.decide(w.r.id, card.id, { kind: "permission", allow: true });
  const answer = await asked;
  const checked = await w.s.options.canUseTool("Bash", call.input, signal());
  ok("запуск просит Claude Code спрашивать о непроверенном (у Джарвиса режима auto нет); смена уровня допуска такую карточку не закрывает, закрывает клик", () => {
    assert.equal(w.s.options.askWhenAutoModeCannotCheck, true);
    assert.equal(t.js.options.askWhenAutoModeCannotCheck, undefined);
    assert.deepEqual([closed, answer.behavior, checked.behavior], [0, "allow", "allow"]);
  });
  const denials = [{ tool_name: "Bash", tool_use_id: "x", tool_input: {}, auto_mode_unchecked: "no_verdict" }];
  reply(w.s, say("Выгрузку собрать не смог."));
  await cutTurn(w.s, { subtype: "success", is_error: true, result: "Выгрузку собрать не смог.", permission_denials: denials });
  ok("ход, оборванный недоступной проверкой, назван своими словами — владельцу и ведущему, а не сбоем модели; обычный отказ и сбой API так не называются", () => {
    assert.equal(w.r.turnCut?.kind, "unchecked");
    assert.match(notes(w.r), /проверка безопасности режима auto у Claude Code недоступна, не выполнено действий: 1 \(Bash\)\. Это не сбой модели/);
    assert.match(t.js.prompts.at(-1)!, /Дело не в задаче и не в модели: названные действия не выполнены/);
    assert.ok(!/сервер[ау]? модели/.test(notes(w.r) + t.js.prompts.at(-1)!));
    assert.equal(uncheckedTrouble({ is_error: true, permission_denials: [{ tool_name: "Bash" }] }), null);
    assert.equal(uncheckedTrouble({ is_error: false, permission_denials: denials }), null);
    assert.equal(uncheckedTrouble({ is_error: true, api_error_status: 529, permission_denials: denials }), null);
  });
}

/** Ход записи перед пересменкой оборвали: отметка и продолжение пересменки не переживают его. */
async function handoffs(stand: Stand) {
  {
    const t = await stand();
    const w = await t.worker("a", "Долгая задача");
    t.c.handoffLead("jarvis");
    await tick();
    const fresh = t.c.newLeadRun("jarvis");
    reply(w.s, say("Долгая задача закончена."));
    await endTurn(w.s);
    await tick();
    const again = t.last();
    init(again, "talk-2");
    reply(again, say("Принял."));
    await endTurn(again);
    ok("«Новый разговор» посреди пересменки: отчёт исполнителя доходит до нового разговора сам, следующая пересменка возможна", () => {
      assert.match(again.prompts[0]!, /Долгая задача закончена/);
      assert.equal(t.c.jarvis().id, fresh.id);
      assert.equal(t.c.handoffLead("jarvis").started, true);
    });
  }
  {
    const t = await stand();
    t.c.handoffLead("jarvis");
    await tick();
    t.c.stopRun(t.j.id);
    t.c.sendJarvis("Какая погода?");
    await tick();
    const s = t.last();
    init(s, "talk");
    reply(s, say("Солнечно."));
    await endTurn(s);
    ok("«Остановить» посреди пересменки: следующий обычный ответ разговор не меняет", () => {
      assert.equal(t.c.jarvis().id, t.j.id);
      assert.ok(!t.j.items.some((x) => x.k === "handoff"));
    });
  }
  {
    const t = await stand();
    t.c.handoffLead("jarvis");
    await tick();
    t.js.push({ crash: "упало" });
    await tick();
    t.c.sendRun(t.j.id, "Ты здесь?");
    await tick();
    const s = t.last();
    init(s, "talk");
    reply(s, say("Здесь."));
    await endTurn(s);
    ok("ход пересменки упал: обычный ответ на странице этого же запуска разговор не меняет", () => {
      assert.equal(t.c.jarvis().id, t.j.id);
      assert.equal(t.j.status, "idle");
    });
  }
}

/** Написанное владельцем во время пересменки доходит до модели. */
async function lateMessages(stand: Stand) {
  {
    const t = await stand();
    t.c.handoffLead("jarvis");
    await tick();
    t.c.sendJarvis("ПОРУЧЕНИЕ-ЧАТ");
    t.c.sendRun(t.j.id, "ПОРУЧЕНИЕ-СТРАНИЦА");
    await tick();
    const before = t.js.prompts.join("\n");
    reply(t.js, say("Итог: всё записано."));
    await endTurn(t.js);
    await tick();
    const s = t.last();
    ok("сообщения владельца во время пересменки ждут её конца и уходят в новый разговор — и из чата, и со страницы запуска, по одному разу", () => {
      assert.ok(!before.includes("ПОРУЧЕНИЕ"));
      assert.notEqual(t.c.jarvis().id, t.j.id);
      assert.equal(t.sessions.length, 2);
      assert.equal(times(s.prompts.join("\n"), "ПОРУЧЕНИЕ-ЧАТ"), 1);
      assert.equal(times(s.prompts.join("\n"), "ПОРУЧЕНИЕ-СТРАНИЦА"), 1);
      assert.equal(t.c.jarvis().items.filter((x) => x.k === "user").length, 2);
      assert.match(notes(t.j), /Сообщение уйдёт сразу после пересменки: «ПОРУЧЕНИЕ-ЧАТ»/);
    });
  }
  {
    const t = await stand();
    t.c.handoffLead("jarvis");
    await tick();
    t.c.sendJarvis("ПОРУЧЕНИЕ");
    await cutTurn(t.js, { subtype: "error_during_execution" });
    await tick();
    ok("пересменка сорвалась: отложенное сообщение уходит в прежний разговор", () => {
      assert.equal(t.c.jarvis().id, t.j.id);
      assert.match(t.last().prompts.at(-1)!, /ПОРУЧЕНИЕ$/);
    });
  }
  {
    const t = await stand();
    t.c.handoffLead("jarvis");
    await tick();
    t.c.sendJarvis("ПОРУЧЕНИЕ");
    t.c.stopRun(t.j.id);
    await wait(20);
    const sessions = t.sessions.length;
    t.c.sendJarvis("Продолжай");
    await tick();
    ok("разговор остановлен посреди пересменки: сам он не продолжается, отложенное едет со следующей репликой", () => {
      assert.equal(sessions, 1);
      assert.match(t.last().prompts[0]!, /написанное во время пересменки[^]*ПОРУЧЕНИЕ[^]*Продолжай$/);
    });
  }
  // Владелец разбудил прошлый разговор, и его ход идёт, пока текущий сдаёт пересменку
  for (const crash of [false, true]) {
    const t = await stand();
    t.c.newLeadRun("jarvis");
    t.c.sendJarvis("Новая тема");
    await tick();
    const cur = t.c.jarvis();
    const s = t.last();
    init(s, "talk-2");
    reply(s, say("Слушаю."));
    await endTurn(s);
    t.c.sendRun(t.j.id, "Вопрос в прошлый разговор");
    await tick();
    const old = t.last();
    init(old, "talk");
    t.c.handoffLead("jarvis");
    await tick();
    t.c.sendJarvis("ПОРУЧЕНИЕ");
    if (crash) old.push({ crash: "упало" });
    else {
      reply(old, say("Ответ прошлого."));
      await endTurn(old);
    }
    await tick();
    const lead = t.c.leads.senior;
    const mid = [lead.handingOff, t.c.jarvis().id === cur.id, times(notes(cur), "Сообщение уйдёт сразу после пересменки")];
    reply(s, say("Итог: записано."));
    await endTurn(s);
    await tick();
    ok(`ход прошлого разговора ${crash ? "упал" : "кончился"} посреди пересменки текущего: пересменка доходит до конца, отложенное сообщение уходит один раз в новый разговор`, () => {
      assert.equal(t.j.status, crash ? "error" : "idle");
      assert.deepEqual(mid, [true, true, 1]);
      assert.notEqual(t.c.jarvis().id, cur.id);
      assert.equal(times(t.sessions.flatMap((x) => x.prompts).join("\n"), "ПОРУЧЕНИЕ"), 1);
      assert.match(t.last().prompts[0]!, /ПОРУЧЕНИЕ$/);
    });
  }
  {
    const t = await stand();
    t.c.newLeadRun("jarvis");
    t.c.sendJarvis("Новая тема");
    await tick();
    const s = t.last();
    init(s, "talk-2");
    reply(s, say("Слушаю."));
    await endTurn(s);
    t.c.sendRun(t.j.id, "Вопрос в прошлый разговор");
    await tick();
    const old = t.last();
    init(old, "talk");
    const w = await t.worker("a", "Короткая");
    reply(w.s, say("Короткая готова."));
    await endTurn(w.s);
    await tick();
    const lead = t.c.leads.senior;
    const parsed = () => t.notices.filter((n) => /разобрал отчёт/.test(n.title)).length;
    const during = lead.turnDepth;
    reply(old, say("Ответ прошлого."));
    await endTurn(old);
    const after = [lead.turnDepth, parsed()];
    reply(s, say("Принял."));
    await endTurn(s);
    ok("конец хода прошлого разговора не кончает разбор отчёта в текущем: глубина цепочки и уведомление «разобрал» — по итогу текущего", () => {
      assert.equal(during, 1);
      assert.deepEqual(after, [1, 0]);
      assert.deepEqual([lead.turnDepth, parsed()], [0, 1]);
    });
  }
  {
    // Файл годился, когда ядро приняло сообщение, а к концу пересменки его уже нет
    let gone = false;
    const t = await stand({ attachments: fakeStore((ids) => (gone && ids.includes("scan") ? "Вложение недоступно" : null)) });
    t.c.handoffLead("jarvis");
    await tick();
    t.c.sendJarvis("СМОТРИ-СКАН", ["scan"]);
    t.c.sendJarvis("ПОРУЧЕНИЕ");
    gone = true;
    reply(t.js, say("Итог: записано."));
    await endTurn(t.js);
    await tick();
    const talks = [...t.c.runs.values()];
    ok("вложение пропало за время пересменки: один отказ с причиной, следующее сообщение уходит и несёт текст отклонённого", () => {
      assert.equal(times(talks.map(notes).join("\n"), "Вложение недоступно"), 1);
      assert.equal(talks.length, 3);
      assert.equal(t.sessions.length, 2);
      assert.equal(t.c.jarvis().status, "working");
      assert.match(t.last().prompts[0]!, /не ушло из-за вложения[^]*СМОТРИ-СКАН[^]*ПОРУЧЕНИЕ$/);
    });
  }
  // Пометка «ушло, ждёт разбора» у пунктов «От тебя»: снимает её конец того хода, который пункт разбирал
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-marks-"));
  try {
    const item = "**Аванс** — ответить заказчику";
    fs.writeFileSync(path.join(mem, "TASKS.md"), `# Задачи\n\n## Жду\n\n- [ ] ${item}\n`);
    const marks = () => readSent(path.join(mem, "TASKS.md")).map((m) => (m.cut ? "оборвано" : "ждёт"));
    const review = (c: Control) => c.reviewTasks({ items: [{ text: item, note: "30 %" }] });
    {
      const t = await stand({ agentDir: mem });
      t.c.newLeadRun("jarvis");
      review(t.c);
      await tick();
      const s = t.last();
      init(s, "talk-2");
      t.c.sendRun(t.j.id, "Вопрос в прошлый разговор");
      await tick();
      const old = t.last();
      init(old, "talk");
      reply(old, say("Ответ прошлого."));
      await endTurn(old);
      const calm = marks();
      t.c.sendRun(t.j.id, "Ещё вопрос");
      await tick();
      old.push({ crash: "процесс упал" });
      await tick();
      const crashed = [t.j.status, ...marks()];
      reply(s, say("Разобрал."));
      await endTurn(s);
      ok("пометка «отправлено»: ход прошлого разговора — и дошедший до итога, и упавший — её не трогает, снимает ход текущего", () => {
        assert.deepEqual([calm, crashed, marks()], [["ждёт"], ["error", "ждёт"], []]);
      });
    }
    for (const cut of [false, true]) {
      const t = await stand({ agentDir: mem });
      t.c.handoffLead("jarvis");
      await tick();
      review(t.c);
      if (cut) await cutTurn(t.js);
      else {
        reply(t.js, say("Итог: записано."));
        await endTurn(t.js);
      }
      await tick();
      const waiting = marks();
      const s = t.talk();
      reply(s, say("Разобрал."));
      await endTurn(s);
      ok(`пометка «отправлено» у сообщения, отложенного пересменкой: ход пересменки ${cut ? "оборвался" : "кончился"} — она ждёт хода, который пункт получил`, () => {
        assert.match(s.prompts.at(-1)!, /Аванс/);
        assert.deepEqual([waiting, marks()], [["ждёт"], []]);
      });
    }
  } finally {
    fs.rmSync(mem, { recursive: true, force: true });
  }
}

/** Ящик отчётов не пишется: отчёт не теряется и ядро не падает. */
async function diskFailures(stand: Stand) {
  const t = await stand();
  const real = Outbox.prototype.put;
  const w = await t.worker("a", "Короткая задача");
  const other = await t.worker("b", "Задача в работе");
  let broken = true;
  Outbox.prototype.put = function (...args: Parameters<typeof real>) {
    if (broken) throw new Error("EPERM: outbox.json");
    return real.apply(this, args);
  };
  try {
    reply(w.s, say("ИТОГ-ДИСК."));
    await endTurn(w.s);
    await tick();
    const lead = t.c.leads.senior;
    const seen = [t.js.prompts.length, lead.waitingReports, w.r.status, t.j.status, lead.turnDepth];
    // Таймер доставки зовёт тот же flush
    lead.flush();
    const calm = notes(t.j);
    broken = false;
    lead.flush();
    await tick();
    ok("ящик не записался: отчёт остаётся в очереди, исключения из доставки нет, владельцу одна заметка; после восстановления диска отчёт уходит сам и один раз", () => {
      assert.deepEqual(seen, [1, 1, "idle", "idle", 0]);
      assert.equal(times(calm, "Отчёт исполнителя пока не доставлен: EPERM"), 1);
      assert.equal(times(t.js.prompts.join("\n"), "ИТОГ-ДИСК"), 1);
      assert.equal(lead.waitingReports, 0);
      assert.equal(lead.chainOf.get(w.r.id), 1);
      assert.equal(t.j.items.filter((x) => x.k === "report").length, 1);
      assert.equal(other.r.status, "working");
    });
  } finally {
    Outbox.prototype.put = real;
  }
}

/** Дописанное к ходу и не прочитанное до его обрыва. */
async function unread(stand: Stand) {
  {
    const t = await stand();
    const w = await t.worker("a", "Свёрстай страницу");
    reply(w.s, use("u1"));
    await tick();
    t.c.sendWorker(w.r, "ПОПРАВКА-ОДИН");
    toolDone(w.s, "u1");
    reply(w.s, { type: "tool_use", id: "u2", name: "Read", input: { file_path: "C:\\a\\c.ts" } });
    await tick();
    t.c.sendWorker(w.r, "ПОПРАВКА-ДВА");
    await cutTurn(w.s);
    await wait(60);
    const next = t.last();
    ok("предел шагов: дописанное и не прочитанное уходит с автопродолжением, прочитанное до обрыва второй раз не идёт", () => {
      assert.notEqual(next, w.s);
      assert.match(next.prompts[0]!, /ПОПРАВКА-ДВА[^]*Это продолжение от ядра Jarvis/);
      assert.ok(!next.prompts[0]!.includes("ПОПРАВКА-ОДИН"));
    });
  }
  {
    const t = await stand();
    t.c.sendJarvis("Первая");
    await tick();
    t.c.sendJarvis("ВТОРАЯ");
    await tick();
    await overloaded(t.js);
    await wait(60);
    ok("перегрузка модели у Джарвиса: повтор несёт и вторую реплику владельца", () => {
      assert.equal(t.sessions.length, 2);
      assert.match(t.last().prompts[0]!, /Сообщение владельца, дописанное к прошлому ходу[^]*ВТОРАЯ/);
    });
  }
  {
    const t = await stand();
    const w = await t.worker("a", "Собери отчёт");
    t.c.sendWorker(w.r, "ПОПРАВКА");
    await overloaded(w.s, 500);
    await tick();
    const told = t.js.prompts.at(-1)!;
    t.c.sendWorker(w.r, "Продолжай");
    await tick();
    ok("сбой модели без повтора: ведущему сказано, что поправку исполнитель мог не прочитать, и она уходит со следующим сообщением", () => {
      assert.match(told, /Сообщение, дописанное к этому ходу, исполнитель мог не прочитать/);
      assert.match(t.last().prompts[0]!, /ПОПРАВКА[^]*Продолжай$/);
    });
  }
  {
    const t = await stand();
    const w = await t.worker("a", "Обычная работа");
    t.c.sendWorker(w.r, "ПОПРАВКА");
    await endTurn(w.s);
    reply(w.s, say("Учёл поправку."));
    await endTurn(w.s);
    t.c.stopRun(w.r.id);
    t.c.sendWorker(w.r, "Дальше");
    await tick();
    ok("поправку, прочитанную следующим ходом, ядро не повторяет", () => assert.deepEqual(t.last().prompts, ["Дальше"]));
  }
}

/** «Прервать» между ходами и отказ начать ход после паузы. */
async function pauses(stand: Stand) {
  {
    const t = await stand();
    const w = await t.worker("a", "Шаг за шагом");
    await cutTurn(w.s);
    const at = [w.r.status, w.r.retryPending];
    await w.r.interrupt();
    await wait(60);
    ok("«Прервать» в паузе перед автопродолжением: ход окончен, новый процесс не поднимается, ведущий получает «оборван» со словом «прерван»", () => {
      assert.deepEqual(at, ["working", true]);
      assert.deepEqual([w.r.status, w.r.retryPending, w.r.turnCut?.kind, t.sessions.length], ["idle", false, "other", 2]);
      assert.match(t.js.prompts.at(-1)!, /Ход оборвался \(ход прерван\)[^]*без его слова не продолжай/);
    });
  }
  {
    const t = await stand({ bgWaitMs: 10_000 });
    const w = await t.worker("a", "Подними сервер");
    w.s.push({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "pnpm dev" }] });
    reply(w.s, say("СЕРВЕР-ИДЁТ."));
    await endTurn(w.s);
    const held = [w.r.status, !!w.r.bgWaiting, t.js.prompts.length];
    await w.r.interrupt();
    await tick();
    ok("«Прервать» в ожидании фоновой команды: ожидание снято, отчёт уходит сразу, текст в нём один раз, с пометкой о прерванном ожидании", () => {
      assert.deepEqual(held, ["working", true, 1]);
      assert.equal(w.r.status, "idle");
      assert.equal(times(t.js.prompts.at(-1)!, "СЕРВЕР-ИДЁТ"), 1);
      assert.match(t.js.prompts.at(-1)!, /ожидание её конца прервали/);
    });
  }
  {
    const t = await stand();
    const w = await t.worker("a", "Долгая работа");
    await cutTurn(w.s);
    const at = Math.round(Date.now() / 1000) + 3600;
    (t.c as any).onQuota(claudeQuota({ status: "rejected", rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 1, status: "rejected", resetsAt: at } } }), w.r.model);
    await wait(60);
    ok("за паузу кончилась квота: обрыв — квота, исходная причина сохранена", () => {
      assert.equal(w.r.turnCut?.kind, "quota");
      assert.match(w.r.turnCut!.why, /^исчерпан лимит ходов; /);
      // Ведущий на том же лимите: отчёт лежит в ленте и ждёт сброса. Слова о лимите в нём один раз
      const report = t.j.items.findLast((i) => i.k === "report") as { text: string };
      assert.equal(times(report.text, "Лимит подписки Claude исчерпан"), 1);
      assert.equal(t.sessions.length, 2);
    });
  }
  {
    const t = await stand();
    const w = await t.worker("a", "Кружит");
    for (let i = 0; i < 24; i++) reply(w.s, { type: "tool_use", id: `l${i}`, name: "Read", input: { file_path: "C:\\a\\same.ts" } });
    await cutTurn(w.s);
    const doing = w.r.doing;
    (t.c as any).restartProblem = () => ({ why: "недостаточно памяти для нового процесса" });
    await wait(60);
    ok("зациклившийся исполнитель: отказ после паузы причину не стирает, и «продолжай» ведущему не советуют", () => {
      assert.match(doing ?? "", /пауза перед отчётом/);
      assert.match(w.r.turnCut!.why, /зацикливание[^]*недостаточно памяти/);
      assert.equal(w.r.turnCut!.kind, "turns");
      const told = t.js.prompts.at(-1)!;
      assert.match(told, /не пиши «продолжай» без новой вводной/);
      assert.ok(!told.includes("продолжить можно через message_worker"));
    });
  }
}

/** Признаки хода, у которого не было итога, следующему не достаются. */
async function leftovers(stand: Stand) {
  {
    const t = await stand();
    const w = await t.worker("a", "С субагентом");
    reply(w.s, { type: "tool_use", id: "ag", name: "Agent", input: { description: "Ищи", prompt: "go" } });
    w.s.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "ag", content: [{ type: "text", text: "Async agent launched successfully." }] }] } });
    await tick();
    t.c.stopRun(w.r.id);
    const closedBefore = w.s.closed;
    t.c.sendWorker(w.r, "Сделай проще");
    const closedAt = [closedBefore, w.s.closed, t.sessions.length];
    await tick();
    const s = t.last();
    init(s, "w-a");
    reply(s, say("Сделал проще."));
    await endTurn(s);
    ok("остановленный ход не оставляет следующему признак фонового субагента; остановленный процесс снят до подъёма нового", () => {
      assert.deepEqual(closedAt, [false, true, 3]);
      assert.match(t.js.prompts.at(-1)!, /Сделал проще/);
      assert.ok(!t.js.prompts.at(-1)!.includes("запускал субагента в фоне"));
    });
  }
  {
    const t = await stand();
    t.c.sendJarvis("Спроси меня");
    await tick();
    await jarvisTools(t.js).survey.handler({ title: "Выбор", questions: [{ text: "Начать?", options: [{ label: "Да" }, { label: "Нет" }] }] }, {});
    const launch = (s: FakeSession) => jarvisTools(s).dispatch_worker.handler({ project: "A", role: "work", task: "Другая тема" }, {});
    const blocked = (await launch(t.js)).content[0].text as string;
    t.c.stopRun(t.j.id);
    t.c.sendJarvis("Другое: запусти задачу");
    await tick();
    const passed = (await launch(t.last())).content[0].text as string;
    ok("остановка разговора снимает запрет запусков в ходе с открытым листом; сам лист остаётся открытым", () => {
      assert.match(blocked, /В этом ходе ты открыл лист опроса/);
      assert.ok(!passed.includes("В этом ходе ты открыл лист опроса"), passed);
      assert.ok(t.c.jarvis().openSurvey());
    });
  }
  {
    const t = await stand();
    const w = await t.worker("a", "Посчитай");
    const usage = { input_tokens: 5, output_tokens: 100 };
    for (const c of [say("раз"), use("o1"), use("o2")]) w.s.push({ type: "assistant", message: { id: "one", content: [c], usage } });
    await endTurn(w.s);
    const estimate = w.r.output;
    t.c.sendWorker(w.r, "Ещё");
    await tick();
    for (const c of [say("раз"), use("o3")]) w.s.push({ type: "assistant", message: { id: "two", content: [c], usage: { input_tokens: 5, output_tokens: 1 } } });
    w.s.push({ type: "result", subtype: "success", usage: { output_tokens: 420 } });
    await tick();
    ok("вывод запуска — из итога хода, а не сумма событий реплики; у программы без счётчика в итоге — сумма её реплик", () => {
      assert.equal(estimate, 300);
      assert.equal(w.r.output, 720);
      assert.equal((w.r as any).streamed.size + (w.r as any).consumed.size, 0);
    });
  }
}

/** Что ведущий слышит, пока исполнители ждут, и чьи попытки закрывает итог хода. */
async function waiting(stand: Stand) {
  {
    const t = await stand();
    const a = await t.worker("a", "Быстрая");
    const b = await t.worker("b", "Ждёт сборку");
    await b.s.options.mcpServers.owner.instance._registeredTools.wake_me.handler({ inMin: 30 }, {});
    reply(b.s, say("СБОРКА-ИДЁТ."));
    await endTurn(b.s);
    reply(a.s, say("Быстрая готова."));
    await endTurn(a.s);
    await tick();
    const told = t.js.prompts.at(-1)!;
    const lead = t.c.leads.senior;
    const states = [lead.unfinished(a.r), lead.unfinished(b.r)];
    reply(t.js, say("Принял."));
    await endTurn(t.js);
    t.c.alarms.cancel(t.c.alarms.ofRun(b.r.id)!.id, null);
    await tick();
    const freed = t.js.prompts.at(-1)!;
    ok("исполнитель, ждущий своего будильника, ведущему назван и считается незаконченным; снятый будильник отдаёт его текст один раз", () => {
      assert.match(told, /Ждут своего будильника и продолжат сами: #\/r\/[\w-]+ \(B, «[^»]+»\)/);
      assert.ok(!told.includes("Больше никто из исполнителей не работает"));
      assert.deepEqual(states, [false, true]);
      assert.equal(times(freed, "СБОРКА-ИДЁТ"), 1);
      assert.match(freed, /Больше никто из исполнителей не работает/);
      assert.equal(lead.unfinished(b.r), false);
    });
  }
  {
    const t = await stand();
    const w = await t.worker("a", "Фоновая");
    w.s.push({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "pnpm check" }] });
    reply(w.s, say("ЖДУ-ПРОВЕРКУ."));
    await endTurn(w.s);
    await wait(70);
    ok("вышел предел ожидания фоновой команды: последний текст исполнителя в отчёте один раз", () => assert.equal(times(t.js.prompts.at(-1)!, "ЖДУ-ПРОВЕРКУ"), 1));
  }
  {
    const t = await stand();
    t.c.sendJarvis("Думай");
    await tick();
    const w = await t.worker("a", "Соседняя");
    reply(w.s, say("Соседняя готова."));
    await endTurn(w.s);
    t.c.sendJarvis("И ещё вот что");
    await tick();
    const id = t.js.attempts[0]!;
    const state = () => (t.c.jarvis().items.findLast((x) => x.k === "report") as any)?.delivery;
    // Итог идущего хода этого сообщения не называет: программа возьмёт его следующим ходом
    t.js.push({ type: "result", subtype: "success", user_message_uuids: [] });
    await tick();
    const between = [state(), times(notes(t.j), "Доставка не подтверждена")];
    t.js.push({ type: "assistant", user_message_uuid: id, message: { id: `fm${++fakeMsg.id}`, content: [say("Разобрал.")] } });
    await endTurn(t.js);
    ok("итог чужого хода не делает спорной попытку, которую живой процесс ещё не взял: следующий ход её подтверждает", () => {
      assert.deepEqual(between, ["sending", 0]);
      assert.equal(state(), "reviewed");
    });
    t.c.sendJarvis("Ещё");
    await tick();
    const w2 = await t.worker("b", "Вторая");
    reply(w2.s, say("Вторая готова."));
    await endTurn(w2.s);
    t.c.sendJarvis("Дополнение");
    await cutTurn(t.js, { subtype: "error_during_execution" });
    ok("ход оборвался и процесс снят: неподтверждённая попытка сразу спорная", () => assert.equal(state(), "uncertain"));
  }
}

/** Старт из очереди и запуск не на подписке. */
async function starts(stand: Stand) {
  {
    let problem: string | null = null;
    const store = fakeStore(() => problem);
    const { PDF_PENDING } = await import("../attachments.ts");
    const t = await stand();
    const w = await t.worker("a", "Исходная");
    (w.r as any).deps.attachments = store;
    await endTurn(w.s);
    const hold = (text: string) => {
      w.r.stop();
      w.r.hold("lead", text, ["f1"]);
    };
    const pump = (t.c as any).pumpQueue;
    (t.c as any).pumpQueue = () => undefined;
    hold("ЗАДАНИЕ со сканом");
    problem = PDF_PENDING;
    w.r.release();
    const failed = w.r.status;
    problem = null;
    w.r.send("lead", "Повтори");
    await tick();
    const retried = t.last().prompts[0];
    hold("ВТОРОЕ задание");
    problem = "Вложение недоступно. Приложи его заново.";
    w.r.release();
    w.r.send("lead", "Без файла");
    await tick();
    const without = t.last().prompts[0];
    (t.c as any).pumpQueue = pump;
    ok("отказ по вложению при старте из очереди задачу не стирает: повтор несёт её с файлом, а негодный файл следующий старт не держит", () => {
      assert.equal(failed, "error");
      assert.match(retried!, /ЗАДАНИЕ со сканом\s+Повтори \[файлы: f1\]$/);
      assert.match(without!, /ВТОРОЕ задание\s+Без файла$/);
    });
  }
  {
    const { PDF_PENDING } = await import("../attachments.ts");
    let problem: string | null = null;
    const t = await stand({ attachments: fakeStore(() => problem) });
    t.c.sendJarvis("Думай");
    await tick();
    problem = PDF_PENDING;
    const before = t.j.items.length;
    const refused = [() => t.c.sendJarvis("СМОТРИ-СКАН", ["f1"]), () => t.c.ownerSend("jarvis", "СМОТРИ-СКАН", ["f1"]), () => t.c.sendRun(t.j.id, "СМОТРИ-СКАН", ["f1"])].map((send) => {
      try {
        return send().id;
      } catch (e) {
        return [failCode(e), (e as Error).message];
      }
    });
    ok("негодное вложение посреди хода ведущего: отказ словами в ответе, а ход идёт дальше и следа в разговоре нет", () => {
      assert.deepEqual(refused, Array(3).fill([400, PDF_PENDING]));
      assert.deepEqual([t.j.status, t.j.items.length, t.j.error], ["working", before, null]);
    });
    // Файл испортился между проверкой и отправкой: последний рубеж — сам запуск
    t.j.send("owner", "СМОТРИ-СКАН", ["f1"]);
    reply(t.js, say("Подумал."));
    await endTurn(t.js);
    const after = t.j.status;
    problem = null;
    const w = await t.worker("a", "Соседняя");
    reply(w.s, say("Соседняя готова."));
    await endTurn(w.s);
    await tick();
    const report = t.js.prompts.at(-1)!;
    reply(t.js, say("Принял."));
    await endTurn(t.js);
    t.c.sendJarvis("Теперь смотри");
    await tick();
    ok("отказ по вложению посреди хода ведущего: после итога он свободен, отчёт чужой файл не забирает, следующая реплика уходит вместе с отклонённой и её файлом", () => {
      assert.equal(after, "idle");
      assert.match(report, /Соседняя готова/);
      assert.ok(!report.includes("[файлы:"));
      assert.equal(t.c.jarvis().id, t.j.id);
      assert.match(t.js.prompts.at(-1)!, /СМОТРИ-СКАН\s+Теперь смотри \[файлы: f1\]$/);
    });
  }
  {
    const t = await stand();
    const w = await t.worker("a", "Первая");
    reply(w.s, say("Первая готова."));
    await endTurn(w.s);
    const pump = (t.c as any).pumpQueue;
    (t.c as any).pumpQueue = () => undefined;
    t.c.sendWorker(w.r, "НОВАЯ-ЗАДАЧА");
    reply(w.s, say("Субагент закончил."));
    await endTurn(w.s);
    const after = w.r.status;
    (t.c as any).pumpQueue = pump;
    (t.c as any).pumpQueue();
    await tick();
    ok("процесс сам провёл ход у запуска, ждущего старта: запуск остаётся в очереди, и новая задача уходит", () => {
      assert.equal(after, "queued");
      assert.equal(w.s.prompts.at(-1), "НОВАЯ-ЗАДАЧА");
    });
  }
  {
    const t = await stand();
    const r = t.c.startWorker({ projectId: "doc:a", task: "Не та подписка", model: "claude-opus-5-5", mode: "auto", role: "work", parentRunId: t.j.id });
    await tick();
    t.last().push({ type: "system", subtype: "init", session_id: "w", apiKeySource: "user" });
    await tick();
    ok("запуск через ключ API остановлен: владелец и ведущий узнают сразу и видят, что делать", () => {
      assert.equal(r.status, "error");
      assert.match(t.js.prompts.at(-1)!, /заблокирован: Jarvis работает только на подписке\. Войди в Claude: Настройки → Подписки — и повтори/);
      assert.match(t.notices.find((n) => /Запуск упал/.test(n.title))?.detail, /Войди в Claude: Настройки → Подписки — и повтори$/);
    });
    // Разговор ведущего: о его падении говорит панель по снимку, и причина в нём та же
    const l = await stand();
    const before = l.j.view();
    l.js.push({ type: "system", subtype: "init", session_id: "talk", apiKeySource: "user" });
    await tick();
    ok("разговор ведущего через ключ API остановлен так же: объявление о падении с причиной и просьбой войти", () => {
      const [said, ...rest] = diffRuns([before], [l.j.view()], []);
      assert.deepEqual([l.j.status, said?.tone, said?.title, rest.length], ["error", "coral", "Запуск упал", 0]);
      assert.match(said!.detail, /ключ API[^]*Войди в Claude: Настройки → Подписки — и повтори$/);
    });
  }
}
