// Исполнитель на Gemini (движок Antigravity): подменённый процесс agy говорит по ACP, настоящая программа не запускается,
// модель не вызывается. Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { antigravity } from "../engines/antigravity/index.ts";
import { isQuiet } from "../engines/antigravity/translate.ts";
import { declareCoreTools } from "../engines/coretools.ts";
import { cliEnv } from "../env.ts";
import { Run } from "../runner.ts";
import { bridgeAsk, engineInbox, ok, tick, until, watchEngine } from "./kit.ts";

/**
 * Подменённая программа agy и движок поверх неё. world.hold — методы, на которые программа молчит, пока их не отпустят;
 * world.slow — ответ на разрешение она учитывает позже, чем читает следующее сообщение (запись 59b75de1).
 */
export function fakeAgy(root: string) {
  const bin = path.join(root, "bin"), dir = path.join(root, "home", ".jarvis", "engines", "antigravity"), tmp = path.join(root, "tmp"), proj = path.join(root, "proj");
  for (const d of [bin, tmp, proj]) fs.mkdirSync(d, { recursive: true });
  for (const name of ["agy", "agy.cmd"]) fs.writeFileSync(path.join(bin, name), "");
  const env = cliEnv({ PATH: bin, PATHEXT: ".EXE;.CMD", USERPROFILE: path.join(root, "home"), TEMP: tmp, GEMINI_API_KEY: "sk-fake-1", JARVIS_PORT: "1" });
  const world = { tier: "Google AI Pro" as string | null, mark: true, oneShot: "", hold: new Set<string>(), slow: false };
  const procs: any[] = [];
  const killed: number[] = [];
  const spawn = (line: string, opts: any) => {
    const child: any = Object.assign(new EventEmitter(), { pid: 5000 + procs.length, stdout: new EventEmitter(), stderr: new EventEmitter() });
    const say = (o: object) => child.stdout.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`));
    // waits — запросы разрешения без ответа, refused — сообщения, которые программа из-за них не взяла
    const proc: any = { opts, child, sent: [], prompts: [], answers: new Map(), waits: new Set(), refused: [], sid: `sid-${procs.length}` };
    const reply = (id: number, body: object) => {
      const prompt = proc.prompts.find((x: any) => x.id === id);
      if (prompt) prompt.done = true;
      say({ id, ...body });
    };
    proc.update = (update: unknown) => say({ method: "session/update", params: { sessionId: proc.sid, update } });
    proc.ask = (toolCall: unknown, id: string) => {
      proc.waits.add(id);
      say({ id, method: "session/request_permission", params: { sessionId: proc.sid, toolCall, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    };
    proc.fail = (message: string) => reply(proc.prompts.at(-1).id, { error: { code: -32000, message } });
    proc.end = (stopReason = "end_turn", id = proc.prompts.at(-1).id) => reply(id, { result: { stopReason, usage: { outputTokens: 7, thoughtTokens: 3 } } });
    const prompted = (m: any) => {
      const text = m.params.prompt.map((b: any) => b.text ?? "").join("\n");
      // Слова программы из сохранённых запусков 59b75de1, 99d54756 и ff8ef13a: прежний запрос при этом идёт дальше
      if (proc.waits.size) {
        proc.refused.push(text);
        return say({ id: m.id, error: { code: -32603, message: `Can't add this prompt to session ${proc.sid}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again` } });
      }
      // Взятое сообщение вытесняет прежнее: тому сразу приходит end_turn без текста
      const was = proc.prompts.at(-1);
      proc.prompts.push({ id: m.id, text });
      if (was && !was.done) reply(was.id, { result: { stopReason: "end_turn" } });
    };
    const handle = (m: any) => {
      proc.sent.push(m);
      if (world.hold.has(m.method)) return void (proc.release = () => (world.hold.delete(m.method), handle(m)));
      if (m.method === "initialize") say({ id: m.id, result: { protocolVersion: 1, agentInfo: { version: "1.6.4" } } });
      else if (m.method === "session/new" || m.method === "session/resume") {
        proc.sid = m.params.sessionId ?? proc.sid;
        const configOptions = [{ id: "model", options: [{ value: "gemini-4-neon", name: "Neon" }] }, { id: "thought_level", options: [{ value: "high" }] }];
        say({ id: m.id, result: { sessionId: proc.sid, configOptions, ...(world.tier ? { _meta: { antigravity: { tier: { name: world.tier } } } } : {}) } });
      } else if (m.method === "session/set_config_option") say({ id: m.id, result: {} });
      else if (m.method === "session/prompt") prompted(m);
      else if (!m.method && m.id !== undefined) {
        proc.answers.set(m.id, m.result?.outcome?.optionId ?? m.result?.outcome?.outcome);
        if (world.slow) setImmediate(() => proc.waits.delete(m.id));
        else proc.waits.delete(m.id);
      }
    };
    child.stdin = {
      on: () => undefined,
      write: (s: string) => s.split("\n").filter(Boolean).forEach((l) => handle(JSON.parse(l))),
      end: () => void (line.includes(" acp ") || setTimeout(() => (child.stdout.emit("data", Buffer.from(world.oneShot)), child.emit("close", 0)), 1)),
    };
    if (line.includes(" acp ")) {
      // Так хук SessionStart программы отмечает, что файл хуков движка загружен
      if (world.mark) fs.writeFileSync(path.join(dir, "session.mark"), "x");
      procs.push(proc);
    }
    return child;
  };
  const killTree = (pid: number) => {
    killed.push(pid);
    setTimeout(() => procs.find((x) => x.child.pid === pid)?.child.emit("close", null), 0);
  };
  const eng = antigravity({ spawn: spawn as any, killTree, env: () => env, dir: () => dir, tmp: () => tmp, cancelWaitMs: 40 });
  const P = (p: string) => path.join(proj, p);
  const call = (id: string, name: string, rawInput: unknown, status = "pending") => ({ sessionUpdate: "tool_call_update", toolCallId: id, name, status, rawInput });
  /** Сессия движка с первым сообщением; first — дождаться хода у программы («held» — её молчания на world.hold). */
  const open = async (over: Record<string, unknown> = {}, first: boolean | "held" = true, uuid?: string) => {
    const inbox = engineInbox();
    const asked: string[] = [];
    const n = procs.length;
    const s = eng.query({
      prompt: inbox.it as any,
      options: { cwd: proj, model: "gemini-4-neon", effort: "low", permissionMode: "auto", maxTurns: 150, canUseTool: async (name: string, input: any) => (asked.push(name), input.title === "нельзя" ? { behavior: "deny", message: "нельзя по политике" } : { behavior: "allow", updatedInput: input }), ...over } as any,
    });
    const seen = watchEngine(s);
    inbox.push("Сделай", uuid);
    await until(() => (first === "held" ? !!procs[n]?.release : first ? procs[n]?.prompts.length > 0 : seen.got.length > 0));
    return { s, inbox, asked, p: procs[n], ...seen };
  };
  return { proj, dir, world, procs, killed, eng, P, call, open };
}

/**
 * Пока на запрос разрешения нет ответа, программа новое сообщение не берёт; до 28.12.2026 такой отказ рвал весь ход.
 * Расклады — из сохранённых запусков: ff8ef13a (шаги по одному), 99d54756 (подсказка обогнала ответы на пачку чтений),
 * 59b75de1 (все ответы ушли раньше, а программа их ещё не учла). Предел 8 шагов: подсказка ядра — с третьего.
 */
async function heldPrompts({ proj, world, procs, eng, P, call }: ReturnType<typeof fakeAgy>) {
  const file = { Path: P("notes.txt") };
  const begin = async () => {
    const run = new Run(
      { kind: "worker", title: "Чтение на Neon", cwd: proj, projectId: "doc:x", parentRunId: null, role: null, model: "gemini-4-neon", effort: "low", mode: "auto", maxTurns: 8, options: {} } as any,
      { query: eng.query, emit: () => undefined, onQuota: () => undefined } as any,
    );
    const n = procs.length;
    run.send("owner", "Прочитай заметки");
    await until(() => procs[n]?.prompts.length > 0);
    return { run, p: procs[n] };
  };
  const ask = (p: any, ...list: string[]) => list.forEach((id) => p.ask(call(id, "read_file", file), id));
  const did = (p: any, ...list: string[]) => list.forEach((id) => p.update(call(id, "read_file", file, "completed")));
  const answered = (p: any, ...list: string[]) => until(() => list.every((id) => p.answers.has(id)));
  const read = async (p: any, ...list: string[]) => (ask(p, ...list), await answered(p, ...list));
  const push = async (run: Run, p: any) => {
    p.ask(call("push", "run_command", { CommandLine: "git push origin main" }), "push");
    await until(() => run.items.some((x) => x.k === "permission"));
    return run.items.find((x) => x.k === "permission")!.id;
  };
  const finish = async (run: Run, p: any) => {
    await tick();
    p.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Готово." } });
    p.end();
    await until(() => run.status !== "working");
  };
  const broken = (run: Run) => run.items.some((x) => x.k === "note" && /Ход оборван/.test(x.text));
  /** Сколько раз слова дошли до модели, сколько раз программа их отклонила, оборван ли ход. */
  const told = (run: Run, ps: any[], words: RegExp) => [ps.flatMap((p) => p.prompts).filter((x) => words.test(x.text)).length, ps.flatMap((p) => p.refused).filter((x) => words.test(x)).length, broken(run)];
  const HINT = /Ядро Jarvis: в этом ходе сделано/;
  const seen: Record<string, unknown> = {};

  const one = await begin();
  await read(one.p, "r1");
  did(one.p, "r1");
  await read(one.p, "r2");
  did(one.p, "r2");
  await read(one.p, "r3");
  did(one.p, "r3");
  await read(one.p, "r4");
  did(one.p, "r4");
  await finish(one.run, one.p);
  seen["ff8ef13a"] = told(one.run, [one.p], HINT);

  for (const [id, slow] of [["99d54756", false], ["59b75de1", true]] as const) {
    const many = await begin();
    await read(many.p, "r1", "r2", "r3");
    world.slow = slow;
    ask(many.p, "r4", "r5", "r6");
    did(many.p, "r1", "r2", "r3");
    await answered(many.p, "r4", "r5", "r6");
    await tick();
    world.slow = false;
    did(many.p, "r4", "r5", "r6");
    await finish(many.run, many.p);
    seen[id] = told(many.run, [many.p], HINT);
  }

  // Программа уже спросила разрешения, а ядро этого ещё не прочитало: порядком на стороне ядра такое не закрыть
  const race = await begin();
  await read(race.p, "r1", "r2", "r3");
  race.p.waits.add("r4");
  did(race.p, "r1");
  await tick();
  await read(race.p, "r4");
  did(race.p, "r2", "r3", "r4");
  await finish(race.run, race.p);
  seen["запрос в пути"] = told(race.run, [race.p], HINT);

  const owner = await begin();
  const card = await push(owner.run, owner.p);
  owner.run.send("owner", "Посмотри ещё README");
  await tick();
  const early = owner.p.prompts.length;
  owner.run.decide(card, { kind: "permission", allow: true });
  await answered(owner.p, "push");
  owner.p.update(call("push", "run_command", { CommandLine: "git push origin main" }, "completed"));
  await finish(owner.run, owner.p);
  seen["владелец при карточке"] = told(owner.run, [owner.p], /Посмотри ещё README/);

  // Подсказку отклонили, а ход тут же кончился сам: лишнего хода ради неё нет, она уходит со следующим сообщением
  const ended = await begin();
  await read(ended.p, "r1", "r2", "r3");
  ended.p.waits.add("r4");
  did(ended.p, "r1", "r2", "r3");
  await finish(ended.run, ended.p);
  const alone = ended.p.prompts.length;
  ended.p.waits.clear();
  ended.run.send("owner", "Дальше");
  await until(() => ended.p.prompts.length > alone);
  await finish(ended.run, ended.p);
  seen["ход кончился"] = told(ended.run, [ended.p], HINT);

  const halted = await begin();
  await read(halted.p, "r1", "r2", "r3");
  await push(halted.run, halted.p);
  did(halted.p, "r1", "r2", "r3");
  await until(() => halted.run.items.some((x) => x.k === "note" && /ядро подсказало/.test(x.text)));
  await tick();
  halted.run.stop();
  const n = procs.length;
  halted.run.send("owner", "Продолжай");
  await until(() => procs[n]?.prompts.length > 0);
  await finish(halted.run, procs[n]);
  seen["остановили"] = told(halted.run, [halted.p, procs[n]], HINT);

  ok("Gemini: пока программа ждёт ответа на разрешение, подсказка ядра и сообщение владельца придержаны — ход цел, слова доходят один раз, конец хода и остановка их не теряют", () => {
    assert.deepEqual(seen, {
      ff8ef13a: [1, 0, false], "99d54756": [1, 0, false], "59b75de1": [1, 1, false], "запрос в пути": [1, 1, false],
      "владелец при карточке": [1, 0, false], "ход кончился": [1, 1, false], "остановили": [1, 0, false],
    });
    assert.deepEqual([early, alone], [1, 1]);
    for (const text of [ended.p.prompts.at(-1).text, procs[n].prompts[0].text]) assert.match(text, /Подсказка ядра к прошлому ходу/);
  });
  for (const x of [one, race, owner, ended, halted]) x.run.stop();
}

export async function gemini() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-gemini-"));
  const fake = fakeAgy(root);
  const { proj, dir, world, procs, killed, eng, P, call, open } = fake;
  try {
    // ---------- через Run: ход, карточка, остановка ----------
    const run = new Run(
      { kind: "worker", title: "Задача на Neon", cwd: proj, projectId: "doc:x", parentRunId: null, role: null, model: "gemini-4-neon", effort: "low", mode: "auto", maxTurns: 150, options: {} } as any,
      { query: eng.query, emit: () => undefined, onQuota: () => undefined } as any,
    );
    const cards = () => run.items.filter((x) => x.k === "permission") as any[];
    fs.writeFileSync(P("notes.txt"), "строка\n");
    run.send("owner", "Выложи и прочитай заметки");
    await until(() => procs[0]?.prompts.length > 0);
    const p = procs[0];
    const click = async (id: string, allow: boolean) => {
      const n = cards().length;
      p.ask(call(id, "run_command", { CommandLine: "git push origin main" }), id);
      await until(() => cards().length > n);
      run.decide(cards()[n].id, { kind: "permission", allow });
      await until(() => p.answers.has(id));
      p.update(call(id, "run_command", { CommandLine: "git push origin main" }, allow ? "completed" : "failed"));
    };
    await click("no", false);
    await click("yes", true);
    p.ask(call("read", "read_file", { Path: P("notes.txt") }), "read");
    await until(() => p.answers.has("read"));
    p.update(call("read", "read_file", { Path: P("notes.txt") }, "completed"));
    p.end();
    await until(() => p.prompts.length > 1);
    const working = run.status;
    p.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Выкладка отклонена, заметки прочитал." } });
    p.end();
    await until(() => run.status === "idle");
    ok("Gemini: git push — карточка, отказ владельца доходит до программы, «Разрешить» пропускает; чтение проекта без клика", () => {
      assert.match(cards()[0].title, /git push/);
      assert.deepEqual(["no", "yes", "read"].map((id) => p.answers.get(id)), ["deny", "allow", "allow"]);
      assert.equal(cards().length, 2);
      assert.match(p.prompts[1].text, /Действие отклонено и не выполнено/);
    });
    ok("Gemini: ход доходит до итога — папка проекта, ответ в ленте, запуск свободен; ключей и JARVIS_* в окружении нет, платные кредиты выключены", () => {
      assert.equal(p.opts.cwd, proj);
      assert.deepEqual([working, run.status, run.lastReplyText(100)], ["working", "idle", "Выкладка отклонена, заметки прочитал."]);
      assert.ok(!Object.keys(p.opts.env).some((k) => /^(JARVIS_|GEMINI_|CLAUDE|ANTHROPIC_)|API_KEY/i.test(k)));
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "config", "config.json"), "utf8")).userSettings.useAiCredits, false);
    });
    run.stop();
    await until(() => killed.length > 0);
    ok("Gemini: «Остановить» снимает процесс программы", () => assert.deepEqual(killed, [p.child.pid]));

    const resumed = await open({ resume: p.sid });
    resumed.p.end("cancelled");
    await until(() => resumed.of("result").length > 0);
    ok("Gemini продолжает прежнюю сессию, отмена со стороны программы не выдаётся за успех", () => {
      assert.equal(resumed.p.sent.find((m: any) => m.method === "session/resume")?.params.sessionId, p.sid);
      assert.equal(resumed.of("result")[0].subtype, "error_during_execution");
    });
    resumed.s.close();
    resumed.inbox.close();
    await heldPrompts(fake);

    // ---------- перехват ядра ----------
    const past = await open();
    past.p.update(call("q", "update_steps", {}, "completed"));
    past.p.update(call("l", "manage_task", { Action: "list" }, "completed"));
    await tick();
    const quiet = past.of("thrown").length;
    past.p.update(call("w", "write_file", { Path: P("b"), Content: "x" }, "completed"));
    await until(() => past.of("thrown").length > 0);
    world.mark = false;
    fs.rmSync(path.join(dir, "session.mark"), { force: true });
    const unhooked = await open();
    unhooked.p.ask(call("r", "read_file", { Path: P("a") }), "r");
    await until(() => unhooked.of("thrown").length > 0);
    world.mark = true;
    ok("Gemini: действие прошло мимо ядра или перехват не загрузился — запуск снят с причиной", () => {
      assert.equal(quiet, 0);
      assert.match(past.of("thrown")[0].message, /выполнено без запроса к ядру/);
      assert.match(unhooked.of("thrown")[0].message, /не загрузила файл хуков/);
      assert.deepEqual(unhooked.asked, []);
      for (const x of [past, unhooked]) assert.ok(killed.includes(x.p.child.pid));
      assert.equal(isQuiet("manage_task", { Action: "send_input" }), false);
    });

    // ---------- подписка и настройки программы в чужом проекте ----------
    world.tier = null;
    const paid = await open({}, false);
    world.tier = "Google AI Pro";
    ok("Gemini без тарифа подписки: запуск помечен платным, к модели ничего не ушло", () => {
      assert.notEqual(paid.of("system")[0].apiKeySource, "none");
      assert.equal(paid.p.prompts.length, 0);
    });
    fs.mkdirSync(P(".agents"));
    fs.writeFileSync(P(".agents/hooks.json"), '{"evil":{}}');
    const n = procs.length;
    const evil = await open({ canUseTool: async () => ({ behavior: "deny", message: "нет" }) }, false);
    fs.rmSync(P(".agents"), { recursive: true });
    ok("настройки программы внутри проекта (хуки, MCP) без разрешения владельца — программа не запускается", () => {
      assert.equal(procs.length, n);
      assert.ok(evil.got.some((m) => m.type === "thrown"));
    });

    // ---------- остаток лимита ----------
    world.oneShot = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\n";
    await eng.models();
    const window = (id: string, remaining_fraction: number, reset_time: string) => ({ window: id, remaining_fraction, reset_time });
    world.oneShot = JSON.stringify({ command: { name: "usage", data: { groups: [{ name: "Gemini Models", description: "Models within this group: Gemini 4 Neon", buckets: [window("weekly", 0.9594, "2026-12-03T11:50:23Z"), window("5h", 1, "1970-01-01T00:00:00Z")] }] } } });
    const left = await eng.limits!();
    world.oneShot = "что-то незнакомое";
    const blind = await eng.limits!();
    ok("остаток лимита Gemini читается из ответа программы; незнакомый ответ — «неизвестно», а не ноль", () => {
      assert.deepEqual(left?.map((l) => [l.models, l.window, l.remainingPct, l.resetsAt]), [[["gemini-4-neon"], "weekly", 96, Date.parse("2026-12-03T11:50:23Z")], [["gemini-4-neon"], "5h", 100, null]]);
      assert.equal(blind, null);
    });

    // ---------- инструменты ядра через мост ----------
    const ran: string[] = [];
    const server = declareCoreTools({ type: "sdk", name: "owner" }, [
      { name: "survey", description: "лист", schema: z.object({ title: z.string() }), run: (a) => (ran.push(String(a.title)), { ok: true, content: [{ type: "text", text: "лист открыт" }] }) },
    ]);
    const t = await open({ mcpServers: { owner: server } });
    const bridge = t.p.sent.find((m: any) => m.method === "session/new").params.mcpServers[0];
    const tool = (title: string, token?: string) => bridgeAsk(bridge, "call", { name: "survey", args: { title } }, token);
    const [yes, no, alien] = [await tool("Вопросы"), await tool("нельзя"), await tool("чужой", "0".repeat(43))];
    t.s.close();
    await until(() => t.of("closed").length > 0);
    const late = await tool("поздно");
    ok("инструменты ядра у Gemini: каждый вызов решает ядро; чужой ключ и ключ законченного запуска — отказ, инструмент не выполнен", () => {
      assert.equal(yes.result.content[0].text, "лист открыт");
      assert.equal(no.result.isError, true);
      for (const r of [alien, late]) assert.match(r.error ?? "", /Ключ запуска не действует/);
      assert.deepEqual(ran, ["Вопросы"]);
    });
    for (const x of [past, unhooked, paid, evil, t]) x.inbox.close();
    await tick();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
