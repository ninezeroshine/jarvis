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
import { emptyServices, endTurn, fakeSettings, init, jarvisTools, multiSdk, ok, picks, reply, say, snap, tick, workSpare } from "./kit.ts";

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
      ...emptyServices, settings: () => settings,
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
        assert.equal(worker.admissionCheck?.(93, true), null, "согласие действует на весь начатый ход");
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
          emit: () => undefined, projects: () => [], ...emptyServices,
          settings: () => t.settings, query: t.cs.q, persist: false,
        });
        controls.push(back);
        back.restoreAll([waits]);
        assert.equal(back.get(worker.id).restartCut, kind === "message" ? "wait" : "run", "начатый ход после падения ядра — оборванный, новая задача — ждавшая старта");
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
        emit: () => undefined, projects: () => [], ...emptyServices,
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
  } finally {
    for (const c of controls) for (const run of c.runs.values()) run.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
