// Задача между запусками, адреса TASKS и бюджет пересменки. Работаем только с временной папкой и multiSdk.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Control } from "../control.ts";
import { Attachments } from "../attachments.ts";
import type { Project } from "../projects.ts";
import { amendTask, requirementsText, readTaskState, startTask } from "../task-state.ts";
import { budgetWorkers, fullText, type WorkerContext } from "../worker-context.ts";
import { HANDOFF_WORKERS_MAX, handoffPack } from "../handoff.ts";
import { endTurn, fakeSettings, init, jarvisTools, multiSdk, ok, picks, reply, say, snap, tick, words } from "./kit.ts";
import * as tasks from "../tasks.ts";

export async function checkTaskState() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-task-state-"));
  const controls: Control[] = [];
  const attachments = new Attachments(path.join(root, "store"));
  const make = (agentDir?: string) => {
    const fake = multiSdk();
    const settings = fakeSettings({ roles: picks({ lead: { model: "tier:mid" } }), autoChainLimit: 10 });
    const ctrl = new Control({
      emit: () => undefined, projects: () => ["Demo", "Other"].map((name) => ({ id: `doc:${name}`, name, kind: "documents", status: "active", path: root } as Project)),
      liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, query: fake.q, persist: false, reportGapMs: 0, attachments, agentDir,
      outboxFile: path.join(root, `box-${controls.length}.json`), leadsFile: path.join(root, `leads-${controls.length}.json`),
    });
    controls.push(ctrl);
    return { ctrl, fake, settings };
  };
  try {
    const title = "Проверить сборку";
    const md = tasks.addTo(tasks.addTo("## Жду\n\n## Сделано\n\n", "Жду", title, "Alpha"), "Жду", title, "Beta");
    const [a, b] = tasks.parse(md);
    assert(a && b);
    ok("TASKS: совпавший точный заголовок неоднозначен у done, drop, replace и ask, адрес выбирает нужный проект", () => {
      for (const action of [tasks.completeIn, tasks.dropIn, tasks.findText]) assert.throws(() => action(md, title), /подходит к 2/);
      assert.throws(() => tasks.replaceIn(md, title, "X"), /подходит к 2/);
      assert.notEqual(a.id, b.id);
      for (const name of [b.id, b.ref, b.text, b.text.split(" <!--")[0]!]) {
        assert.equal(tasks.parse(tasks.completeIn(md, name).md).find((t) => t.done)?.id, b.id);
        assert.equal(tasks.findText(md, name).text, b.text);
      }
      const changed = tasks.replaceIn(md, b.ref, "Новое название").md;
      assert.equal(tasks.parse(changed)[1]!.id, b.id);
      assert.throws(() => tasks.dropIn(changed, b.ref), /не найдена/);
      assert.throws(() => tasks.completeIn(md + "\n- [ ] " + b.text, b.id), /подходит к 2/);
      const old = "## Жду\n- [ ] **Старая строка** — с 2026-01-01\n";
      const before = tasks.parse(old)[0]!;
      const after = tasks.replaceIn(old, before.ref, "Исправлено");
      assert.equal(tasks.parse(after.md)[0]!.id, before.id);
    });
    ok("TASKS: ответ, черновик, след отправки и отмена различают одинаковые строки, ручная правка инвалидирует ссылку", () => {
      const file = path.join(root, "TASKS.md");
      const twins = tasks.addTo(md, "Жду", title, "Beta");
      fs.writeFileSync(file, twins);
      const questions = [{ id: "q", kind: "single" as const, text: "Выбор", options: [{ id: "a", label: "Да" }, { id: "b", label: "Нет" }] }];
      tasks.setAsk(file, b.text, questions);
      tasks.markSent(file, [{ text: b.text, lead: "jarvis", at: 1 }]);
      assert.deepEqual(tasks.list(file).filter((t) => t.sent && t.ask).map((t) => t.id), [b.id]);
      tasks.writeSaved(file, { items: [{ text: b.text, lead: "jarvis", note: "PRIVATE_REVIEW" }], closed: [] });
      assert.deepEqual(tasks.list(file).filter((t) => t.saved).map((t) => t.id), [b.id]);
      const closed = tasks.closeMany(twins, [{ text: b.text, verdict: "drop" }]);
      assert.equal(tasks.restoreIn(closed.md, closed.closed).md, twins);
      assert.equal(tasks.parse(closed.md).find((t) => t.dropped)?.id, b.id);
      const manual = twins.replace(b.text, b.text.replace("Beta", "Delta"));
      fs.writeFileSync(file, manual);
      assert.equal(tasks.list(file).some((t) => t.saved || t.sent || t.ask), false);
      assert.throws(() => tasks.completeIn(manual, b.ref), /не найдена/);
      assert.throws(() => tasks.writeChanged(file, twins, closed.md), /изменился/);
      assert.equal(fs.readFileSync(file, "utf8"), manual);
    });
    const stale = make(root);
    await stale.ctrl.models();
    const talk = stale.ctrl.ownerSend("jarvis", "Новое сообщение");
    await tick();
    ok("Старая отложенная отметка после ручной правки не попадёт ведущему, оригинал решения сохранён", () => {
      assert.doesNotMatch(stale.fake.sessions.at(-1)!.prompts[0]!, /PRIVATE_REVIEW/);
      assert.equal(tasks.readSaved(path.join(root, "TASKS.md")).items.at(0)?.note, "PRIVATE_REVIEW");
      assert.match(JSON.stringify(talk.items), /Не отправил сохранённые ответы/);
    });
    ok("При отмене двух одноимённых закрытий правка одного не переносит его опрос и не снимает его отметку", () => {
      const file = path.join(root, "TASKS.md");
      const source = tasks.addTo(md, "Жду", "Обсудить", null);
      fs.writeFileSync(file, source);
      tasks.writeSaved(file, { items: [], closed: [] });
      const third = tasks.parse(source).at(-1)!;
      const choice = (text: string) => [{ id: "q", kind: "single" as const, text, options: [{ id: "a", label: "Да" }, { id: "b", label: "Нет" }] }];
      tasks.setAsk(file, a.text, choice("Первый"));
      tasks.setAsk(file, b.text, choice("Второй"));
      const saved = stale.ctrl.saveReview({ items: [{ text: a.text, verdict: "done" }, { text: b.text, verdict: "drop" }, { text: third.text, note: "Позже" }] });
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Beta", "Delta"));
      const undo = stale.ctrl.undoReview(saved.id!);
      assert.deepEqual(undo, { restored: [title], missing: [title] });
      assert.deepEqual(tasks.readSaved(file).closed.map((c) => c.verdict), ["drop"]);
      assert.equal(tasks.readAsk(file)[a.text]?.[0]?.text, "Первый");
      assert.equal(tasks.readAsk(file)[b.text], undefined);
    });
    ok("Уточнения: однозначная замена и отмена владельцем, история сохранена, ведущий не снимает запрет", () => {
      const orig = startTask(null, "Сделай экспорт", "lead", [], []);
      const first = amendTask(orig, "Только CSV", "owner");
      const attempted = amendTask(first, "Отмени «Только CSV»", "lead");
      assert.ok(requirementsText(attempted).includes("Только CSV"));
      const updated = amendTask(first, "Замени «Только CSV» на «Только XLSX»", "owner");
      const active = requirementsText(updated);
      assert.equal(active.includes("CSV"), false);
      assert.equal(active.split("Только XLSX").length, 2);
      assert.equal(updated.requirements[1]!.retiredBy, updated.version);
      assert.equal(first.requirements[1]!.retiredBy, undefined);
      assert.doesNotMatch(requirementsText(amendTask(updated, "Отмени «Только XLSX»", "owner")), /XLSX|CSV/);
      assert.equal(readTaskState({ ...updated, requirements: [null] }), null);
    });

    const { ctrl, fake } = make();
    await ctrl.models();
    const lead = ctrl.sendJarvis("Check exports");
    await tick();
    const js = fake.sessions.find((s) => s.options?.mcpServers?.jarvis)!;
    init(js, "demo-lead");
    const go = ctrl.dispatchRun(lead, { project: "Demo", role: "work", task: "FIRST_INSTRUCTION" }, false);
    assert.ok(go.ok, go.text);
    await tick();
    const old = [...ctrl.runs.values()].find((r) => r.kind === "worker")!;
    const ws = fake.sessions.at(-1)!;
    init(ws, "worker1");
    ctrl.sendRun(old.id, "OWNER_CORRECTION Preserve the export API");
    await tick();
    for (let i = 0; i < 605; i++) old.note(`progress ${i}`);
    reply(ws, say("LAST_REPORT Tests updated"));
    await endTurn(ws);
    const restored = make();
    await restored.ctrl.models();
    restored.ctrl.restoreAll([...ctrl.runs.values()].map(snap));
    const broken = make();
    await broken.ctrl.models();
    const baseline = broken.fake.sessions.length;
    const damaged = snap(old);
    damaged.taskState.requirements.pop();
    broken.ctrl.restoreAll([snap(lead), damaged]);
    const refused = broken.ctrl.dispatchRun(broken.ctrl.jarvis(), { project: "Demo", role: "work", task: "NEXT_STEP", continueOf: old.id }, false);
    ok("При потере последнего условия в журнале нет молчаливого отката к ранней версии или хода модели", () => {
      assert.equal(refused.ok, false);
      assert.match(refused.text, /Снимок требований задачи повреждён/);
      assert.throws(() => broken.ctrl.sendRun(old.id, "Продолжай"), /Снимок требований задачи повреждён/);
      assert.equal(broken.fake.sessions.length, baseline);
    });
    const previous = restored.ctrl.get(old.id);
    const unrelated = restored.ctrl.dispatchRun(restored.ctrl.jarvis(), { project: "Other", task: "NEXT_STEP", role: "work", continueOf: old.id }, false);
    const next = restored.ctrl.dispatchRun(restored.ctrl.jarvis(), { project: "Demo", task: "NEXT_STEP", role: "work", continueOf: old.id }, false);
    await tick();
    const follow = [...restored.ctrl.runs.values()].find((r) => r.kind === "worker" && r.id !== old.id)!;
    ok("continueOf: после 605 событий и рестарта сохраняются источник, актуальные требования, исходная задача и последний отчёт", () => {
      assert.equal(old.items.some((x) => x.k === "user"), false);
      assert.ok(ws.prompts.some((s) => s.includes("OWNER_CORRECTION")));
      assert.equal(unrelated.ok, false);
      assert.ok(next.ok, next.text);
      assert.equal(previous.taskId, old.taskId);
      assert.equal(follow.taskId, old.taskId);
      assert.ok(follow.requirementVersion > old.requirementVersion);
      const sent = restored.fake.sessions.at(-1)!.prompts[0]!;
      for (const marker of ["FIRST_INSTRUCTION", "OWNER_CORRECTION", "LAST_REPORT", "NEXT_STEP"]) assert.equal(sent.split(marker).length, 2, marker);
      assert.throws(() => restored.ctrl.sendRun(old.id, "go"), /актуальную версию/);
    });
    const other = restored.ctrl.startWorker({ projectId: "doc:Demo", model: "tier:mid", mode: "default", task: "Independent" });
    ok("Одинаковый проект не связывает два разных поручения", () => {
      assert.notEqual(other.taskId, old.taskId);
      assert.doesNotMatch(requirementsText(other.taskState!), /OWNER_CORRECTION/);
    });

    const scoped = make();
    await scoped.ctrl.models();
    const material = attachments.saveText("private.md", "SCOPE_MARKER");
    const unrelatedFile = attachments.saveText("unrelated.md", "UNRELATED_MARKER");
    const helper = scoped.ctrl.createLead({ name: "Пятница", model: "tier:mid", projectIds: ["doc:Demo"] });
    const allowed = scoped.ctrl.sendLead(helper.id, "Материал для проверки", [material.id]);
    await tick();
    const ownSession = scoped.fake.sessions.at(-1)!;
    init(ownSession, "scope-owner");
    const senior = scoped.ctrl.sendJarvis("Независимая задача");
    await tick();
    const otherSession = scoped.fake.sessions.at(-1)!;
    init(otherSession, "scope-other");
    const read = async (id: string, session = otherSession) =>
      (await jarvisTools(session).attachment.handler({ id }, {})).content[0].text as string;
    const forOther = await read(material.id);
    const unknown = await read(unrelatedFile.id);
    const forOwner = await read(material.id, ownSession);
    const denied = scoped.ctrl.dispatchRun(senior, { project: "Demo", task: "Найди маркер", role: "work", attachments: [material.id] }, false);
    const proposal = await jarvisTools(otherSession).propose_session.handler({ project: "Demo", task: "Передай материал", files: [material.id] }, {});
    ok("Файл из другой вкладки или до отправки владельцем не выдаётся по id и не попадает к исполнителю даже через предложение", () => {
      assert.match(forOwner, /SCOPE_MARKER/);
      assert.match(forOther, /нет в этом разговоре/);
      assert.doesNotMatch(forOther, /SCOPE_MARKER/);
      assert.doesNotMatch(unknown, /UNRELATED_MARKER/);
      assert.equal(denied.ok, false);
      assert.match(denied.text, /не найдено в этом разговоре/);
      assert.match(proposal.content[0].text, /не найдено в этом разговоре/);
      assert.equal(scoped.ctrl.runs.size, 2);
      assert.equal(allowed.attachmentIds.has(material.id), true);
    });
    const manual = scoped.ctrl.startWorker({ projectId: "doc:Demo", model: "tier:mid", mode: "default", task: "Отдельный запуск", attachments: [unrelatedFile.id] });
    await tick();
    const manualSession = scoped.fake.sessions.at(-1)!;
    init(manualSession, "manual");
    reply(manualSession, say("Завершено"));
    await endTurn(manualSession);
    const hidden = scoped.ctrl.dispatchRun(senior, { project: "Demo", task: "Продолжи", role: "work", continueOf: manual.id }, false);
    ok("continueOf не открывает вкладке неприложенный файл из ручного запуска владельца", () => {
      assert.equal(hidden.ok, false);
      assert.match(hidden.text, /не найдено в этом разговоре/);
    });
    scoped.ctrl.sendJarvis("Разрешаю файл для второй задачи", [material.id]);
    const shared = await read(material.id);
    ok("Владелец вправе явно выдать тот же файл второй вкладке", () => assert.match(shared, /SCOPE_MARKER/));

    const card = make();
    await card.ctrl.models();
    const leadCard = card.ctrl.sendJarvis("Согласование");
    const original = card.ctrl.startWorker({ projectId: "doc:Demo", model: "tier:mid", mode: "default", task: "Сделай экспорт", parentRunId: leadCard.id, attachments: [material.id] });
    await tick();
    const first = card.fake.sessions.at(-1)!;
    init(first, "early");
    reply(first, say("Завершено"));
    await endTurn(first);
    card.settings.autonomy = "propose";
    const proposed = card.ctrl.dispatchRun(leadCard, { project: "Demo", task: "Проверь результат", role: "work", continueOf: original.id }, false);
    const entry = leadCard.items.find((x) => x.k === "proposal");
    assert.ok(proposed.ok && entry, proposed.text);
    card.ctrl.sendRun(original.id, "Сохрани формат экспорта");
    await tick();
    reply(first, say("Уточнение принято"));
    await endTurn(first);
    ok("Карточка продолжения не запускает старую версию после поправки владельца", () => {
      assert.throws(() => card.ctrl.answerProposal(leadCard.id, entry.id, true), /Требования изменились|не найдено в этом разговоре/);
      assert.equal(card.ctrl.runs.size, 2);
    });
    card.settings.autonomy = "delegate";
    const resumed = card.ctrl.dispatchRun(leadCard, { project: "Demo", task: "Проверь новую версию", role: "work", continueOf: original.id }, false);
    await tick();
    ok("Повторный запуск в той же задаче получает разрешённый материал", () => {
      assert.ok(resumed.ok, resumed.text);
      const body = JSON.stringify(card.fake.sessions.at(-1)!.contents[0]);
      assert.match(body, /SCOPE_MARKER/);
      assert.match(body, /Сохрани формат экспорта/);
      assert.doesNotMatch(body, /UNRELATED_MARKER/);
    });

    for (const length of [30_000, 300_000]) {
      const view: WorkerContext[] = [];
      const reports = [6_000, 6_000, 6_000, length];
      for (const [i, n] of reports.entries()) {
        const run = ctrl.startWorker({ projectId: "doc:Demo", model: "tier:mid", mode: "default", task: words("brief", 3960) });
        run.taskState = amendTask(run.taskState!, "FORBID_" + i, "owner");
        run.addItem({ k: "text", t: Date.now(), id: "reply", text: words("part" + i, n), streaming: false });
        view.push({ title: "Test", line: "- #/r/" + run.id, active: false, waits: false, worker: run, fresh: true, separate: false, uncertain: false, specInPack: false });
      }
      const workers = budgetWorkers(view, attachments);
      const pack = handoffPack({ why: "manual", trigger: "owner", from: "test", ctx: 0, items: [], workers, waiting: [], saved: 0, sent: 0, sentCut: 0 });
      ok(`Пересменка: четыре отчёта, последний ${length}. Лимит считает рамки и ссылки, поправка цела, полный текст доступен единожды`, () => {
        const block = workers.map((w) => [w.line, w.text].filter(Boolean).join("\n")).join("\n");
        assert.ok(pack.text.includes(block));
        assert.ok(block.length <= HANDOFF_WORKERS_MAX);
        assert.ok(block.includes("FORBID_3"));
        for (const { worker } of view) {
          const id = worker.taskState!.report!.id;
          assert.ok(block.includes(id));
          assert.equal(fullText(attachments, worker, worker.reportReply(), "report"), id);
          const { pages } = attachments.textPage(id);
          assert.equal(Array.from({ length: pages }, (_, n) => attachments.textPage(id, n + 1).text).join(""), worker.reportReply());
        }
      });
      const plain = budgetWorkers(view);
      assert.ok(plain.every((w) => w.text?.includes("проверь его доступность")));
    }
  } finally {
    for (const c of controls) for (const r of c.runs.values()) r.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
