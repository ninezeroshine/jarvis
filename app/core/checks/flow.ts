// Workflow — самый дорогой ход: сценарий сам поднимает агентов. Кому открыт, одно место на весь Jarvis, конец хода раньше
// сценария и остановка вместе с запуском. Программа подменена. Риски — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Run } from "../runner.ts";
import { desk, endTurn, type FakeSession, init, ok, reply, say, tick, until } from "./kit.ts";

export async function flow() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-flow-"));
  const dirs = "abcdefghi".split("").map((n) => ({ id: `doc:${n}`, name: n, path: path.join(root, n), kind: "documents", status: "active" }));
  for (const d of dirs) fs.mkdirSync(d.path);
  const t = desk(root, { projects: () => dirs, bgWaitMs: 60, bgGraceMs: 60_000, flowGraceMs: 60_000 });
  try {
    const c = t.boot();
    const js = await t.talk(c, "Начнём");
    const by = (n: string, role: string, mode = "acceptEdits") => t.work(c, `Задача-${n}`, { projectId: `doc:${n}`, role, mode });
    const live = (s: FakeSession, on: boolean) => s.push({ type: "system", subtype: "background_tasks_changed", tasks: on ? [{ task_id: "wf", run_id: "wr", task_type: "local_workflow", description: "Разобрать папку" }] : [] });
    /** Ход запустил сценарий и кончился раньше него: так ведёт себя программа. */
    const launch = async (s: FakeSession) => {
      reply(s, { type: "tool_use", id: "u-wf", name: "Workflow", input: { script: "export const meta = {}" } });
      s.push({ type: "system", tool_use_id: "u-wf", subtype: "task_started", task_id: "wf", task_type: "local_workflow", description: "Разобрать папку", workflow_name: "razbor", prompt: "" });
      live(s, true);
      s.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u-wf", content: "launched" }] }, tool_use_result: { status: "async_launched" } });
      reply(s, say("Запустил, жду."));
      await endTurn(s);
    };
    const gate = async (s: FakeSession, id: string, agent_id?: string) =>
      (await s.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Workflow", tool_input: {}, tool_use_id: id, ...(agent_id ? { agent_id } : {}) }, id, { signal: new AbortController().signal })).hookSpecificOutput?.permissionDecision;

    const closed: string[] = [];
    for (const [n, role] of [["a", "inspect"], ["b", "plan"], ["c", "review"]] as const) {
      const w = await by(n, role, "default");
      if (w.s.options.disallowedTools?.includes("Workflow")) closed.push(role);
      w.r.stop();
    }
    const one = await by("d", "work"), two = await by("e", "work");
    const first = await gate(one.s, "u-wf");
    const others = [await gate(two.s, "u-2"), await gate(one.s, "u-3"), await gate(one.s, "u-4", "agent-1")];
    ok("Workflow: разведке, плану и приёмке закрыт; во всём Jarvis идёт один — второй запуск, второй вызов и вложенный получают отказ", () => {
      assert.deepEqual(closed, ["inspect", "plan", "review"]);
      assert.ok(!js.options.tools.includes("Workflow") && !one.s.options.disallowedTools?.includes("Workflow"));
      assert.notEqual(first, "deny");
      assert.deepEqual(others, ["deny", "deny", "deny"]);
    });

    await launch(one.s);
    await new Promise((r) => setTimeout(r, 120)); // дольше потолка ожидания обычной фоновой команды
    const held = [one.r.status, js.prompts.length, c.flows.holder?.task];
    live(one.s, false);
    one.s.push({ type: "system", subtype: "task_notification", task_id: "wf", tool_use_id: "u-wf", run_id: "wr", status: "completed", summary: "готово" });
    reply(one.s, say("РАЗОБРАЛ-ШЕСТЬ-ФАЙЛОВ"));
    one.s.push({ type: "result", subtype: "success", duration_ms: 10, num_turns: 1, origin: { kind: "task-notification", runId: "wr" } });
    await until(() => js.prompts.length > 1);
    const freed = [c.flows.holder, await gate(two.s, "u-5")];
    ok("ход кончился раньше Workflow: Джарвис не получает промежуточного отчёта, итог приходит один раз, место освобождается", () => {
      assert.deepEqual(held, ["working", 1, "wf"]);
      assert.match(js.prompts[1]!, /РАЗОБРАЛ-ШЕСТЬ-ФАЙЛОВ/);
      assert.equal(js.prompts.length, 2);
      assert.equal(freed[0], null);
      assert.notEqual(freed[1], "deny");
    });
    reply(js, say("Понял."));
    await endTurn(js);

    // Остановки: «Прервать», «Остановить», мягкая пауза, падение процесса
    const stops: Record<string, [string[], (r: Run, s: FakeSession) => unknown]> = {
      "Прервать": [["wf"], (r) => r.interrupt()],
      "Остановить": [["interrupt"], (r) => c.stopRun(r.id)],
      "пауза": [["wf"], (r) => c.softStop(r, { kind: "lead", who: "Джарвис" })],
      "падение": [[], (_r, s) => s.push({ crash: "процесс упал" })],
    };
    two.r.stop();
    const got: Record<string, unknown> = {};
    const told: Record<string, string> = {};
    for (const [i, [name, [, stop]]] of Object.entries(stops).entries()) {
      const w = await by("fghi"[i]!, "work");
      await launch(w.s);
      const busy = c.flows.holder?.runId === w.r.id;
      await stop(w.r, w.s);
      await tick();
      got[name] = [busy, [...w.s.halted]];
      if (name === "Прервать") {
        const n = t.sessions.length;
        c.sendRun(w.r.id, "Дальше");
        await until(() => t.sessions.length > n);
        init(t.sessions.at(-1)!, "s-next");
        await tick();
        told[name] = t.sessions.at(-1)!.prompts.join("\n");
      }
      c.stopRun(w.r.id);
      await until(() => c.flows.holder === null);
      told[`место: ${name}`] = String(c.flows.holder);
    }
    ok("Workflow не переживает свой запуск: «Прервать», «Остановить» и пауза снимают сценарий, место свободно, модель узнаёт об обрыве", () => {
      assert.deepEqual(got, Object.fromEntries(Object.entries(stops).map(([k, [halted]]) => [k, [true, halted]])));
      assert.match(told["Прервать"]!, /Workflow «Разобрать папку»[\s\S]*Дальше/);
      for (const k of Object.keys(stops)) assert.equal(told[`место: ${k}`], "null", k);
    });
  } finally {
    await t.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
