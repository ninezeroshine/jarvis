// Исполнитель между ходами: отказ сообщения не оставляет следов, отложенный отчёт не теряется, перезапуск ядра и карточки
// сохраняют роль и адресата, утренний обход не ждёт карточек. Модель подменена, данные — во временной папке.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Attachments } from "../attachments.ts";
import { Control } from "../control.ts";
import type { Run } from "../runner.ts";
import { endTurn, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, snap, tick, type FakeSession } from "./kit.ts";

const SHEET = { title: "Как выложить", questions: [{ text: "Когда выкладывать?", options: [{ label: "Сейчас" }, { label: "Ночью" }] }] };
const caught = (fn: () => unknown): { code?: number; message: string } | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return e as { code?: number; message: string };
  }
};
const notes = (r: Run) => r.items.flatMap((x) => (x.k === "note" ? [x.text] : []));

export async function lifecycle() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-lifecycle-"));
  const controls: Control[] = [];
  const projects = ["a", "b", "c", "d", "e", "f"].map((n) => {
    const dir = path.join(root, n);
    fs.mkdirSync(dir);
    return { id: `doc:${n}`, name: n.toUpperCase(), path: dir, kind: "documents", status: "active" };
  });
  let boxes = 0;
  const stand = async (over: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => {
    const sdk = multiSdk();
    const settings = fakeSettings({ autoChainLimit: 20, ...over });
    const c = new Control({
      emit: () => undefined, projects: () => projects as any[], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, query: sdk.q, persist: false, reportGapMs: 0, leadsFile: path.join(root, `leads-${++boxes}.json`), outboxFile: path.join(root, `box-${boxes}.json`), ...more,
    } as any);
    controls.push(c);
    await c.models();
    return { c, settings, sessions: sdk.sessions };
  };
  type Stand = Awaited<ReturnType<typeof stand>>;
  const talk = async (t: Stand) => {
    const j = t.c.sendJarvis("Начнём");
    await tick();
    const js = t.sessions.at(-1)!;
    init(js, "lead");
    reply(js, say("Готов."));
    await endTurn(js);
    return { j, js };
  };
  const work = async (t: Stand, project: string, lead: string, parent: string | null, over: Record<string, unknown> = {}) => {
    const r = t.c.startWorker({ projectId: project, task: `Задача ${project}`, model: "claude-haiku-5-5", mode: "default", role: "work", lead, parentRunId: parent, ...over } as any);
    await tick();
    const s = t.sessions.at(-1)!;
    init(s, `w-${project}`);
    await tick();
    return { r, s };
  };
  const tool = (s: FakeSession, name: string) => s.options.mcpServers.owner.instance._registeredTools[name];
  const wakeMe = async (s: FakeSession, text: string) => {
    await tool(s, "wake_me").handler({ inMin: 30 }, {});
    reply(s, say(text));
    await endTurn(s);
    await tick();
  };
  try {
    // ---------- отказ сообщения ничего не меняет ----------
    {
      const store = new Attachments(path.join(root, "store"));
      const t = await stand({}, { attachments: store });
      const { j } = await talk(t);
      const { r, s } = await work(t, "doc:a", "jarvis", j.id);
      await tool(s, "survey").handler(SHEET, {});
      reply(s, say("Жду ответов."));
      await endTurn(s);
      const sheet = () => r.items.findLast((x) => x.k === "survey") as any;
      const id = sheet().id;
      const body = { answers: [{ q: "q1", picked: ["a"] }] };
      t.settings.engines = { claude: { on: false } };
      const off = caught(() => t.c.answerSurvey(id, body));
      const afterOff = sheet().state;
      const items = r.items.length;
      const sendOff = caught(() => t.c.sendRun(r.id, "Продолжай"));
      const sameFeed = r.items.length === items;
      t.settings.engines = {};
      // Сбой уже при отправке: журнал задачи не записался
      const record = (t.c as any).recordTask;
      (t.c as any).recordTask = () => {
        throw new Error("диск недоступен");
      };
      const broken = caught(() => t.c.answerSurvey(id, body));
      const afterBroken = sheet().state;
      (t.c as any).recordTask = record;
      t.c.answerSurvey(id, body);
      await tick();
      ok("лист опроса: отказ или сбой отправки оставляет его открытым, ответы уходят со второго раза; отказ на сообщение ленту не меняет", () => {
        assert.deepEqual([off?.code, sendOff?.code], [400, 400]);
        assert.deepEqual([afterOff, afterBroken, sheet().state], ["open", "open", "answered"]);
        assert.match(broken?.message ?? "", /диск недоступен/);
        assert.ok(sameFeed);
        assert.match(s.prompts.at(-1) ?? "", /Сейчас/);
      });
      // Большой текст блоком не встроить: ядро кладёт его копией в проект — но только если сообщение уйдёт
      const file = store.saveText("app.log", "строка лога про ошибку\n".repeat(9000)).id;
      const inbox = path.join(root, "a", ".jarvis-inbox");
      const copies = () => (fs.existsSync(inbox) ? fs.readdirSync(inbox, { recursive: true }).filter((f) => String(f).endsWith(".log")).length : 0);
      t.settings.engines = { claude: { on: false } };
      const refused = caught(() => t.c.sendRun(r.id, "Посмотри лог", [file]));
      const afterRefusal = [copies(), !!sheet().ownerSpoke];
      t.settings.engines = {};
      t.c.sendRun(r.id, "Посмотри лог", [file]);
      await tick();
      ok("отказ на сообщение с вложением: копии в проекте нет, отвеченный лист не тронут; принятое сообщение кладёт одну копию и кончает опрос", () => {
        assert.equal(refused?.code, 400);
        assert.deepEqual(afterRefusal, [0, false]);
        assert.deepEqual([copies(), !!sheet().ownerSpoke], [1, true]);
        assert.match(s.prompts.at(-1) ?? "", /Посмотри лог[\s\S]*\.jarvis-inbox/);
      });
    }

    // ---------- отложенный отчёт: снятие будильника, неудачное пробуждение, падение ----------
    {
      const t = await stand();
      const { j, js } = await talk(t);
      const settle = async () => {
        reply(js, say("Принял."));
        await endTurn(js);
        await tick();
      };
      // Уже отчитался один раз, продолжен, поставил будильник; программа к сроку выключена
      const a = await work(t, "doc:a", "jarvis", j.id);
      j.addItem({ k: "delegation", id: `del-${a.r.id}`, t: Date.now(), runId: a.r.id, projectId: "doc:a", project: "A", title: a.r.title, role: "work", model: a.r.model, state: "running" });
      reply(a.s, say("Первый отчёт."));
      await endTurn(a.s);
      await tick();
      await settle();
      t.c.sendRun(a.r.id, "Дождись выкладки");
      await tick();
      await wakeMe(a.s, "Жду выкладку, поставил будильник.");
      const before = js.prompts.length;
      const old = a.r.review.current(a.r)?.id;
      t.settings.engines = { claude: { on: false } };
      const alarm = t.c.alarms.ofRun(a.r.id)!;
      (alarm.when as { atMs: number }).atMs = Date.now() - 1;
      t.c.alarms.tick();
      t.settings.engines = {};
      await tick();
      t.c.sendJarvis("Что нового?");
      await tick();
      ok("будильник исполнителя, который уже отчитывался: продолжить не вышло — ведущий получает новый отчёт с отложенным текстом и причиной, карточка закрыта", () => {
        assert.notEqual(a.r.review.current(a.r)?.id, old);
        assert.match(js.prompts.slice(before).join("\n"), /Жду выкладку, поставил будильник\.[\s\S]*продолжить его не вышло/);
        const card = j.items.find((x) => x.k === "delegation" && x.runId === a.r.id) as any;
        assert.equal(card.state, "done");
      });
      await settle();

      // Падение после будильника
      const b = await work(t, "doc:b", "jarvis", j.id);
      await tool(b.s, "wake_me").handler({ inMin: 30 }, {});
      reply(b.s, say("Генерация запущена, жду."));
      await endTurn(b.s);
      b.r.sendSystem("ход ядра до срока");
      await tick();
      const armed = !!t.c.alarms.ofRun(b.r.id);
      const at = js.prompts.length;
      b.s.push({ crash: "процесс упал" });
      await tick();
      await tick();
      ok("упавший исполнитель: его будильник снят, отчёт об ошибке несёт отложенный текст", () => {
        assert.ok(armed);
        assert.equal(b.r.status, "error");
        assert.equal(t.c.alarms.ofRun(b.r.id), null);
        assert.match(js.prompts.slice(at).join("\n"), /процесс упал[\s\S]*До падения исполнитель написал:[\s\S]*Генерация запущена, жду\./);
      });
      await settle();

      // Перезапуск ядра: строки doing нет, запуск «остановлен»; снятие будильника всё равно отдаёт отчёт
      const d = await work(t, "doc:c", "jarvis", j.id);
      await wakeMe(d.s, "Стою в очереди, позиция 4.");
      const cut = await work(t, "doc:d", "jarvis", j.id);
      const busy = await work(t, "doc:e", "jarvis", j.id);
      await tool(busy.s, "wake_me").handler({ inMin: 30 }, {});
      const saved = [...t.c.runs.values()].map(snap);
      const next = await stand();
      const file = path.join(root, "alarms.json");
      const own = t.c.alarms.ofRun(d.r.id)!;
      fs.writeFileSync(file, "{}");
      (next.c.alarms as any).list = [{ ...own }];
      next.c.restoreAll(saved);
      const back = next.c.get(d.r.id);
      const doing = back.doing;
      next.c.alarms.cancel(own.id, null);
      next.c.sendJarvis("Что там?");
      await tick();
      t.c.alarms.cancel(t.c.alarms.ofRun(busy.r.id)!.id, null);
      ok("снятие будильника после перезапуска ядра: отложенный отчёт уходит ведущему, хотя строки ожидания у запуска нет; работающий исполнитель отчёта не даёт", () => {
        assert.equal(doing, null);
        assert.match(next.sessions.at(-1)!.prompts.join("\n"), /Стою в очереди, позиция 4\.[\s\S]*сам он не продолжится/);
        assert.equal(busy.r.status, "working");
        assert.ok(!js.prompts.at(-1)!.includes(busy.r.id));
      });
      assert.equal(cut.r.status, "working");
    }

    // ---------- восстановление: кого поднимать, роль плана ----------
    {
      const t = await stand();
      const { j } = await talk(t);
      const planner = await work(t, "doc:a", "jarvis", j.id, { role: "plan", mode: "plan", planAuto: true });
      const manual = await work(t, "doc:b", "jarvis", null, { role: "plan", mode: "plan" });
      const base = snap(planner.r);
      const copy = (id: string, view: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
        ({ ...structuredClone(base), ...rest, view: { ...base.view, id, status: "idle", updatedAt: 1000, ...view } });
      const filler = Array.from({ length: 35 }, (_, i) => copy(`filler-${i}`, { updatedAt: Date.now() + i }));
      const old = [
        copy("alarmed", {}),
        copy("asked", {}, { items: [{ k: "survey", id: "s1", t: 1, title: "Лист", questions: SHEET.questions, state: "open" }] }),
        copy("cut", { updatedAt: Date.now() - 60e3 }, { restartCut: "run" }),
        copy("stale-cut", {}, { restartCut: "run" }),
        copy("plain", {}),
      ];
      const next = await stand();
      const later = { id: "al1", lead: "jarvis", gen: 0, createdAt: Date.now(), expiresAt: Date.now() + 7200e3, when: { kind: "time", atMs: Date.now() + 3600e3 }, do: "wake", note: "", phase: "armed", cycles: 1, fired: 0, run: { id: "alarmed", title: "Ждёт" } };
      (next.c.alarms as any).list = [later, { ...later, id: "al2", run: { id: "gone", title: "Пропавший" }, note: "проверь CI" }];
      next.c.restoreAll([snap(j), base, snap(manual.r), ...filler, ...old] as any);
      ok("восстановление: сверх тридцати свежих поднимаются исполнители с будильником, открытым листом и свежим обрывом; старый обрыв и обычный старый запуск — нет", () => {
        const has = (id: string) => next.c.runs.has(id);
        assert.deepEqual(["alarmed", "asked", "cut", "stale-cut", "plain"].map(has), [true, true, true, false, false]);
      });
      const gone = next.c.alarms.get("al2")!;
      (gone.when as { atMs: number }).atMs = Date.now() - 1;
      next.c.alarms.tick();
      next.c.sendJarvis("Продолжим");
      await tick();
      ok("будильник запуска, которого в ядре нет: ведущий узнаёт об этом с первой репликой владельца, а не никогда", () => {
        assert.equal(next.c.alarms.get("al2")!.phase, "cancelled");
        assert.match(next.sessions.at(-1)!.prompts.at(-1)!, /#\/r\/gone «Пропавший»[\s\S]*«проверь CI»[\s\S]*запуска в ядре уже нет/);
      });
      const accepted = async (saved: any) => {
        const x = await stand();
        x.c.restoreAll([snap(j), saved]);
        const r = x.c.get(saved.view.id);
        x.c.sendRun(r.id, "Продолжай план");
        await tick();
        const s = x.sessions.at(-1)!;
        init(s, "again");
        void s.options.canUseTool("ExitPlanMode", { plan: "1. Правка" }, { signal: new AbortController().signal, toolUseID: "p1" });
        await tick();
        return r.items.some((i) => i.k === "plan" && i.state === "open");
      };
      const cards = [await accepted(base), await accepted(snap(manual.r))];
      ok("планировщик ведущего после перезапуска: план возвращается ведущему, а не карточкой владельцу; план, который запустил владелец, — карточкой", () => assert.deepEqual(cards, [false, true]));
    }

    // ---------- карточка «Продолжить оборванные» ----------
    {
      const t = await stand();
      const { j } = await talk(t);
      const x = await work(t, "doc:a", "jarvis", j.id);
      const y = await work(t, "doc:b", "jarvis", j.id);
      const saved = [snap(j), snap(x.r), snap(y.r)];
      const next = await stand();
      next.c.restoreAll(saved);
      const card = () => next.c.jarvis().items.find((i) => i.k === "resume") as any;
      const send = next.c.sendWorker.bind(next.c);
      next.c.sendWorker = ((w: Run, ...rest: unknown[]) => {
        if (w.id === y.r.id) throw new Error("программа выключена");
        return (send as any)(w, ...rest);
      }) as any;
      const first = next.c.resumeCut(card().id);
      const mid = structuredClone(card());
      next.c.sendWorker = send as any;
      next.c.resumeCut(card().id);
      ok("«Продолжить оборванные»: кому ядро отказало — остаётся на открытой карточке, причина с именем в ленте; второй клик продолжает его и закрывает карточку", () => {
        assert.deepEqual(first, { started: 1, skipped: 1 });
        assert.deepEqual([mid.state, mid.runs.map((r: any) => r.id)], ["open", [y.r.id]]);
        assert.ok(notes(next.c.jarvis()).some((n) => n.includes(`#/r/${y.r.id}`) && n.includes("программа выключена")));
        assert.deepEqual([card().state, card().started], ["done", 2]);
      });
    }

    // ---------- карточка запуска после пересменки; передача Джарвису ----------
    {
      const t = await stand({ autonomy: "propose" });
      const { j, js } = await talk(t);
      const dispatch = jarvisTools(js).dispatch_worker.handler;
      await dispatch({ project: "A", role: "work", task: "Почини форму заказа" }, {});
      await dispatch({ project: "B", role: "work", task: "Почини корзину" }, {});
      const cards = j.items.filter((x) => x.k === "proposal") as any[];
      const now = t.c.leads.senior.newRun();
      const no = t.c.answerProposal(j.id, cards[0].id, false);
      t.c.answerProposal(j.id, cards[1].id, true);
      ok("исход карточки из прошлого разговора узнаёт нынешний разговор ведущего — и отказ, и запуск", () => {
        assert.equal(no, null);
        assert.notEqual(now.id, j.id);
        const carry = t.c.leads.senior.current()!.carry.join("\n");
        assert.match(carry, /отклонил предложение «Почини форму заказа»/);
        assert.match(carry, /запустил сессию «Почини корзину»/);
        assert.ok(!j.carry.some((x) => /отклонил|запустил сессию/.test(x)));
      });
      const helper = t.c.createLead({ name: "Марта", model: "claude-sonnet-5-5", projectIds: ["doc:c"] });
      const w = await work(t, "doc:c", helper.id, null);
      t.settings.jarvisAccess = "auto";
      const own = w.r.access;
      t.c.closeLead(helper.id, true);
      t.c.handoverRun(w.r.id);
      ok("уровень допуска исполнителя — вкладки нынешнего ведущего: до передачи Джарвису — помощника, после — Джарвиса", () => {
        assert.deepEqual([own, w.r.access], ["normal", t.c.accessOf("jarvis")]);
        assert.equal(t.c.accessOf("jarvis"), "auto");
      });
    }

    // ---------- утренний обход ----------
    {
      const t = await stand();
      const { j, js } = await talk(t);
      const results: boolean[] = [];
      const morning = async () => {
        t.c.morningPass("Сделай обход", (v) => void results.push(v));
        await tick();
        const s = t.sessions.at(-1)!;
        init(s, "morning");
        await tick();
        return s;
      };
      const empty = await morning();
      const signal = () => ({ signal: new AbortController().signal, toolUseID: "w1" });
      const input = { file_path: path.join(root, "a", "README.md"), content: "x" };
      const outside = await Promise.race([empty.options.canUseTool("Write", input, signal()), new Promise((r) => setTimeout(() => r("ждёт карточку"), 50))]);
      const read = await empty.options.canUseTool("Read", { file_path: path.join(root, "a", "README.md") }, signal());
      const usual = js.options.canUseTool("Write", input, signal());
      await tick();
      const usualCard = j.items.some((x) => x.k === "permission" && x.state === "open");
      reply(empty, { type: "tool_use", id: "t1", name: "Read", input: {} });
      await endTurn(empty);
      const full = await morning();
      reply(full, say("Сводка: всё спокойно."));
      await endTurn(full);
      ok("утренний обход: запись, которую решает владелец, — отказ, а не ожидание карточки; чтение проходит; в обычном разговоре та же запись — карточка", () => {
        assert.equal((outside as { behavior?: string }).behavior, "deny");
        assert.match((outside as { message: string }).message, /Напиши в сводке, что предлагаешь/);
        assert.equal(read.behavior, "allow");
        assert.ok(usualCard);
      });
      ok("утренний обход без сводки не засчитан, со сводкой — засчитан", () => assert.deepEqual(results, [false, true]));
      ok("настройки ведущего и обхода идут сообщением протокола, а не аргументом запуска", () => {
        for (const s of [js, empty]) assert.equal(s.options.settingsDelivery, "initialize");
      });
      void usual;
    }
  } finally {
    for (const c of controls) for (const r of c.runs.values()) r.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
