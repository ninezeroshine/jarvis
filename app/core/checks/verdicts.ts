// Приёмка второй программой по клику владельца: стоит лимита, а её слово решает, вливать ли работу. Модели подменены.
// Риски — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Changes } from "../changes.ts";
import { ChangesDesk } from "../changes-desk.ts";
import type { Control } from "../control.ts";
import { crossReview, returnFindings, verdict } from "../cross-review.ts";
import { claude } from "../engines/claude.ts";
import type { Engine } from "../engines/types.ts";
import { desk, endTurn, multiSdk, ok, reply, say, tick, until } from "./kit.ts";

export async function verdicts() {
  ok("вердикт приёмки читается только из первой строки и целиком: «вливать нельзя» и сомнения — не согласие", () => {
    for (const [said, want] of [["**Вливать**\nвсё хорошо", "вливать"], ["После правок:\n1", "после правок"], ["нельзя.", "нельзя"], ["Вливать нельзя", null], ["Не вливать", null], ["Не знаю, можно ли\nвливать", null], ["", null]] as const) assert.equal(verdict(said), want, said);
  });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-verdicts-")));
  const main = multiSdk(), second = multiSdk();
  const world = { auth: "" };
  const codex: Engine = {
    id: "codex", title: "GPT", account: "GPT", query: second.q, efforts: () => [], available: async () => ({ ok: true }),
    traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: false, worker: true, ownerMcp: false, projectRules: false },
    resolve: (n) => (n === "gpt" ? n : null), tierModel: () => "gpt", tierOf: () => "top", models: async () => [{ id: "gpt", title: "GPT", hint: "", efforts: [] }],
    status: async () => ({ account: "x", ...(world.auth ? { auth: world.auth } : {}) }) as any,
  };
  const t = desk(root, { query: main.q, engines: [claude({ query: main.q }), codex] });
  t.settings.engines = { codex: { on: true } };
  try {
    let c = t.boot();
    await c.models();
    const journal = new Changes(path.join(root, "journal"));
    const changes = () => new ChangesDesk({ changes: journal, get: (id) => c.get(id), runs: () => c.runs.values() });
    const start = (id: string) => crossReview(c as Control, changes(), run(), id, true).then((v: any) => v.runId as string, (e: { code?: number; message: string }) => `${e.code} ${e.message}`);
    const r = c.startWorker({ projectId: "doc:p", task: "Добавь кнопку", model: "claude-opus-5-5", mode: "acceptEdits", role: "work" } as any);
    const run = () => c.get(r.id);
    await until(() => main.sessions.at(-1)?.prompts.length === 1);
    const s = main.sessions.at(-1)!;
    s.push({ type: "system", subtype: "init", session_id: "author", apiKeySource: "none" });
    const file = path.join(t.proj, "button.ts");
    const write = async (id: string, body: string) => {
      reply(s, { type: "tool_use", id, name: "Write", input: { file_path: file, content: body } });
      await tick();
      fs.writeFileSync(file, body);
      s.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
      await tick();
    };
    await write("w1", "первая");
    reply(s, say("Сделал кнопку"));
    await endTurn(s);
    const id = r.view().outcome!.id;

    world.auth = "Войди";
    const signedOut = await start(id);
    world.auth = "";
    const real = c.topProblem;
    c.topProblem = () => "Лимит исчерпан";
    const spent = await start(id);
    c.topProblem = real;
    const foreign = await start("чужой-итог");
    const quiet = second.sessions.length;
    const both = await Promise.all([start(id), start(id)]);
    await until(() => second.sessions.at(-1)?.prompts.length === 1);
    const judge = second.sessions.at(-1)!, check = c.get(both.find((x) => c.runs.has(x))!);
    judge.push({ type: "system", subtype: "init", session_id: "judge", apiKeySource: "none" });
    reply(judge, say("нельзя\nbutton.ts:1 — НАХОДКА-ПРИЁМКИ"));
    await endTurn(judge);
    ok("приёмка: без входа, без лимита и по чужому итогу не начинается и чужой моделью не подменяется; двойной клик — один запуск, и он только читает", () => {
      assert.match(signedOut, /^409 Войди/);
      assert.match(spent, /^409 Лимит/);
      assert.match(foreign, /^409/);
      assert.equal(quiet, 0);
      assert.deepEqual([both.filter((x) => x.startsWith("409")).length, second.sessions.length, check.rights], [1, 1, "inspect"]);
      assert.match(judge.prompts[0]!, /Добавь кнопку[\s\S]*Сделал кнопку[\s\S]*button\.ts/);
    });

    c = t.again(c);
    await c.models();
    const again = await start(id);
    const seen = (await crossReview(c, changes(), run(), id)) as any;
    const n = main.sessions.length;
    const back = () => { try { returnFindings(c, run(), id, check.id, seen.review.revision); return ""; } catch (e) { return (e as Error).message; } };
    const task = (run() as any).taskState;
    task.version++; // владелец уточнил задачу после приёмки
    const stale = back();
    task.version--;
    const first = back(), twice = back();
    await until(() => main.sessions.length > n && main.sessions.at(-1)!.prompts.length > 0);
    ok("после перезапуска вердикт на месте и платная приёмка не повторяется; находки уходят автору один раз и только пока задача и файлы те же", () => {
      assert.match(again, /^409/);
      assert.deepEqual([seen.review.verdict, second.sessions.length], ["нельзя", 1]);
      assert.match(stale, /изменились/);
      assert.equal(first, "");
      assert.ok(twice);
      assert.match(main.sessions.at(-1)!.prompts[0]!, /НАХОДКА-ПРИЁМКИ/);
      assert.equal(main.sessions.at(-1)!.options.resume, "author");
    });
  } finally {
    await t.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
