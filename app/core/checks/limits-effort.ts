// Уровни мышления из списка моделей Claude Code.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { EFFORTS, cleanEffort } from "../effort.ts";
import { Control } from "../control.ts";
import path from "node:path";
import { fakeSettings, init, jarvisTools, multiSdk, ok, picks, tick } from "./kit.ts";

export async function limitsEffort() {
  // ---------- Уровень мышления моделей Claude: настройка Джарвиса, исполнителей и разведки, параметр запуска ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-effort-"));
    const projs = [{ id: "doc:shop", name: "Shop", path: dir, kind: "documents", status: "active" }] as any[];
    const { sessions, q } = multiSdk();
    let cur: any = fakeSettings({ roles: picks({ lead: { model: "default", effort: "high" }, work: { effort: "medium" }, plan: { effort: "medium" }, inspect: { model: "claude-haiku-5-2", effort: "low" } }) });
    const patches: any[] = [];
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => cur, applySettings: async (p) => (patches.push(p), cur), weeklyLimitPct: () => 10, query: q, persist: false, reportGapMs: 0,
    });
    const list = await c.models(true);
    const probe = sessions.length;
    ok("уровни мышления приходят из списка моделей Claude Code: у каждой модели свои, у модели без поддержки — пусто", () => {
      // ссылки на уровни (ref) идут первыми, их проверяет core/checks/tiers.ts; здесь — модели самой программы
      assert.deepEqual(list.filter((m) => !m.ref).map((m) => [m.value, m.efforts.join()]), [["default", "low,medium,high,xhigh,max"], ["claude-haiku-5-2", "low,medium,high"], ["claude-old-1", ""]]);
      assert.deepEqual([...EFFORTS], ["low", "medium", "high", "xhigh", "max"]);
      assert.deepEqual([cleanEffort("high"), cleanEffort("ultra"), cleanEffort(undefined), cleanEffort("")], ["high", "", "", ""]);
    });
    ok("сервер сам проверяет уровень для модели: по списку Claude Code; у модели не из списка годится любой уровень SDK, мусор — никогда", () => {
      assert.deepEqual([c.effortAllowed("default", "max"), c.effortAllowed("claude-haiku-5-2", "high"), c.effortAllowed("claude-haiku-5-2", "xhigh"), c.effortAllowed("claude-old-1", "low")], [true, true, false, false]);
      assert.deepEqual([c.effortAllowed("claude-opus-5-5", "xhigh"), c.effortAllowed("claude-opus-5-5", "ultra"), c.effortAllowed("default", ""), c.effortAllowed("default", "HIGH")], [true, false, false, false]);
    });

    const start = (over: Record<string, unknown>) => c.startWorker({ projectId: "doc:shop", task: "Проверь сборку проекта", model: "default", mode: "default", ...over });
    const named = start({ effort: "xhigh" });
    const byDefault = start({});
    const explicitNone = start({ effort: "" });
    const scout = start({ role: "inspect", model: "claude-haiku-5-2" });
    cur.roles.work.effort = "xhigh";
    const unfit = start({ model: "claude-haiku-5-2" });
    await tick();
    const opts = sessions.slice(probe, probe + 3).map((s) => s.options);
    const refuse = (fn: () => unknown) => {
      try {
        fn();
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    const tooHigh = refuse(() => start({ model: "claude-haiku-5-2", effort: "max" }));
    const noSuch = refuse(() => start({ effort: "ultra" }));
    const noLevels = refuse(() => start({ model: "claude-old-1", effort: "low" }));
    ok("запуск исполнителя: названный уровень уходит в SDK как effort; без уровня — из настроек по роли; «по умолчанию» не передаёт ничего", () => {
      assert.deepEqual([named.effort, byDefault.effort, explicitNone.effort, scout.effort], ["xhigh", "medium", null, "low"]);
      assert.deepEqual(opts.map((o) => o.effort), ["xhigh", "medium", undefined]);
      assert.ok(!("effort" in opts[2]!));
      assert.deepEqual([named.view().effort, explicitNone.view().effort], ["xhigh", null]);
      assert.match((named.items[0] as any).text, /· мышление xhigh ·/);
      assert.ok(!(explicitNone.items[0] as any).text.includes("мышление"));
    });
    ok("запуск исполнителя: уровень из настроек, которого у модели нет, молча становится «по умолчанию»; названный неподходящий — отказ со словами", () => {
      assert.equal(unfit.effort, null);
      assert.match(tooHigh, /Уровень мышления «max» недоступен для модели claude-haiku-5-2: есть low, medium, high/);
      assert.match(noSuch, /Уровень мышления «ultra» недоступен для модели default/);
      assert.match(noLevels, /недоступен для модели claude-old-1: у неё уровней нет/);
    });
    for (const r of [...c.runs.values()]) r.stop();

    // Джарвис: уровень из настроек при старте, смена на лету, инструменты с параметром effort
    cur.roles.work.effort = "medium";
    const j = c.sendJarvis("Привет");
    await tick();
    const js = sessions.at(-1)!;
    init(js, "j-effort");
    const tools = jarvisTools(js);
    const said = async (h: Promise<any>) => (await h).content[0].text as string;
    cur.roles.lead.effort = "low";
    await c.syncJarvisEffort();
    cur.roles.lead.effort = "";
    await c.syncJarvisEffort();
    const sent = await said(tools.dispatch_worker.handler({ project: "Shop", role: "work", task: "Почини сборку проекта и проверь", effort: "max" }, {}));
    const sentDefault = await said(tools.dispatch_worker.handler({ project: "Shop", role: "inspect", task: "Посмотри, что в логах сборки", model: "claude-haiku-5-2" }, {}));
    const runsBefore = c.runs.size;
    const sentBad = await said(tools.dispatch_worker.handler({ project: "Shop", role: "inspect", task: "Посмотри, что в логах сборки", model: "claude-haiku-5-2", effort: "xhigh" }, {}));
    const runsAfterBad = c.runs.size;
    const dels = j.items.filter((x) => x.k === "delegation") as any[];
    await said(tools.propose_session.handler({ project: "Shop", task: "Перепиши модуль оплаты целиком", why: "нужна переделка", effort: "high" }, {}));
    const card = j.items.findLast((x) => x.k === "proposal") as any;
    const fromCard = c.answerProposal(j.id, card.id, true, { effort: "low" })!;
    await said(tools.self_config.handler({ jarvisEffort: "default", workerEffort: "high", inspectEffort: "low" }, {}));
    const gate = await js.options.canUseTool("mcp__jarvis__self_config", { jarvisEffort: "max", workerEffort: "max", inspectEffort: "max" }, { signal: new AbortController().signal });
    ok("Джарвис: уровень из настроек уходит при старте разговора и меняется на лету через настройки сессии; «авто» — совет программы для этой роли", () => {
      assert.equal(js.options.effort, "high");
      assert.deepEqual(js.flags, [{ effortLevel: "low" }, { effortLevel: "medium" }]);
      assert.equal(j.effort, "medium");
    });
    ok("dispatch_worker и propose_session: уровень под задачу виден в ответе, на карточке и в запуске; неподходящий модели — отказ без запуска; владелец меняет уровень на карточке", () => {
      // работа без названной модели — на рабочем уровне, а не на модели Джарвиса (приёмка 06.12)
      assert.match(sent, /модель opus, мышление max\)/);
      assert.match(sentDefault, /модель claude-haiku-5-2, мышление low\)/);
      assert.match(sentBad, /^Не отправил: Уровень мышления «xhigh» недоступен для модели claude-haiku-5-2/);
      assert.equal(runsAfterBad, runsBefore);
      assert.deepEqual(dels.map((d) => d.effort), ["max", "low"]);
      assert.deepEqual([card.effort, fromCard.effort], ["high", "low"]);
    });
    ok("self_config: уровень мышления меняется без карточки владельца — это не полномочия; default уходит в настройки пустой строкой", () => {
      assert.deepEqual(patches, [{ roles: { lead: { effort: "" }, work: { effort: "high" }, plan: { effort: "high" }, inspect: { effort: "low" } } }]);
      assert.equal(gate.behavior, "allow");
      assert.match(tools.self_config.description, /jarvisEffort.*workerEffort.*inspectEffort.*не полномочия/);
    });

    for (const r of [...c.runs.values()]) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
