// Траты и публикация в обход запуска: служебный вызов модели (сводки, замер подписки), действия Claude Code на claude.ai и его
// собственные таймеры, уровень «Подумать глубже» на один ход. Программы подменены. Риски — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Access, NORMAL_DEFAULT } from "../access.ts";
import { DEPLOY_RULE } from "../commands.ts";
import { claude } from "../engines/claude.ts";
import { decide, type PolicyFacts, preGate } from "../policy.ts";
import { fakeCodex } from "./codex-run.ts";
import { fakeAgy } from "./gemini.ts";
import { desk, endTurn, multiSdk, ok, picks, tick, until } from "./kit.ts";

const SCHEMA = { type: "object", properties: { now: { type: "string" } }, required: ["now"] };

export async function calls() {
  cloud();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calls-")));
  for (const d of ["cx", "gm"]) fs.mkdirSync(path.join(root, d));
  try {
    await service(root);
    await deeper(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Artifact, облачные агенты и таймеры Claude Code: правила одобрения программы их не видят, держит только политика ядра. */
function cloud() {
  const facts = (over: Partial<PolicyFacts> = {}): PolicyFacts => ({
    kind: "worker", role: "work", mode: "auto", cwd: os.tmpdir(), access: "normal", normal: NORMAL_DEFAULT, planAuto: false, runGrants: true, ownerServer: true, ownerWake: true, grants: [], browser: () => ({ kind: "free" }), ...over,
  });
  const change: [string, object][] = [
    ["Artifact", { file_path: "a.html" }], ["Artifact", { action: "publish" }], ["ArtifactData", { action: "нового слова ядро не знает" }], ["RemoteTrigger", { action: "create" }], ["RemoteTrigger", { action: "run" }],
    ["Projects", { method: "project_write" }], ["SendToProject", { project_name: "x" }], ["SavePlugin", { path: "x" }],
  ];
  const read: [string, object][] = [["Artifact", { action: "list" }], ["RemoteTrigger", { action: "get_run_log" }], ["Projects", { method: "project_read" }]];
  ok("публикация на claude.ai и облачный агент — только карточкой владельца, субагенту отказ, чтение свободно; свои таймеры и пуши программы закрыты на любом уровне допуска", () => {
    for (const [name, input] of change)
      for (const access of ["normal", "auto"] as Access[]) {
        const call = { name, input: { ...input } }, v = decide(call, facts({ access }));
        assert.ok(v.do === "card" && v.rule === DEPLOY_RULE && !v.grant, `${name} ${access}`);
        assert.deepEqual([preGate(call, facts({ access }), false)?.decision, preGate(call, facts({ access }), true)?.decision], ["ask", "deny"], name);
      }
    for (const [name, input] of read) {
      const v = decide({ name, input: { ...input } }, facts({ mode: "default" }));
      assert.ok(v.do === "answer" && v.result.behavior === "allow", name);
    }
    for (const [name, input] of [["CronCreate", { cron: "* * * * *" }], ["ScheduleWakeup", { delaySeconds: 60 }], ["PushNotification", { message: "x" }]] as const)
      for (const access of ["normal", "auto", "turbo"] as Access[]) {
        const v = decide({ name, input: { ...input } }, facts({ access }));
        assert.ok(v.do === "answer" && v.result.behavior === "deny", `${name} ${access}`);
        assert.equal(preGate({ name, input: { ...input } }, facts({ access }), false)?.decision, "deny", name);
      }
  });
}

/** Служебный вызов: без инструментов и платного ключа, любой сбой — ошибка, процесс снят при каждом исходе. */
async function service(root: string) {
  const ask = (eng: { ask?: (o: any) => Promise<unknown> }, model: string, signal = new AbortController().signal, cwd = root) =>
    eng.ask!({ model, effort: "low", system: "Ты пишешь сводку.", prompt: "Проект", schema: SCHEMA, cwd, signal }).then((v) => v, (e: Error) => e.message);
  const late = new AbortController();
  late.abort(new Error("срок вышел"));

  let script: unknown[] = [];
  const seen: { options: any; closed: number }[] = [];
  const cl = claude({
    query: ((p: any) => {
      const call = { options: p.options, closed: 0 };
      seen.push(call);
      return Object.assign((async function* () { yield* script; })(), { close: () => void call.closed++ });
    }) as never,
  });
  const init = { type: "system", subtype: "init", apiKeySource: "none" }, done = { type: "result", subtype: "success", is_error: false, structured_output: { now: "ок" } };
  const says = (...content: unknown[]) => ({ type: "assistant", message: { content } });
  const claudeGot: unknown[] = [];
  for (const s of [[init, done], [init, says({ type: "tool_use", id: "t", name: "Bash", input: {} }), done], [{ ...init, apiKeySource: "ANTHROPIC_API_KEY" }, done], [init, { type: "result", subtype: "error_max_turns", is_error: true }], [init]]) {
    script = s;
    claudeGot.push(await ask(cl, "haiku"));
  }
  claudeGot.push(await ask(cl, "haiku", late.signal));

  const cx = fakeCodex(path.join(root, "cx"));
  const finish = (text: string) => (p: any, id: string) => (cx.T(p, id).item(cx.said("m", text)), cx.T(p, id).done("completed"));
  const codexGot: unknown[] = [];
  const signed = cx.world.account;
  for (const [turn, account] of [
    [finish('{"now":"ок"}'), signed], [(p: any, id: string) => (cx.T(p, id).item({ type: "commandExecution", id: "c", command: "dir" }), finish('{"now":"мимо"}')(p, id)), signed],
    [(p: any, id: string) => (p.ask("q1", "item/fileChange/requestApproval", { threadId: "th-1", turnId: id, itemId: "x" }), finish('{"now":"мимо"}')(p, id)), signed], [finish("не знаю"), signed], [finish('{"now":"мимо"}'), { type: "apiKey" }],
  ] as [any, unknown][]) {
    cx.world.onTurn = turn;
    cx.world.account = account;
    codexGot.push(await ask(cx.eng, "gpt-6.2-sol"));
  }
  codexGot.push(await ask(cx.eng, "gpt-6.2-sol", late.signal));

  const gm = fakeAgy(path.join(root, "gm"));
  const geminiGot: unknown[] = [];
  const talk = (p: any, text: string) => p.update({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text } });
  for (const [act, tier] of [
    [(p: any) => (talk(p, '{"now":"ок"}'), p.end()), "Google AI Pro"], [(p: any) => (p.update(gm.call("c", "search_web", { query: "x" })), talk(p, '{"now":"мимо"}'), p.end()), "Google AI Pro"],
    [(p: any) => (talk(p, '{"now":"мимо"}'), p.end()), null],
  ] as [any, string | null][]) {
    const n = gm.procs.length;
    gm.world.tier = tier;
    const answer = ask(gm.eng, "gemini-4-neon", undefined, gm.proj);
    let over = false;
    void answer.then(() => (over = true));
    await until(() => over || gm.procs[n]?.prompts.length > 0);
    if (!over) act(gm.procs[n]);
    geminiGot.push(await answer);
  }
  await tick();
  ok("служебный вызов любой программы: ответ по схеме; инструмент, встречный запрос, платный ключ, мусор и обрыв — ошибка вместо ответа; процесс снят всегда, отменённый не поднят", () => {
    const like = (got: unknown[], want: (object | RegExp)[]) => want.forEach((w, i) => (w instanceof RegExp ? assert.match(String(got[i]), w) : assert.deepEqual(got[i], w)));
    like(claudeGot, [{ now: "ок" }, /инструмент Bash/, /ключ API/, /не вернула ответ/, /оборвался/, /срок вышел/]);
    assert.ok(seen.length === 5 && seen.every((c) => c.closed === 1));
    const o = seen[0]!.options;
    assert.deepEqual([o.tools, o.skills, o.mcpServers, o.settingSources, o.persistSession, Object.keys(o.env).filter((k) => /^(ANTHROPIC_|JARVIS_)/.test(k))], [[], [], {}, [], false, []]);
    like(codexGot, [{ now: "ок" }, /вызвать инструмент/, /вызвать инструмент/, /./, /не через ChatGPT/, /срок вышел/]);
    assert.ok(typeof codexGot[3] === "string");
    assert.deepEqual([cx.procs.length, cx.procs.every((p) => cx.killed.includes(p.child.pid)), cx.sent(cx.procs[4]!, "turn/start").length], [5, true, 0]);
    const start = cx.sent(cx.procs[0]!, "thread/start")[0].params;
    assert.deepEqual([start.ephemeral, start.sandbox, start.approvalPolicy], [true, "read-only", "untrusted"]);
    like(geminiGot, [{ now: "ок" }, /вызвать инструмент/, /Antigravity/]);
    assert.ok(gm.procs.every((p) => gm.killed.includes(p.child.pid)));
  });
}

/** «Подумать глубже»: дорогой уровень живёт один ход, чем бы тот ни кончился; отказ программы оставляет текст владельцу. */
async function deeper(root: string) {
  const sdk = multiSdk();
  const dial = { log: [] as string[], deny: false, stuck: false };
  const eng = claude({
    query: ((p: any) => {
      let level = p.options.effort ?? "medium";
      const prompt = (async function* () {
        for await (const m of p.prompt) {
          dial.log.push(`ход ${level}`);
          yield m;
        }
      })();
      return Object.assign(sdk.q({ ...p, prompt }), {
        supportedModels: async () => [{ value: "opus", displayName: "Opus", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }],
        applyFlagSettings: async (x: { effortLevel: string | null }) => {
          if (dial.deny) throw new Error("не могу");
          if (!dial.stuck) level = x.effortLevel ?? "high";
        },
        getSettings: async () => ({ applied: { effort: level } }),
      });
    }) as never,
  });
  const t = desk(root, { engines: [eng], query: sdk.q });
  t.settings.roles = picks({ lead: { model: "opus" }, work: { model: "opus" } });
  try {
    const c = t.boot();
    await c.models(true);
    const r = c.startWorker({ projectId: "doc:p", task: "Проверь сборку", model: "opus", mode: "acceptEdits", role: "work" } as any);
    const last = () => sdk.sessions.at(-1)!;
    await until(() => last()?.prompts.length > 0);
    last().push({ type: "system", subtype: "init", session_id: "w", apiKeySource: "none" });
    await tick();
    await endTurn(last());
    const got: Record<string, unknown> = {};
    const usual = dial.log.at(-1);
    const deep = (text: string) => c.sendRunTurn(r.id, text, undefined, { effort: "max" } as any).then(() => "", (e: Error) => e.message);
    /** Глубокий ход, его конец и следующий обычный: на каких уровнях они начались. */
    for (const [name, end] of Object.entries({
      "итог": () => endTurn(last()),
      "Прервать": async () => (await r.interrupt(), last().push({ type: "result", subtype: "error_during_execution", duration_ms: 1, num_turns: 1 })),
      "предел шагов": async () => last().push({ type: "result", subtype: "error_max_turns", duration_ms: 1, num_turns: 5 }),
      "падение": async () => last().push({ crash: "процесс упал" }),
    })) {
      dial.log.length = 0;
      await deep(`Глубже ${name}`);
      await until(() => dial.log.length > 0);
      await tick();
      await end();
      await until(() => !r.isActive);
      const n = dial.log.length;
      c.sendRun(r.id, `Обычный ${name}`);
      await until(() => dial.log.length > n);
      got[name] = [dial.log[0], dial.log.at(-1)];
      last().push({ type: "system", subtype: "init", session_id: "w", apiKeySource: "none" });
      await tick();
      await endTurn(last());
      await until(() => !r.isActive);
    }
    const n = dial.log.length;
    const refused: string[] = [];
    for (const k of ["deny", "stuck"] as const) {
      dial[k] = true;
      refused.push(await deep(`Не уйдёт ${k}`));
      dial[k] = false;
    }
    ok("«Подумать глубже» держится один ход при любом его конце; программа отказала или промолчала о смене — сообщение не ушло, причина владельцу", () => {
      assert.deepEqual(got, Object.fromEntries(["итог", "Прервать", "предел шагов", "падение"].map((k) => [k, ["ход max", usual]])));
      assert.ok(refused.every(Boolean), JSON.stringify(refused));
      assert.deepEqual([dial.log.length, r.items.some((x) => x.k === "user" && x.text.includes("Не уйдёт"))], [n, false]);
    });
  } finally {
    await t.stop();
  }
}
