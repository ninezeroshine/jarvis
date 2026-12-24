// Допуск проверяется через те же точки входа, что у ведущего и панели. Все ответы программ и замеры вымышлены.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { claude } from "../engines/claude.ts";
import { readLimits } from "../engines/codex/limits.ts";
import { limitRows, quotaOf } from "../engines/codex/translate.ts";
import type { Engine } from "../engines/types.ts";
import { GB, Machine } from "../machine.ts";
import { Resources } from "../resources.ts";
import { endTurn, fakeSettings, init, jarvisTools, multiSdk, ok, picks, reply, say, snap, tick, workSpare } from "./kit.ts";

function engine(id: string, query: Engine["query"]): Engine {
  const local = [`${id}-mid`, `${id}-top`, "shared"];
  return {
    id, title: id, account: "Mock", guardPct: 90, limits: async () => [],
    traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: id === "gx", projectRules: false },
    resolve: (name) => local.includes(name) ? name : null,
    tierOf: (m) => m.endsWith("-top") ? "top" : "mid",
    tierModel: (t) => t === "low" ? null : `${id}-${t}`,
    models: async () => local.map((id) => ({ id, title: id, hint: "", efforts: [] })),
    efforts: () => id === "gx" ? ["high"] : [],
    available: async () => ({ ok: true }), query,
  };
}

export async function checkAdmission() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-admission-"));
  const controls: Control[] = [];
  const stand = async (leadModel = "tier:mid") => {
    const cs = multiSdk(), xs = multiSdk(), gs = multiSdk();
    const settings = fakeSettings({ roles: picks({ lead: { model: leadModel }, ...workSpare(["cx/tier:mid", "gx/tier:mid"]) }), engines: { cx: { on: true }, gx: { on: true } }, memFloorGb: 6 });
    const load = { pct: 89, stale: false, free: 48, reject: false };
    const dir = fs.mkdtempSync(path.join(root, "project-"));
    const mcpConfig = path.join(dir, "fake.json");
    fs.writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { context7: { command: "c7" } } }));
    const machine = new Machine({ mem: () => ({ free: load.free * GB, total: 64 * GB }), procs: async () => [], cpus: () => [] });
    const resources = new Resources({ machine, kill: async () => undefined, self: [], file: path.join(dir, "res.json") });
    const cx = engine("cx", (params) => {
      const session = xs.q(params);
      const change = session.setModel;
      session.setModel = async (model: string | undefined) => {
        if (load.reject) throw new Error("not switched");
        await change(model);
      };
      return session;
    });
    const control = new Control({
      emit: () => undefined, projects: () => [{ id: "doc:demo", name: "Demo", kind: "documents", status: "active", path: dir }] as any[],
      liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => settings,
      query: cs.q, engines: [claude({ query: cs.q }), cx, engine("gx", gs.q)], machine, resources, mcpConfig,
      engineLimits: () => [{
        engine: "cx", title: "CX", account: "Mock", name: "CX", guardPct: 90,
        probe: { running: false, lastError: null, lastAt: null },
        groups: [{ group: "CX", models: ["cx/cx-mid"], windows: [{
          window: "5h", pct: load.pct, resetsAt: Date.now() + (load.stale ? -1000 : 3600e3),
          at: Date.now(), label: "5h", ms: null, fresh: !load.stale, history: [],
        }] }],
      }],
      persist: false, reportGapMs: 0, outboxFile: path.join(dir, "outbox.json"), resumePauseMs: 50, retryPauseMs: 50,
    });
    controls.push(control);
    await control.models();
    const j = control.sendJarvis("Начало проверки");
    await tick();
    const js = [...cs.sessions, ...xs.sessions].find((s) => s.options?.mcpServers?.jarvis)!;
    init(js, "lead");
    await tick();
    const dispatch = (task: string, model = "cx/tier:mid", extra = {}) => control.dispatchRun(j, { task, project: "Demo", role: "work", model, ...extra }, false);
    const workers = () => [...control.runs.values()].filter((r) => r.kind === "worker");
    return { control, settings, load, j, js, dispatch, workers, cs, xs, gs };
  };
  try {
    for (const delay of [false, true]) {
      const xs = multiSdk(), cs = multiSdk(), gs = multiSdk();
      const settings = fakeSettings({ roles: picks({ lead: { model: "cx/tier:top", effort: "high" } }),
        engines: { cx: { on: true }, gx: { on: true } } });
      let ready = false, calls = 0, unrelated = 0;
      const cx = engine("cx", xs.q), gx = engine("gx", gs.q);
      const catalog = cx.models;
      cx.models = async () => {
        if (++calls === 1 && delay) throw new Error("offline");
        ready = true;
        return catalog();
      };
      cx.tierModel = () => ready ? "cx-top" : null;
      cx.efforts = () => ready ? ["high"] : [];
      gx.models = async () => { unrelated++; return []; };
      const create = () => {
        const c = new Control({
          emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "",
          buildPages: async () => "", onRateLimit: () => undefined, settings: () => settings,
          query: cs.q, engines: [claude({ query: cs.q }), cx, gx], persist: false,
        });
        controls.push(c);
        return c;
      };
      ready = true;
      const saved = snap(create().jarvis());
      assert.equal(saved.view.model, "cx/cx-top");
      ready = false;
      const c = create();
      c.restoreAll([saved]);
      await c.syncLeadModels();
      assert.equal(unrelated, 0);
      assert.equal(calls, 1);
      if (delay) await c.models();
      const restored = c.jarvis();
      ok(`допуск: перезапуск с ${delay ? "запоздавшим" : "пустым"} каталогом восстанавливает модель и high без запроса к модели`, () => {
        assert.equal(restored.id, saved.view.id);
        assert.equal(restored.model, "cx/cx-top");
        assert.equal(restored.effort, "high");
        assert.equal(xs.sessions.length, 0);
        assert.equal(gs.sessions.length, 0);
        assert.equal(settings.roles.lead.model, "cx/tier:top");
      });
    }
    ok("допуск: лимит отдельной группы не закрывает обычную модель, общий запрет остаётся в силе, дубли не считаются", () => {
      const snap = (limitId: string, usedPercent: number) => ({ limitId, primary: { usedPercent, resetsAt: 1_900_000_000, windowDurationMins: 300 } });
      const codex = snap("codex", 40);
      const limits = { ordinaryUsageAllowed: true, rateLimits: codex, rateLimitsByLimitId: { codex, extra: { ...snap("extra", 100), rateLimitReachedType: "full" } } };
      const measured = readLimits(limits);
      assert.deepEqual(measured.windows.map((w) => w.limit), ["codex", "extra"]);
      assert.equal(quotaOf(measured).rejected, false);
      assert.equal(quotaOf(readLimits({ ...limits, ordinaryUsageAllowed: false })).rejected, true);
      assert.equal(quotaOf(readLimits({ rateLimits: snap("codex", 100) }), 1_900_000_000_001).rejected, false);
      const rows = limitRows(readLimits({ rateLimitsByLimitId: { codex, extra: { ...snap("extra", 100), limitName: "codex" } } }), ["demo"]);
      assert.deepEqual(rows.map((r) => [r.group, r.models]), [["codex", ["demo"]], ["extra", []]]);
    });
    {
      const t = await stand("cx/cx-mid");
      t.settings.roles.lead.model = "cx/cx-top";
      await t.control.syncJarvisModel();
      t.load.reject = true;
      t.settings.roles.lead.model = "cx/cx-mid";
      await assert.rejects(t.control.syncJarvisModel(), /not switched/);
      ok("допуск: при старте и переключении передаётся локальное имя, отказ не меняет модель запущенной сессии", () => {
        assert.deepEqual([t.js.options.model, t.js.models, t.j.model], ["cx-mid", ["cx-top"], "cx/cx-top"]);
      });
    }
    {
      const t = await stand();
      const names = ["shared", "missing", "no/cx-mid"].map((m) => t.dispatch("Проверить " + m, m));
      t.dispatch("Короткое имя", "cx-mid");
      t.load.pct = 92;
      t.load.stale = true;
      t.dispatch("Старое окно", "cx/cx-mid");
      ok("допуск: краткое имя уникально, неизвестное или неоднозначное не уходит на другую программу, старое окно не блокирует", () => {
        assert.ok(names.every((x) => !x.ok));
        assert.match(names[0]!.text, /неоднозначно/);
        assert.deepEqual(t.workers().map((w) => w.model), ["cx/cx-mid", "cx/cx-mid"]);
      });
      t.settings.engines.cx.on = false;
      assert.equal(t.dispatch("Выключенная программа", "cx-mid").ok, false);
    }
    {
      const t = await stand();
      t.load.pct = 90;
      t.dispatch("Сменился доступ");
      const proposal = t.j.items.find((x) => x.k === "proposal")!;
      t.settings.jarvisAccess = "auto";
      t.load.pct = 95;
      assert.throws(() => t.control.answerProposal(t.j.id, proposal.id, true), /Условия запуска/);
      assert.equal(t.xs.sessions.length, 0);
      const updated = t.j.items.find((x) => x.k === "proposal")!;
      assert.equal(updated.offer?.access, "auto");
      assert.match(updated.why, /95 %/);
      const worker = t.control.answerProposal(t.j.id, proposal.id, true, { model: "gx/gx-mid" });
      ok("допуск: при изменении доступа и расхода старый клик не начинает ход, явная замена показана в итоге", () => {
        assert.equal(worker?.model, "gx/gx-mid");
        assert.equal(t.j.items.find((x) => x.k === "proposal")?.selected, worker?.model);
        assert.equal(t.gs.sessions.length, 1);
        assert.equal(t.xs.sessions.length, 0);
      });
    }
    for (const pct of [89, 90, 92]) {
      const t = await stand();
      t.load.pct = pct;
      const direct = t.dispatch("Напрямую");
      t.control.quota.set("claude", Date.now() + 3600e3);
      const via = t.dispatch("На резерве", "tier:mid");
      const proposals = t.j.items.filter((x) => x.k === "proposal");
      ok(`допуск: ${pct}% — прямой выбор и резерв дают одинаковое решение, подтверждение одноразовое`, () => {
        assert.ok(direct.ok && via.ok);
        assert.match(via.text, /cx\/cx-mid/);
        if (pct >= 90) {
          assert.deepEqual([t.xs.sessions.length, proposals.length], [0, 2]);
          assert.equal(proposals[1]!.model, "cx/cx-mid");
          t.control.answerProposal(t.j.id, proposals[0]!.id, false);
          assert.equal(t.xs.sessions.length, 0);
          t.control.answerProposal(t.j.id, proposals[1]!.id, true);
          assert.throws(() => t.control.answerProposal(t.j.id, proposals[1]!.id, true), /уже обработано/);
        }
        assert.equal(t.xs.sessions.length, pct >= 90 ? 1 : 2);
        assert.equal(t.xs.sessions.at(-1)?.options.model, "cx-mid");
        assert.equal(t.j.items.findLast((x) => x.k === "delegation")?.model, "cx/cx-mid");
        assert.equal(t.workers().at(-1)?.model, "cx/cx-mid");
      });
      t.dispatch("Требуется MCP", "tier:mid", { mcp: ["context7"] });
      t.dispatch("Требуется мышление", "tier:mid", { effort: "high" });
      ok("допуск: неподходящий первый резерв пропускается, явный MCP и уровень мышления сохраняются", () => {
        assert.equal(t.gs.sessions.length, 2);
        assert.equal(t.gs.sessions[1]?.options.effort, "high");
        assert.ok(t.gs.sessions[0]?.options.mcpServers.context7);
      });
    }
    {
      const t = await stand();
      t.dispatch("Продолжение");
      const worker = t.workers()[0]!, ws = t.xs.sessions[0]!;
      init(ws, "worker");
      reply(ws, say("Закончил часть"));
      await endTurn(ws);
      t.load.pct = 92;
      const args = { runId: worker.id, text: "Следующий шаг" };
      const gate = (allow: boolean) => {
        const promise = t.js.options.canUseTool("mcp__jarvis__message_worker", args, { signal: new AbortController().signal });
        const card = t.j.items.findLast((x) => x.k === "permission" && x.state === "open");
        assert.ok(card);
        t.control.decide(t.j.id, card.id, { kind: "permission", allow });
        return promise;
      };
      assert.equal((await gate(false)).behavior, "deny");
      assert.equal(ws.prompts.length, 1);
      assert.throws(() => t.control.sendWorker(worker, args.text), /подтверждения/);
      assert.equal((await gate(true)).behavior, "allow");
      await jarvisTools(t.js).message_worker.handler(args, {});
      await tick();
      ok("допуск: message_worker ждёт решения, отказ и вызов в обход карточки не начинают ход", () => {
        assert.equal(ws.prompts.length, 2);
        assert.equal(ws.prompts[1], args.text);
      });
      t.control.sendWorker(worker, "Поправка текущего хода");
      await tick();
      assert.equal(ws.prompts.length, 3);
      assert.ok(worker.admissionCheck?.(92));
      assert.equal(worker.admissionCheck?.(89), null);
      await endTurn(ws);
      assert.throws(() => t.control.sendWorker(worker, args.text), /подтверждения/);
      assert.equal((await gate(true)).behavior, "allow");
      t.settings.autonomy = "propose";
      assert.throws(() => t.control.sendWorker(worker, args.text), /условия продолжения/i);
      assert.equal(ws.prompts.length, 3);
    }
    {
      const t = await stand();
      t.load.free = 2;
      t.dispatch("Очередь");
      const worker = t.workers()[0]!;
      assert.equal(worker.status, "queued");
      t.load.pct = 92;
      t.load.free = 48;
      await t.control.machineTick();
      const token = () => t.control.list().find((r) => r.id === worker.id)?.guardWait;
      const stale = token();
      assert.ok(stale);
      t.load.pct = 96;
      assert.throws(() => t.control.startAnyway(worker.id, stale), /Условия запуска/);
      assert.equal(t.xs.sessions.length, 0);
      t.control.startAnyway(worker.id, token());
      await tick();
      ok("допуск: после ожидания памяти новый порог действует, устаревший клик не обходит защиту", () => {
        assert.equal(t.xs.sessions.length, 1);
      });
    }
    {
      const t = await stand();
      t.load.free = 2;
      t.control.quota.set("claude", Date.now() + 3600e3);
      t.dispatch("Сменился список резервов", "tier:mid");
      const w = t.workers()[0]!;
      t.settings.roles.work.fallbacks = [];
      t.load.free = 48;
      await t.control.machineTick();
      ok("допуск: удалённый из настроек резерв не стартует после освобождения памяти", () => {
        assert.equal(w.status, "queued");
        assert.match(t.control.waitWords(w), /резервах/);
        assert.equal(t.xs.sessions.length, 0);
      });
    }
    {
      const t = await stand("cx/cx-mid");
      await endTurn(t.js);
      t.dispatch("Разобрать результат", "gx/gx-mid");
      const ws = t.gs.sessions[0]!;
      init(ws, "worker");
      t.load.pct = 92;
      reply(ws, say("Готов отчёт за день"));
      await endTurn(ws);
      await tick();
      assert.equal(t.js.prompts.length, 1);
      t.control.sendJarvis("Разбери отчёт сейчас");
      await tick();
      ok("допуск: автоматический разбор ждёт при высоком расходе, владелец получает отчёт с одним ходом", () => {
        assert.equal(t.js.prompts.length, 2);
        assert.equal(t.js.prompts[1]?.split("Готов отчёт за день").length, 2);
      });
    }
    {
      const t = await stand("tier:top");
      await endTurn(t.js);
      t.settings.roles.lead.fallbacks = ["tier:mid"];
      t.control.quota.apply("claude", { scope: { own: "Fable" }, rejected: true, untilMs: Date.now() + 3600e3, windows: [] });
      const next = t.control.sendJarvis("После исчерпания отдельной квоты");
      await tick();
      ok("допуск: при отдельной квоте запасная модель той же программы действительно получает ход", () => {
        assert.equal(next.model, "opus");
        assert.equal(t.cs.sessions.at(-1)?.options.model, "opus");
        assert.equal(t.cs.sessions.at(-1)?.options.resume, undefined);
        assert.notEqual(next.id, t.j.id);
        assert.equal(t.js.prompts.length, 1);
      });
    }
    for (const kind of ["retry", "resume", "wrap", "stop", "message"]) {
      const t = await stand();
      t.dispatch("Пауза " + kind, "cx/tier:mid", { role: kind === "wrap" ? "inspect" : "work" });
      const worker = t.workers()[0]!, ws = t.xs.sessions[0]!;
      init(ws, "worker");
      const overload = kind !== "resume" && kind !== "wrap";
      ws.push(overload
        ? { type: "result", subtype: "success", is_error: true, api_error_status: 529, result: "Overloaded", duration_ms: 10, num_turns: 1 }
        : { type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 150 });
      await tick();
      assert.ok(worker.retryPending, "должна начаться пауза " + kind);
      if (kind === "stop") worker.stop();
      else if (kind === "wrap" || kind === "message") t.load.free = 2;
      else t.load.pct = 92;
      if (kind === "message") t.control.sendWorker(worker, "Уточнение до повтора");
      await new Promise((resolve) => setTimeout(resolve, 95));
      ok(`допуск: после паузы (${kind}) новый процесс не обходит остановку, лимит или нехватку памяти`, () => {
        assert.equal(t.xs.sessions.length, 1);
        assert.ok(!worker.retryPending);
        if (kind === "message" || kind === "wrap") assert.equal(worker.status, "queued");
        else if (kind === "stop") assert.equal(worker.status, "stopped");
        else assert.match(worker.turnCut?.why ?? "", kind === "retry" ? /^сервер модели перегружен.*; повтор не начат: Лимит/ : /^исчерпан лимит ходов; продолжение не начато: Лимит/);
      });
      if (kind !== "wrap" && kind !== "message") continue;
      const waits = snap(worker);
      t.load.free = 48;
      await t.control.machineTick();
      await tick();
      ok(`допуск: нехватка памяти после паузы (${kind}) — ожидание в очереди, а не обрыв: память освободилась — ход начался сам`, () => {
        assert.equal(t.xs.sessions.length, 2);
        assert.equal(worker.status, "working");
        assert.equal(worker.turnCut, null);
        const prompt = t.xs.sessions[1]!.prompts.join("\n");
        // сообщение отменяет автоматический ход, а не добавляется к нему
        assert.match(prompt, kind === "message" ? /Уточнение до повтора/ : /Инструменты в этом ходе закрыты/);
        const back = new Control({
          emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
          settings: () => t.settings, query: t.cs.q, persist: false,
        });
        controls.push(back);
        back.restoreAll([waits]);
        assert.equal(back.get(worker.id).restartCut, kind === "message" ? "wait" : "run", "начатый ход после падения ядра — оборванный, новая задача — ждавшая старта");
      });
    }
    // Условия сменились за время хода: начатый ход после паузы идёт сам, новая задача ждёт подтверждения
    const changes: [string, (t: Awaited<ReturnType<typeof stand>>) => void][] = [
      ["уровень допуска вкладки", (t) => void (t.settings.jarvisAccess = "auto")],
      ["автономность", (t) => void (t.settings.autonomy = "inspect")],
      ["список резервов", (t) => void (t.settings.roles.work.fallbacks = [])],
    ];
    for (const [what, change] of changes) for (const begun of [true, false]) {
      const t = await stand();
      if (what === "список резервов") t.control.quota.set("claude", Date.now() + 3600e3);
      if (!begun) t.load.free = 2;
      t.dispatch("Смена условий", what === "список резервов" ? "tier:mid" : "cx/tier:mid");
      const w = t.workers()[0]!;
      if (begun) {
        const ws = t.xs.sessions[0]!;
        init(ws, "worker");
        await tick();
        change(t);
        ws.push({ type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 150 });
        await tick();
        t.load.free = 2;
        await new Promise((resolve) => setTimeout(resolve, 95));
      } else change(t);
      const waited = w.status;
      const before = t.xs.sessions.length;
      t.load.free = 48;
      await t.control.machineTick();
      await tick();
      ok(`допуск: в очереди сменился ${what} — ${begun ? "начатый ход продолжается сам" : "новая задача ждёт подтверждения"}`, () => {
        assert.equal(waited, "queued");
        assert.deepEqual([w.status, t.xs.sessions.length - before], begun ? ["working", 1] : ["queued", 0]);
        if (!begun) assert.match(t.control.waitWords(w), /Изменились условия запуска|резервах/);
      });
    }
    // Ядро остановило исполнителя, а отчёт запросить не вышло: ведущий узнаёт обе причины
    for (const loop of [false, true]) {
      const t = await stand();
      t.dispatch("Остановлен ядром");
      const w = t.workers()[0]!, ws = t.xs.sessions[0]!;
      init(ws, "worker");
      await endTurn(t.js);
      if (loop) (w as unknown as { resumes: number }).resumes = 99;
      else t.settings.autoChainLimit = 0;
      reply(ws, say("Промежуточно"));
      ws.push({ type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 150 });
      await tick();
      t.load.pct = 92;
      await new Promise((resolve) => setTimeout(resolve, 95));
      t.control.sendJarvis("Что там?");
      await tick();
      ok(`допуск: отчёт перед остановкой не запрошен из-за лимита (${loop ? "потолок продолжений" : "автоцепочка выключена"}) — ведущему уходят причина остановки и лимит`, () => {
        const said = t.js.prompts.slice(1).join("\n");
        assert.match(said, loop ? /99 раза подряд без твоего слова; отчёт не запрошен: Лимит/ : /автоцепочка выключена[^\n]*; отчёт не запрошен: Лимит/);
        assert.equal(/не пиши «продолжай» без новой вводной/.test(said), loop);
        assert.equal(/продолжить можно через message_worker/.test(said), !loop);
      });
    }
    // Перезапуск ядра, пока начатый ход ждал памяти, а новая задача — старта
    for (const crash of [true, false]) {
      const t = await stand();
      t.dispatch("Начатая работа");
      const begun = t.workers()[0]!, ws = t.xs.sessions[0]!;
      init(ws, "worker");
      await tick();
      ws.push({ type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 150 });
      await tick();
      t.load.free = 2;
      await new Promise((resolve) => setTimeout(resolve, 95));
      t.dispatch("Новая задача");
      const fresh = t.workers().find((r) => r !== begun)!;
      assert.deepEqual([begun.status, fresh.status, begun.turnHeld, fresh.turnHeld], ["queued", "queued", true, false]);
      if (!crash) t.control.shutdown();
      const back = new Control({
        emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
        settings: () => t.settings, query: t.cs.q, persist: false,
      });
      controls.push(back);
      back.restoreAll([t.j, begun, fresh].map(snap));
      ok(`допуск: ${crash ? "падение" : "выключение"} ядра — ведущему начатый ход назван остановленным посреди работы один раз, ждавшая задача — не стартовавшей`, () => {
        const lines = back.jarvis().carry.filter((x) => x.includes("Ядро перезапускалось"));
        const cut = lines.filter((x) => x.includes("посреди работы")), lost = lines.filter((x) => x.includes("не стартовали"));
        assert.deepEqual([cut.length, lost.length], [1, 1]);
        assert.deepEqual([cut[0]!.includes(begun.id), cut[0]!.includes(fresh.id)], [true, false]);
        assert.deepEqual([lost[0]!.includes(begun.id), lost[0]!.includes(fresh.id)], [false, true]);
      });
    }
    for (const who of ["исполнитель", "ведущий"]) {
      const t = await stand("cx/cx-mid");
      let run = t.j, s = t.js;
      if (who === "исполнитель") {
        t.dispatch("Подтверждённая работа");
        run = t.workers()[0]!;
        s = t.xs.sessions.at(-1)!;
        init(s, "worker");
      }
      await endTurn(s);
      t.load.pct = 92;
      if (who === "исполнитель") t.control.sendWorker(run, "Продолжай, расход вижу", [], [], undefined, "owner");
      else t.control.sendJarvis("Продолжай, расход вижу");
      await tick();
      const before = t.xs.sessions.length;
      s.push({ type: "result", subtype: "success", is_error: true, api_error_status: 529, result: "Overloaded", duration_ms: 10, num_turns: 1 });
      await tick();
      assert.ok(run.retryPending);
      await new Promise((resolve) => setTimeout(resolve, 95));
      ok(`допуск: повтор после перегрузки выше порога — ${who}: решение владельца по этому ходу действует, повтор идёт`, () => {
        assert.equal(t.xs.sessions.length, before + 1);
        assert.equal(run.status, "working");
        assert.equal(run.turnCut, null);
      });
    }
  } finally {
    for (const c of controls) for (const run of c.runs.values()) run.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
