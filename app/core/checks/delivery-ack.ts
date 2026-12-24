// Сбои между записью в ящик, отправкой входа, приёмом движком и окончанием разбора.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { Outbox } from "../outbox.ts";
import type { Run, RunItem } from "../runner.ts";
import { endTurn, fakeProjects, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, snap, tick } from "./kit.ts";

const reports = (run: Run) => run.items.filter((r): r is Extract<RunItem, { k: "report" }> => r.k === "report");
const record = (id: string) => ({ id, from: "worker", title: "Тестовый отчёт", body: "result-" + id, at: Date.now() });

export async function checkDeliveryAck() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-ack-"));
  const project = path.join(root, "Demo");
  fs.mkdirSync(project);
  const controls: Control[] = [];
  const create = (name: string, saved?: ReturnType<typeof snap>[]) => {
    const { q, sessions } = multiSdk();
    const file = path.join(root, name + ".json");
    const c = new Control({
      emit: () => undefined, projects: () => [{ ...fakeProjects[0], path: project }], liveState: () => ({}), searchSessions: () => "",
      buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(),
      query: q, reportGapMs: 0, persist: false, outboxFile: file,
    });
    controls.push(c);
    if (saved) c.restoreAll(saved);
    const lead = c.leads.senior;
    const queue = (id: string) => lead.queueReport(record(id));
    const box = () => new Outbox(file).all().map((b) => b.report);
    const snapshot = () => [...c.runs.values()].map(snap);
    return { c, file, sessions, lead, queue, box, snapshot };
  };
  try {
    {
      const t = create("batch");
      const j = t.c.sendJarvis("Начало");
      await tick();
      const session = t.sessions[0]!;
      init(session, "lead");
      t.queue("v1");
      t.queue("v2");
      t.queue("v2");
      await endTurn(session);
      const id = session.attempts[0]!;
      ok("доставка: две версии одного исполнителя в одной попытке, дубль версии не отправлен", () => {
        assert.ok(id);
        assert.equal(session.prompts.length, 2);
        assert.deepEqual(t.box().map((r) => [r.id, r.delivery, r.attempt]), [["v1", "sending", id], ["v2", "sending", id]]);
        assert.equal(session.prompts[1]!.split("result-v2").length, 2);
      });
      const stale = t.snapshot();
      session.push({ type: "delivery", attempts: ["other"], state: "accepted" });
      await tick();
      assert.equal(t.box()[0]!.delivery, "sending");
      const ack = { type: "assistant", user_message_uuid: id, message: { id: "ack1", content: [say("Начал разбор.")] } };
      session.push(ack);
      session.push({ type: "delivery", attempts: [id], state: "accepted" });
      session.push({ type: "delivery", attempts: [id], state: "rejected" });
      await tick();
      ok("доставка: совпадающий UUID верхнего ответа подтверждает приём пачки, поздний отказ не ставит её в очередь", () => {
        assert.deepEqual(t.box().map((r) => r.delivery), ["accepted", "accepted"]);
        assert.deepEqual(reports(j).map((r) => r.delivery), ["accepted", "accepted"]);
        assert.equal(t.lead.waitingReports, 0);
      });
      // Имитация отказа питания между обновлением журнала и удалением единственной копии из ящика.
      fs.copyFileSync(t.file, path.join(root, "reviewed-before-drop.json"));
      await endTurn(session);
      const reviewed = create("reviewed-before-drop", t.snapshot());
      t.queue("v1");
      const restored = create("batch", stale);
      ok("доставка: квитанция о завершении переживает рестарт со старым журналом. Дубликат не начинает разбор", () => {
        assert.equal(t.box().length, 0);
        assert.equal(t.lead.waitingReports, 0);
        assert.equal(session.prompts.length, 2);
        assert.equal(restored.sessions.length, 0);
        assert.equal(reviewed.sessions.length, 0);
        assert.equal(reviewed.box().length, 0);
        assert.deepEqual(reports(restored.c.jarvis()).map((r) => r.delivery), ["reviewed", "reviewed"]);
      });
    }
    {
      const t = create("lost");
      const j = t.c.sendJarvis("Начало");
      await tick();
      const session = t.sessions[0]!;
      init(session, "lead");
      t.queue("unclear");
      await endTurn(session);
      const before = t.snapshot();
      const id = session.attempts[0]!;
      const crashFile = path.join(root, "hard.json");
      fs.copyFileSync(t.file, crashFile);
      const hard = create("hard", before);
      session.push({ crash: "обрыв после локального помещения" });
      await tick();
      const restored = create("lost", t.snapshot());
      const back = restored.c.jarvis();
      ok("доставка: после аварии до квитанции отчёт сохранён. Нет повтора ни после обрыва, ни после жёсткого рестарта", () => {
        for (const x of [t, hard, restored]) {
          assert.deepEqual(x.box().map((r) => [r.attempt, r.delivery]), [[id, "uncertain"]]);
          assert.equal(x.lead.waitingReports, 0);
        }
        assert.equal(hard.sessions.length + restored.sessions.length, 0);
        assert.equal(reports(j).length, 1);
        assert.equal(reports(back).length, 1);
        assert.throws(() => restored.c.resolveReport(back.id, "unclear", "foreign"), /изменилась/);
      });
      restored.c.sendJarvis("Отдельное поручение");
      await tick();
      const n = restored.sessions.length;
      restored.c.resolveReport(back.id, "unclear", id);
      ok("доставка: ручная сверка закрывает только эту попытку, без повторного вызова и без подмешивания тела", () => {
        assert.equal(reports(back)[0]!.delivery, "confirmed");
        assert.equal(restored.box().length, 0);
        assert.equal(restored.sessions.length, n);
        assert.ok(restored.sessions.every((s) => s.prompts.every((p) => !p.includes("result-unclear"))));
      });
    }
    {
      const t = create("accepted");
      const j = t.c.sendJarvis("Работаю");
      await tick();
      const session = t.sessions[0]!;
      t.queue("joined");
      t.c.sendRun(j.id, "Уточнение");
      await tick();
      const id = session.attempts[0]!;
      session.push({ type: "delivery", state: "accepted", attempts: [id] });
      await tick();
      const saved = t.snapshot();
      fs.copyFileSync(t.file, path.join(root, "before-ack.json"));
      const partial = JSON.parse(fs.readFileSync(path.join(root, "before-ack.json"), "utf8"));
      partial.inFlight[0].report.delivery = "sending";
      fs.writeFileSync(path.join(root, "before-ack.json"), JSON.stringify(partial));
      const recovered = create("before-ack", saved);
      session.push({ crash: "принято, разбор не завершён" });
      await tick();
      const restored = create("accepted", t.snapshot());
      ok("доставка: сверка с журналом по полному ID после приёма до локальной записи, приём не равен разбору", () => {
        assert.equal(session.prompts[1]!.split("result-joined").length, 2);
        assert.ok(session.prompts[1]!.includes("Уточнение"));
        for (const x of [t, restored, recovered]) {
          assert.deepEqual(x.box().map((r) => r.delivery), ["interrupted"]);
          assert.equal(x.lead.waitingReports, 0);
        }
        assert.equal(recovered.sessions.length + restored.sessions.length, 0);
      });
    }
    {
      const t = create("refused");
      const j = t.c.sendJarvis("Сделай");
      await tick();
      const session = t.sessions[0]!;
      t.queue("not-sent");
      await endTurn(session);
      const old = session.attempts.shift()!;
      session.push({ type: "delivery", attempts: [old], state: "rejected" });
      session.push({ type: "result", subtype: "error_during_execution", is_error: true });
      await tick();
      ok("доставка: доказанный отказ до отправки сохраняет отчёт, нового хода без подтверждения нет", () => {
        assert.equal(t.lead.waitingReports, 1);
        assert.equal(t.box()[0]!.delivery, "pending");
        assert.equal(t.sessions.length, 1);
      });
      t.c.sendJarvis("Согласен, повтори разбор");
      await tick();
      const next = t.sessions.at(-1)!;
      const fresh = next.attempts[0]!;
      session.push({ type: "delivery", attempts: [old], state: "reviewed" });
      await tick();
      ok("доставка: подтверждение прошлого процесса не снимает новую попытку той же версии", () => {
        assert.ok(fresh && fresh !== old);
        assert.equal(t.box()[0]!.attempt, fresh);
        assert.equal(t.box()[0]!.delivery, "sending");
        assert.equal(reports(j).length, 1);
      });
      await endTurn(next);
      assert.equal(t.box().length, 0);
    }
    {
      const t = create("overloaded");
      const j = t.c.sendJarvis("Начало");
      await tick();
      const session = t.sessions[0]!;
      init(session, "lead");
      t.queue("acted");
      await endTurn(session);
      const id = session.attempts[0]!;
      session.push({ type: "assistant", user_message_uuid: id, message: { id: "cmd", content: [
        { type: "tool_use", id: "once", name: "Write", input: { file_path: "out.txt" } },
      ] } });
      session.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "once", content: "ok", is_error: false }] } });
      session.push({ type: "result", subtype: "success", is_error: true, api_error_status: 529, terminal_reason: "api_error", result: "API Error: 529 Overloaded" });
      await tick();
      ok("доставка: перегрузка 529 после действия при разборе отчёта не планирует автоматический повтор", () => {
        assert.equal(j.status, "idle");
        assert.equal(j.turnCut?.kind, "api");
        assert.equal(t.box()[0]!.delivery, "interrupted");
        assert.equal(session.prompts.length, 2);
        assert.equal(t.sessions.length, 1);
      });
    }
    {
      const t = create("idle");
      const j = t.c.sendJarvis("Проверить сборку");
      await tick();
      const js = t.sessions[0]!;
      init(js, "lead");
      const sent = await jarvisTools(js).dispatch_worker.handler({ project: "Demo", role: "work", task: "Проверка" }, {});
      await tick();
      const w = [...t.c.runs.values()].find((r) => r.kind === "worker");
      const ws = t.sessions[1];
      assert.ok(w && ws, sent.content[0].text);
      init(ws, "worker");
      await endTurn(js);
      reply(ws, say("Tests still fail."));
      ws.push({ type: "result", subtype: "success", uuid: "same-result" });
      ws.push({ type: "result", subtype: "success", uuid: "same-result" });
      await tick();
      const prev = snap(w).view.outcome;
      ws.push({ crash: "закрылось уже в простое" });
      await tick();
      await endTurn(js);
      ok("доставка: повтор события и падение простаивающего транспорта не перезаписывают итог, отчёт один", () => {
        assert.equal(w.status, "idle");
        assert.ok(w.transportLost);
        assert.deepEqual(snap(w).view.outcome, prev);
        assert.equal(w.items.filter((x) => x.k === "result").length, 1);
        assert.equal(reports(j).length, 1);
        assert.equal(reports(j)[0]!.delivery, "reviewed");
        assert.equal(js.prompts.length, 2);
      });
    }
    {
      const t = create("closed");
      const j = t.c.sendJarvis("Начало");
      await tick();
      const first = t.sessions[0]!;
      t.queue("cancel");
      await endTurn(first);
      const id = first.attempts[0]!;
      t.c.stopRun(j.id);
      first.push({ type: "result", subtype: "success", user_message_uuid: id, uuid: "too-late" });
      await tick();
      ok("доставка: после остановки старый процесс не завершает разбор, отправка не повторяется", () => {
        assert.equal(t.box()[0]!.delivery, "uncertain");
        assert.equal(j.status, "stopped");
        assert.equal(first.prompts.length, 2);
      });
    }
    {
      const file = path.join(root, "legacy.json");
      const original = JSON.stringify({ reports: [{ lead: "jarvis", report: record("legacy") }] });
      fs.writeFileSync(file, original);
      const a = create("legacy", []);
      const b = create("legacy", a.snapshot());
      ok("ящик: старый формат дважды восстановлен без повторов и самостоятельных запусков", () => {
        assert.equal(a.sessions.length + b.sessions.length, 0);
        assert.equal(b.box().length, 1);
        assert.equal(reports(b.c.jarvis()).length, 1);
        assert.equal(b.lead.waitingReports, 1);
      });
    }
    {
      const file = path.join(root, "damaged.json");
      const bad = '{"reports":[{"lead":"jarvis"';
      fs.writeFileSync(file, bad);
      const t = create("damaged", []);
      t.queue("new");
      const backup = fs.readdirSync(root).find((n) => n.startsWith("damaged.json.damaged-"));
      ok("ящик: повреждённый исходник сохранён, диагностика видна владельцу, новые отчёты записываются", () => {
        assert.ok(backup);
        assert.equal(fs.readFileSync(path.join(root, backup), "utf8"), bad);
        assert.ok(t.c.jarvis().items.some((i) => i.k === "note" && i.text.includes("Ящик отчётов повреждён")));
        assert.deepEqual(t.box().map((r) => r.id), ["new"]);
      });
    }
  } finally {
    for (const c of controls) for (const run of c.runs.values()) run.stop();
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith("jarvis-ack-"))
      fs.rmSync(root, { recursive: true, force: true });
  }
}
