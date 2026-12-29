// Разговоры ведущих: опросы владельца, пересменка, помощники и очередь к одной папке проекта.
// Модель подменена (multiSdk). Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { readDigests } from "../journals.ts";
import type { Run } from "../runner.ts";
import { emptyServices, endTurn, type FakeSession, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, snap, tick, tidiedToday, until } from "./kit.ts";

const SHEET = { title: "Склад", questions: [{ text: "Начать с приёмки?", options: [{ label: "Да, с приёмки" }, { label: "Нет" }] }] };
const YES = { answers: [{ q: "q1", picked: ["a"], own: "Только после инвентаризации" }] };
const sheetOf = (r: Run) => r.items.findLast((x) => x.k === "survey") as any;
const text = (r: any) => r.content[0].text as string;

export async function talk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-talk-"));
  const controls: Control[] = [];
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir);
  const lab = path.join(root, "lab");
  fs.mkdirSync(lab);
  // Вторая запись — та же папка через ссылку: для очереди к папке это один проект
  fs.symlinkSync(lab, path.join(root, "lab-link"), "junction");
  const projects = [["lab", "Lab"], ["lab-link", "LabLink"]].map(([d, name]) => ({ id: `doc:${d}`, name, path: path.join(root, d!), kind: "documents", status: "active" })) as any[];
  const stand = async (saved?: ReturnType<typeof snap>[]) => {
    const { sessions, q } = multiSdk();
    const settings = fakeSettings({ autoChainLimit: 10 }) as any;
    const c = new Control({
      emit: () => undefined, projects: () => projects, ...emptyServices, settings: () => settings, onNotice: () => undefined, query: q, persist: false, reportGapMs: 0,
      agentDir, leadsFile: path.join(root, `leads-${controls.length}.json`), outboxFile: path.join(root, `box-${controls.length}.json`), resumePauseMs: 25, retryPauseMs: 25, bgWaitMs: 40, bgGraceMs: 20,
    });
    controls.push(c);
    tidiedToday(c);
    if (saved) c.restoreAll(saved);
    const jarvis = async (task: string) => {
      const j = c.sendJarvis(task);
      await tick();
      const s = sessions.at(-1)!;
      init(s, `talk-${sessions.length}`);
      reply(s, say("Принял."));
      await endTurn(s);
      return { j, s };
    };
    const work = async (task: string, lead: string, projectId = "doc:lab") => {
      const n = sessions.length;
      const r = c.startWorker({ projectId, task, model: "claude-opus-5-5", mode: "acceptEdits", role: "work", lead, parentRunId: c.leads.open(lead).runId } as any);
      await tick();
      const s = sessions[n];
      if (s) init(s, `w-${n}`);
      await tick();
      return { r, s: s as FakeSession };
    };
    return { c, sessions, settings, jarvis, work };
  };
  try {
    // ---------- опрос Джарвиса: сбой, перезапуск, ответ ----------
    {
      const t = await stand();
      const { j, s } = await t.jarvis("Переделай склад");
      await jarvisTools(s).survey.handler(SHEET, {});
      reply(s, say("Открыл лист."));
      await endTurn(s);
      const id = sheetOf(j).id;
      const next = await stand([snap(j)]);
      const back = next.c.runs.get(j.id)!;
      const after = [sheetOf(back).state, next.sessions.length];
      next.c.answerSurvey(id, YES);
      await until(() => next.sessions.length > 0);
      await tick();
      ok("опрос Джарвиса переживает перезапуск ядра: лист открыт, ответы уходят словами в тот же разговор", () => {
        assert.deepEqual(after, ["open", 0]);
        assert.equal(sheetOf(back).state, "answered");
        assert.equal(next.sessions[0]!.options.resume, "talk-1");
        const prompt = next.sessions[0]!.prompts[0]!;
        assert.match(prompt, /Начать с приёмки\?[\s\S]*Да, с приёмки/);
        assert.ok(prompt.includes(YES.answers[0]!.own));
      });
    }

    // ---------- опрос исполнителя ----------
    {
      const t = await stand();
      const { j, s: js } = await t.jarvis("Собери склад");
      const { r, s } = await t.work("Собери склад", "jarvis");
      await s.options.mcpServers.owner.instance._registeredTools.survey.handler(SHEET, {});
      reply(s, say("Жду ответов владельца."));
      await endTurn(s);
      const n = s.prompts.length;
      const byJarvis = text(await jarvisTools(js).message_worker.handler({ runId: r.id, text: "Отвечаю за владельца: да" }, {}));
      const silent = s.prompts.length === n;
      const record = (t.c as any).recordTask;
      (t.c as any).recordTask = () => {
        throw new Error("диск недоступен");
      };
      assert.throws(() => t.c.answerSurvey(sheetOf(r).id, YES), /диск недоступен/);
      const kept = sheetOf(r).state;
      (t.c as any).recordTask = record;
      // Старый исполнитель за пределом 30 последних запусков попадёт в память только по открытому листу.
      const dir = fs.mkdtempSync(path.join(root, "runs-"));
      fs.writeFileSync(path.join(dir, "worker.json"), JSON.stringify(snap(r)));
      const digest = readDigests([dir], path.join(root, "cache.json"));
      await digest.kept;
      const newer = Array.from({ length: 30 }, (_, i) => {
        const other = snap(r);
        other.items = [];
        other.view = { ...other.view, id: "other-" + i, updatedAt: r.view().updatedAt + i + 1 };
        return other;
      });
      const restored = await stand([snap(j), ...newer, ...digest.saved]);
      ok("после перезапуска можно ответить на старый опрос исполнителя, даже если с тех пор было 30 запусков", () => {
        assert.equal(restored.c.runs.get(r.id)?.openSurvey()?.id, sheetOf(r).id);
        assert.equal(restored.sessions.length, 0);
      });
      restored.c.answerSurvey(sheetOf(r).id, YES);
      await until(() => restored.sessions.some(x => x.prompts.some(p => p.includes(YES.answers[0]!.own))));
      t.c.answerSurvey(sheetOf(r).id, YES);
      await tick();
      ok("опрос исполнителя ждёт владельца: Джарвис за него не ответит, сбой записи лист не закрывает, ответы приходят самому исполнителю", () => {
        assert.match(byJarvis, /отвечает только владелец|ждёт ответов владельца/);
        assert.ok(silent);
        assert.equal(kept, "open");
        assert.equal(sheetOf(r).state, "answered");
        assert.match(s.prompts.at(-1)!, /Да, с приёмки/);
        assert.equal(j.openSurvey(), null);
      });
    }

    // ---------- пересменка ----------
    {
      const t = await stand();
      const { j, s: js } = await t.jarvis("Переделай склад целиком, начни с приёмки");
      j.items.splice(1, 0,
        { k: "user", id: "details", t: 1, text: "Разбор «От тебя»", full: "Смету согласовать до закупки" },
        { k: "ask", id: "question", t: 2, questions: [{ question: "Какой склад?", header: "Склад", options: [], multiSelect: false }], answers: { "Какой склад?": "Северный" }, state: "answered" });
      const { r } = await t.work("Собери приёмку склада", "jarvis");
      (j.items.findLast((x) => x.k === "result") as any).t = Date.now() - 120 * 60e3;
      j.ctx = 300_000;
      const asked = js.prompts.length;
      const { j: fresh, s } = await t.jarvis("Ну что там со складом?");
      const first = s.prompts[0]!;
      ok("при пересменке новый ведущий получает полный разбор и точный ответ на уточнение", () => {
        assert.match(first, /Смету согласовать до закупки/);
        assert.match(first, /Какой склад\?[\s\S]*Владелец ответил: Северный/);
      });
      ok("пересменка после паузы: новый разговор получает прошлые слова владельца, работающего исполнителя и новое сообщение; старый не вызван", () => {
        assert.notEqual(fresh.id, j.id);
        assert.equal(js.prompts.length, asked);
        assert.match(first, /Продолжение после пересменки контекста/);
        assert.ok(first.includes("Переделай склад целиком, начни с приёмки") && first.includes(`#/r/${r.id}`));
        assert.ok(first.endsWith("Ну что там со складом?"));
      });
      const back = t.c.restoreLead("jarvis", j.id);
      const n = t.sessions.length;
      t.c.sendJarvis("Вернулись к старому");
      await until(() => t.sessions.length > n || js.prompts.length > asked);
      ok("пересменка не нужна — прошлый разговор возвращается вместе со своей памятью", () => {
        assert.equal(t.c.jarvis().id, back.id);
        assert.equal(t.sessions.at(-1)!.options.resume, "talk-1");
      });
    }

    // ---------- «Новый» случайно и возврат ----------
    {
      const t = await stand();
      const { j, s } = await t.jarvis("Собери склад по плану");
      await jarvisTools(s).survey.handler(SHEET, {});
      reply(s, say("Открыл лист."));
      await endTurn(s);
      j.carry.push("Строка ядра, которую Джарвис ещё не видел");
      const helper = t.c.createLead({ name: "Пятница", model: "claude-sonnet-5-5", projectIds: [] });
      t.c.leads.tell(t.c.leads.open(helper.id), "jarvis", "Письмо о складе");
      t.c.newLeadRun("jarvis");
      const empty = t.c.newLeadRun("jarvis"); // второе нажатие в пустом разговоре: карточка ведёт к тому же прошлому
      const card = empty.items.find((x) => x.k === "past") as any;
      const { j: next } = await t.jarvis("А это уже в новом");
      const at = [next.id === empty.id, next.carry.length];

      const c2 = (await stand([snap(j), snap(next)])).c;
      const kept = c2.runs.get(next.id)!.items.find((x) => x.k === "past") as any;
      const back = c2.restoreLead("jarvis", kept.from);
      const again = await stand([snap(back), snap(c2.runs.get(next.id)!)]);
      const now = again.c.jarvis();
      again.c.answerSurvey(sheetOf(now).id, YES);
      await until(() => again.sessions.length > 0 && again.sessions[0]!.prompts.length > 0);
      const got = again.sessions[0]!.prompts[0]!;
      ok("«Новый» нажали случайно: карточка возврата переживает реплики и перезапуск, прошлый разговор возвращается целиком и остаётся текущим", () => {
        assert.equal(card.from, j.id);
        assert.match(card.title, /Собери склад по плану/);
        assert.deepEqual(at, [true, 0]);
        assert.equal(kept.from, j.id);
        assert.equal(now.id, j.id);
        assert.ok(now.items.some((x) => x.k === "user" && x.text === "Собери склад по плану"));      });
      ok("возврат ничего не теряет: лист снова отвечаемый, модель получает строку ядра, письмо и сказанное в новом разговоре", () => {
        assert.equal(sheetOf(now).state, "answered");
        assert.equal(again.sessions[0]!.options.resume, "talk-1");
        for (const x of ["Строка ядра, которую Джарвис ещё не видел", "Письмо о складе", "А это уже в новом", "Только после инвентаризации"]) assert.equal(got.split(x).length, 2, x);
      });
      ok("возврату мешает идущий ход — отказ словами, разговор прежний", () => {
        assert.throws(() => again.c.restoreLead("jarvis", next.id), /Дождись конца хода/);
        assert.equal(again.c.jarvis().id, j.id);
      });
    }

    // ---------- помощник и очередь к папке ----------
    {
      const t = await stand();
      const { j, s: js } = await t.jarvis("Проверь склад");
      const { r, s } = await t.work("Проверка склада", "jarvis");
      r.reassign("missing1", "old-lead-run");
      const before = js.prompts.length;
      reply(s, say("Чужая сводка"));
      await endTurn(s);
      await tick();
      ok("если ведущего отчёта больше нет в реестре, Джарвис не получает отчёт и не тратит ход", () => {
        assert.equal(r.status, "idle");
        assert.equal(t.c.leads.senior.waitingReports, 0);
        assert.ok(!j.items.some(x => x.k === "report" && x.from === r.id));
        assert.equal(js.prompts.length, before);
      });
    }
    {
      const t = await stand();
      const { j, s: js } = await t.jarvis("Начнём");
      const fri = t.c.createLead({ name: "Пятница", model: "claude-sonnet-5-5", projectIds: ["doc:lab"] });
      t.c.sendLead(fri.id, "Правь лабораторию");
      await until(() => t.sessions.length > 1);
      const fs0 = t.sessions[1]!;
      init(fs0, "fri");
      reply(fs0, say("Беру."));
      await endTurn(fs0);
      const a = await t.work("Правка Пятницы", fri.id);
      const n = t.sessions.length;
      const b = await t.work("Правка Джарвиса", "jarvis", "doc:lab-link");
      const c3 = await t.work("Срочная правка", "jarvis");
      const held = [b.r.status, c3.r.status, t.c.list().find((v) => v.id === b.r.id)!.blockedBy?.runId, t.sessions.length - n];
      t.c.startAnyway(c3.r.id, undefined, `writer/${a.r.id}`);
      await until(() => t.sessions.length > n);
      const urgent = c3.r.status;
      t.c.stopRun(c3.r.id);
      const asked = js.prompts.length;
      reply(a.s, say("Правка Пятницы готова."));
      await endTurn(a.s);
      await until(() => b.r.status === "working" && fs0.prompts.length > 1);
      ok("два ведущих в одной папке (и через ссылку на неё): второй исполнитель ждёт первого и стартует сам, без очереди — только по слову владельца", () => {
        assert.deepEqual(held, ["queued", "queued", a.r.id, 0]);
        assert.equal(urgent, "working");
        assert.equal(b.r.status, "working");
      });
      ok("отчёт исполнителя помощника приходит помощнику, а не Джарвису", () => {
        assert.match(fs0.prompts.at(-1)!, /Правка Пятницы готова\./);
        assert.ok(js.prompts.slice(asked).every((p) => !p.includes("Правка Пятницы готова.")));
        assert.ok(!j.items.some((x) => x.k === "report" && x.from === a.r.id));
      });
    }
  } finally {
    for (const c of controls) for (const r of c.runs.values()) r.stop();
    await tick();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
