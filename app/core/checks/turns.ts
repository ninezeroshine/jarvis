// Ход от начала до конца у трёх программ: прерванное не уходит модели, поздний итог чужого хода не считается, сбой и предел —
// не успех, непринятое сообщение возвращается. Программы подменены. Риски — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claude } from "../engines/claude.ts";
import { codex } from "../engines/codex/index.ts";
import { HistoryIndex } from "../history.ts";
import { codexHistory } from "../history-codex.ts";
import { geminiHistory } from "../history-gemini.ts";
import { readPage } from "../transcript.ts";
import { paths } from "../paths.ts";
import { Run } from "../runner.ts";
import { fakeCodex } from "./codex-run.ts";
import { fakeAgy } from "./gemini.ts";
import { desk, endTurn, init, multiSdk, ok, tick, until } from "./kit.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Судьба сообщений по событиям доставки: номер → последнее состояние. */
const fate = (events: any[]) => Object.fromEntries(events.filter((m) => m.type === "delivery").flatMap((m) => m.attempts.map((id: string) => [id, m.state])));
const kinds = (events: any[]) => events.filter((m) => m.type === "result").map((m) => (m.subtype === "success" && m.is_error ? "сбой" : m.subtype));

export async function turns() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-turns-"));
  try {
    await codexTurns(path.join(root, "codex"));
    await geminiTurns(path.join(root, "agy"));
    await claudeTurns(path.join(root, "claude"));
    await history(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function history(root: string) {
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const timestamp = "2026-12-01T10:00:00Z";
  const gemini = geminiHistory(path.join(root, "antigravity"));
  const log = path.join(gemini.root, id, ".system_generated", "logs", "transcript_full.jsonl");
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const words = "Собери смету.\nНе отправляй клиенту.";
  const message = (type: string, source: string, content: string) => JSON.stringify({ type, source, content, status: "DONE", created_at: timestamp });
  fs.writeFileSync(log, message("USER_INPUT", "USER_EXPLICIT", "<USER_REQUEST>" + words + "</USER_REQUEST>служебное") + "\n" +
    message("PLANNER_RESPONSE", "MODEL", "Готово") + "\n");
  gemini.catalog = async () => new Map([[log, { cwd: root, aiTitle: null }]]);
  const active = codexHistory(path.join(root, "sessions"));
  const archive = codexHistory(path.join(root, "archived_sessions"), true);
  const name = "rollout-2026-12-01T10-00-00-" + id + ".jsonl";
  const file = path.join(active.root, "2026", "12", "01", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(archive.root);
  fs.writeFileSync(file, JSON.stringify({ timestamp, type: "session_meta", payload: { id, cwd: root } }) + "\n" +
    JSON.stringify({ timestamp, type: "event_msg", payload: { type: "user_message", message: words } }) + "\n");
  const index = new HistoryIndex(path.join(root, "sessions.json"), [gemini, active, archive]);
  await index.scan();
  const page = await readPage(log, {}, gemini);
  ok("в истории Gemini остаются обе строки поручения и ответ, без служебного хвоста", () => {
    assert.equal(index.records.get("gemini-" + id)?.firstPrompt, words);
    assert.deepEqual(page.items.map(x => "text" in x && x.text), [words, "Готово"]);
  });
  const key = "codex-" + id;
  assert.equal(index.records.get(key)?.firstPrompt, words);
  const moved = path.join(archive.root, name);
  fs.renameSync(file, moved);
  await index.scan();
  const record = index.records.get(key);
  const saved = record && await readPage(record.file, {}, archive);
  ok("после переноса в архив Codex разговор остаётся под прежним номером и открывается из архива", () => {
    assert.equal(record?.archived, true);
    assert.equal(record?.file, moved);
    assert.equal(record?.firstPrompt, words);
    assert.deepEqual(saved?.items.map(x => x.k === "prompt" && x.text), [words]);
  });
}

async function codexTurns(root: string) {
  fs.mkdirSync(root);
  const { world, killed, deps, sent, sessions, T, said, gate, open } = fakeCodex(root);
  type S = ReturnType<typeof open>;
  const live: S[] = [];
  /** Новый разговор; ждать начала хода или ответа держим сами (world.hold). */
  const start = async (over: Record<string, unknown> = {}, begun = true) => {
    const [n, at] = [world.turns, sessions().length];
    const x = open(over, codex(deps), { kind: "worker", role: "work" });
    live.push(x);
    x.inbox.push("Первое", "u1");
    await until(() => sessions().length > at && (!begun || fate(x.got).u1 === "accepted"));
    return { ...x, p: sessions().at(-1)!, id: `turn-${n + 1}` };
  };
  const input = (p: Parameters<typeof sent>[0]) => sent(p, "turn/start").map((m) => m.params.input.map((b: any) => b.text).join(" "));
  const over = async (x: S, n = 1) => until(() => x.of("result").length >= n || x.of("thrown").length > 0);

  // Прервано до готовности: программа ещё открывает разговор
  world.hold.add("thread/start");
  const early = await start({}, false);
  await early.s.interrupt!();
  world.hold.clear();
  early.p.release!();
  await over(early);
  early.inbox.push("Второе", "u2");
  await until(() => fate(early.got).u2 === "accepted");
  // Закрыто до готовности
  world.hold.add("thread/start");
  const shut = await start({}, false);
  shut.s.close();
  await until(() => shut.of("closed").length > 0);
  world.hold.clear();
  // Прервано, пока программа отвечала о лимите и о начале хода
  const lim = await start();
  T(lim.p, lim.id).done("completed");
  await over(lim);
  const before = world.turns;
  world.hold.add("account/rateLimits/read");
  lim.p.release = undefined;
  lim.inbox.push("Второе", "u2");
  await until(() => !!lim.p.release);
  await lim.s.interrupt!();
  world.hold.clear();
  lim.p.release!();
  await over(lim, 2);
  const unsent = world.turns - before;
  world.hold.add("turn/start");
  const begin = await start({}, false);
  await until(() => sent(begin.p, "turn/start").length > 0);
  await begin.s.interrupt!();
  world.refuse["turn/start"] = "thread is busy";
  world.hold.clear();
  begin.p.release!();
  world.refuse = {};
  await over(begin);
  ok("Codex: «Прервать» до начала хода — модели ничего не ушло, ход прерван, а не готов; сообщение помечено непринятым, следующее уходит одно", () => {
    assert.deepEqual([kinds(early.got), input(early.p), fate(early.got)], [["error_during_execution"], ["Второе"], { u1: "rejected", u2: "accepted" }]);
    assert.deepEqual(fate(shut.got), { u1: "rejected" });
    assert.deepEqual([unsent, kinds(lim.got), fate(lim.got).u2], [0, ["success", "error_during_execution"], "rejected"]);
    assert.match(lim.of("delivery").at(-1).declined.reason, /прерван/);
    assert.deepEqual([kinds(begin.got), fate(begin.got)], [["error_during_execution"], { u1: "rejected" }]);
  });

  // Чужие и поздние события
  const a = await start();
  T(a.p, "turn-чужой").done("completed");
  T(a.p, a.id).item(said("m1", "Первый ответ."));
  await tick();
  const alien = a.of("result").length;
  T(a.p, a.id).done("completed");
  await over(a);
  a.inbox.push("Второе", "u2");
  await until(() => fate(a.got).u2 === "accepted");
  T(a.p, a.id).done("completed");
  await tick();
  const late = a.of("result").length;
  const second = `turn-${world.turns}`;
  world.refuse["turn/steer"] = "no active turn to steer";
  a.inbox.push("Третье", "u3");
  await until(() => sent(a.p, "turn/steer").length > 0);
  await tick();
  T(a.p, second).done("completed");
  await until(() => fate(a.got).u3 === "accepted");
  world.refuse = {};
  ok("Codex: итог чужого и прошлого хода нынешний не закрывает; дописанное, от которого программа отказалась, уходит следующим ходом", () => {
    assert.deepEqual([alien, late], [0, 1]);
    assert.deepEqual(input(a.p), ["Первое", "Второе", "Третье"]);
  });

  // Сбои
  const failed = await start();
  T(failed.p, failed.id).done("failed", { message: "server overloaded", codexErrorInfo: "serverOverloaded" });
  await over(failed);
  const flagged = await start();
  T(flagged.p, flagged.id).done("failed", { message: "This content was flagged for possible cybersecurity risk.", codexErrorInfo: "cyberPolicy" });
  await over(flagged);
  const cut = await start();
  T(cut.p, cut.id).done("interrupted");
  await over(cut);
  const dead = await start();
  dead.p.child.emit("close", 3);
  await over(dead);
  const steps = await start({ maxTurns: 2 });
  for (const id of ["c1", "c2", "c3"]) T(steps.p, steps.id).item({ type: "commandExecution", id, command: "git status", cwd: "", status: "completed", exitCode: 0, aggregatedOutput: "" });
  await until(() => sent(steps.p, "turn/interrupt").length > 0);
  T(steps.p, steps.id).done("interrupted");
  await over(steps);
  const mute = await start();
  await mute.s.interrupt!();
  await over(mute);
  const wild = await start();
  T(wild.p, wild.id).done("completed");
  await over(wild);
  wild.p.notify("turn/started", { threadId: "th-1", turn: { id: "turn-сам" } });
  await until(() => killed.includes(wild.p.child.pid));
  world.account = null;
  const out = open({}, codex(deps), { kind: "worker", role: "work" });
  live.push(out);
  const n = world.turns;
  out.inbox.push("Первое", "u1");
  await over(out);
  world.account = { type: "chatgpt", email: "x@example.com", planType: "plus" };
  ok("Codex: отказ сервера, обрыв, падение программы и предел шагов — не успех; программа без входа ход не начинает", () => {
    assert.deepEqual(kinds(failed.got), ["сбой"]);
    assert.match(failed.of("result")[0].result, /API Error.*overloaded/i);
    assert.deepEqual([kinds(flagged.got), flagged.of("failure").map((f) => [f.kind, f.category])], [["сбой"], [["policy", "cyber"]]]);
    assert.deepEqual([kinds(cut.got), kinds(steps.got)], [["error_during_execution"], ["error_max_turns"]]);
    assert.match(dead.of("thrown")[0].message, /завершилась посреди работы \(код выхода 3\)/);
    assert.equal(world.turns, n);
    assert.ok(out.of("thrown").length + kinds(out.got).filter((k) => k !== "success").length > 0);
    assert.equal(out.of("failure").at(-1)?.kind ?? "auth", "auth");
    assert.deepEqual(fate(out.got), { u1: "rejected" });
  });
  ok("Codex не ответил на «Прервать» или начал ход сам — ход прерван, процесс снят", () => {
    assert.deepEqual(kinds(mute.got), ["error_during_execution"]);
    assert.ok(killed.includes(mute.p.child.pid));
    assert.deepEqual(sent(wild.p, "turn/interrupt").map((m) => m.params.turnId), ["turn-сам"]);
  });

  // Слова владельца внутри хода: причина отказа и ответы на вопросы
  const canUseTool = async (name: string, i: any) => (name === "AskUserQuestion" ? { behavior: "allow", updatedInput: { ...i, answers: { "Цвет?": "Синий" } } } : { behavior: "deny", message: "ВЛАДЕЛЕЦ-ПРОТИВ" });
  const talk = await start({ canUseTool, hooks: { PreToolUse: [{ hooks: [async () => ({})] }] }, mcpServers: { files: { type: "stdio", command: "node", args: ["s.js"] } } });
  const ids = { threadId: "th-1", turnId: talk.id };
  talk.p.ask("q1", "item/tool/requestUserInput", { ...ids, itemId: "i1", questions: [{ id: "c", question: "Цвет?", options: [{ label: "Синий" }] }] });
  await until(() => talk.p.answers.has("q1"));
  talk.p.ask("q2", "item/commandExecution/requestApproval", { ...ids, itemId: "i2", command: "git push", cwd: path.join(root, "proj"), kind: "command", environmentId: null, startedAtMs: 1 });
  await until(() => sent(talk.p, "turn/steer").length > 0);
  T(talk.p, talk.id).item({ ...said("i3", "Цвет?"), delivery: "async", questions: [{ title: "Цвет?", options: ["Синий"] }] } as any);
  await until(() => sent(talk.p, "turn/steer").length > 1);
  const steers = sent(talk.p, "turn/steer").map((m) => m.params.input[0].text);
  const strange = await gate(talk.p.env, "Bash", { command: "git status" }, "g1", "turn-чужой");
  const bare = await start({ mcpServers: { files: { type: "stdio", command: "node", args: ["s.js"] } } });
  const servers = (p: typeof talk.p) => Object.keys(sent(p, "thread/start")[0].params.config?.mcp_servers ?? {});
  ok("Codex: ответ владельца на вопрос и причина его отказа доходят в тот же ход; вызов из чужого хода закрыт", () => {
    assert.deepEqual(talk.p.answers.get("q1"), { answers: { c: { answers: ["Синий"] } } });
    assert.deepEqual(talk.p.answers.get("q2"), { decision: "decline" });
    assert.match(steers[0], /ВЛАДЕЛЕЦ-ПРОТИВ/);
    assert.match(steers[1], /Ответ на вопросы: .*Синий/);
    assert.match(strange.deny, /не относится к текущему ходу/);
  });
  ok("чужие MCP Codex получает только под перехватом ядра", () => assert.deepEqual([servers(talk.p), servers(bare.p)], [["files"], []]));
  for (const x of live) (x.s.close(), x.inbox.close());
  await until(() => live.every((x) => x.of("closed").length + x.of("thrown").length > 0));
}

async function geminiTurns(root: string) {
  fs.mkdirSync(root);
  const { world, killed, P, call, open } = fakeAgy(root);
  const live: Awaited<ReturnType<typeof open>>[] = [];
  const start = async (over: Record<string, unknown> = {}, first: boolean | "held" = true) => {
    const x = await open(over, first, "u1");
    live.push(x);
    return x;
  };
  const over = async (x: { of(t: string): any[] }, n = 1) => until(() => x.of("result").length >= n || x.of("thrown").length > 0);

  world.hold.add("session/new");
  const early = await start({}, "held");
  await early.s.interrupt!();
  early.p.release();
  await over(early);
  early.inbox.push("Второе", "u2");
  await until(() => early.p.prompts.length > 0);
  early.p.end();
  await over(early, 2);
  world.hold.add("session/new");
  const shut = await start({}, "held");
  shut.s.close();
  await until(() => shut.of("closed").length > 0);
  world.hold.clear();
  ok("Gemini: «Прервать» и остановка до готовности — модели ничего не ушло, сообщение помечено непринятым, следующее уходит одно", () => {
    assert.deepEqual([kinds(early.got), early.p.prompts.map((p: any) => p.text)], [["error_during_execution", "success"], ["Второе"]]);
    assert.deepEqual([fate(early.got), fate(shut.got)], [{ u1: "rejected", u2: "accepted" }, { u1: "rejected" }]);
  });

  const next = await start();
  next.inbox.push("Второе", "u2");
  await until(() => next.p.prompts.length > 1);
  next.p.end("end_turn", next.p.prompts[0].id);
  await tick();
  const superseded = next.of("result").length;
  next.p.end();
  await over(next);
  ok("Gemini: дописанное посреди хода вытесняет запрос — его итог ход не кончает, а судьба первого сообщения названа неизвестной", () => {
    assert.equal(superseded, 0);
    assert.deepEqual([kinds(next.got), fate(next.got)], [["success"], { u1: "uncertain", u2: "accepted" }]);
  });

  const mute = await start();
  await mute.s.interrupt!();
  await over(mute);
  const cancels = mute.p.sent.filter((m: any) => m.method === "session/cancel").length;
  const limit = await start();
  limit.p.end("max_turn_requests");
  await over(limit);
  const steps = await start({ maxTurns: 2 });
  for (const id of ["r1", "r2", "r3"]) steps.p.ask(call(id, "read_file", { Path: P("a") }), id);
  await until(() => steps.p.sent.some((m: any) => m.method === "session/cancel"));
  steps.p.end("cancelled");
  await over(steps);
  const net = await start();
  net.p.fail("quota exceeded for this model");
  await over(net);
  const refusal = await start();
  refusal.p.end("refusal");
  await over(refusal);
  const dead = await start();
  dead.p.child.stderr.emit("data", Buffer.from("порвалось"));
  dead.p.child.emit("close", 3);
  await over(dead);
  ok("Gemini: молчание на «Прервать», оба предела шагов, отказ сервера и падение программы — не успех", () => {
    assert.deepEqual([cancels, kinds(mute.got)], [1, ["error_during_execution"]]);
    assert.deepEqual([kinds(limit.got), kinds(steps.got)], [["error_max_turns"], ["error_max_turns"]]);
    assert.deepEqual(kinds(net.got), ["сбой"]);
    assert.match(net.of("result")[0].result, /API Error: .*quota exceeded/);
    assert.deepEqual([kinds(refusal.got), refusal.of("failure").map((f) => f.kind), refusal.of("result")[0].result], [["сбой"], ["policy"], "API Error: stopReason: refusal"]);
    assert.equal(dead.of("thrown").length, 1);
  });

  // Сообщение, написанное при открытой карточке: программе оно уйдёт после решения, даже если ход уже кончился
  let decide = (_: unknown) => undefined as void;
  const card = await start({ canUseTool: () => new Promise((r) => (decide = r)) });
  card.p.ask(call("w", "run_command", { CommandLine: "npm test" }), "w");
  await tick();
  card.inbox.push("Второе", "u2");
  await tick();
  const shown = card.p.prompts.length;
  card.p.end();
  await tick();
  decide({ behavior: "allow", updatedInput: {} });
  await until(() => card.p.prompts.length > shown);
  const stray = await start();
  stray.p.end();
  await over(stray);
  stray.p.update(call("late", "write_file", { Path: P("b"), Content: "x" }, "completed"));
  await until(() => stray.of("thrown").length > 0);
  ok("Gemini: написанное при открытой карточке не теряется; действие вне хода мимо ядра снимает запуск", () => {
    assert.equal(shown, 1);
    assert.match(card.p.prompts[1].text, /Второе/);
    assert.match(stray.of("thrown")[0].message, /вне хода и без запроса к ядру/);
    assert.ok(killed.includes(stray.p.child.pid));
  });
  for (const x of live) (x.s.close(), x.inbox.close());
  await until(() => live.every((x) => x.of("closed").length + x.of("thrown").length > 0));
}

/** Claude Code: что программа не подтвердила, тому ядро не верит; прерванное не уходит и не повторяется. */
async function claudeTurns(root: string) {
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const sdk = multiSdk();
  const prog = { mute: new Set<string>(), sticky: false, wait: null as Promise<unknown> | null, deaf: "" };
  const modes: string[] = [];
  const engine = claude({
    query: ((p: any) => {
      const now = { level: p.options.effort ?? "medium", ultra: p.options.settings?.ultracode === true };
      const prompt = (async function* () {
        for await (const m of p.prompt) (modes.push(`${m.message.content}: ${now.ultra ? "ultra" : now.level}`), yield m);
      })();
      const q = sdk.q({ ...p, prompt });
      const setModel = q.setModel;
      const never = () => new Promise<never>(() => undefined);
      return Object.assign(q, {
        interrupt: async () => { if (prog.deaf) throw new Error(prog.deaf); },
        setModel: (m: string) => (prog.mute.has("setModel") ? never() : setModel(m)),
        applyFlagSettings: async (x: Record<string, unknown>) => {
          await prog.wait;
          if ("effortLevel" in x) now.level = x.effortLevel ?? "medium";
          if ("ultracode" in x) now.ultra = x.ultracode === true || prog.sticky;
        },
        getSettings: async () => ({ applied: { effort: now.level, ultracode: now.ultra, ultracodeAvailable: true } }),
      });
    }) as never,
  });
  const runs: Run[] = [];
  const make = (on: string[] = []) => {
    const run = new Run(
      { kind: "worker", title: "Проба", cwd: work, projectId: null, role: "work", model: "claude-opus-5-5", effort: "medium", mode: "auto", maxTurns: 50, options: {} } as any,
      { query: engine.query, emit: () => undefined, onQuota: () => undefined, askMs: 150, retryPauseMs: 25 } as any,
    );
    run.on = on;
    runs.push(run);
    return run;
  };
  const last = () => sdk.sessions.at(-1)!;
  const turn = async (r: Run, text: string) => {
    r.send("owner", text);
    await until(() => last().prompts.includes(text));
    init(last(), "s-1");
    await endTurn(last());
  };
  const notes = (r: Run) => r.items.flatMap((x) => (x.k === "note" ? [x.text] : [])).join("\n");

  const r1 = make();
  await turn(r1, "Раз");
  const mute = last();
  prog.mute.add("setModel");
  const changing = r1.setModel("claude-sonnet-5-5");
  r1.send("owner", "Следом");
  await changing;
  await until(() => last() !== mute && last().prompts.length > 0);
  prog.mute.clear();
  const ultra = make(["ultracode"]);
  await turn(ultra, "С режимом");
  prog.sticky = true;
  await ultra.setSwitch("ultracode", false);
  prog.sticky = false;
  await turn(ultra, "Без режима");
  ok("Claude не подтвердил смену модели или выключение Ultra Code: сообщение берёт новый процесс уже на выбранном, дорогой режим тайком не остаётся", () => {
    assert.deepEqual([mute.closed, mute.prompts], [true, ["Раз"]]);
    const s = sdk.sessions.find((x) => x.prompts.includes("Следом"))!;
    assert.equal(s.options.model, "claude-sonnet-5-5");
    assert.deepEqual(modes.filter((m) => /режим/.test(m)), ["С режимом: ultra", "Без режима: medium"]);
  });

  // Отказ по правилам Anthropic — в том виде, в каком его записал Claude Code (10.12), и прерванный владельцем ход
  const r0 = make();
  r0.send("owner", "Проверь защиту");
  await until(() => last().prompts.includes("Проверь защиту"));
  init(last(), "s-0");
  const flagged = "API Error: Opus 5.5's safeguards flagged this session (https://www.anthropic.com/legal/aup).";
  last().push({ type: "assistant", error: "invalid_request", isApiErrorMessage: true, message: { id: "e1", model: "<synthetic>", stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: "Cyber safeguards flagged this message." }, content: [{ type: "text", text: flagged }] } });
  last().push({ type: "result", subtype: "success", is_error: true, result: flagged, duration_ms: 1, num_turns: 1 });
  await until(() => r0.status === "idle");
  const halted = make();
  halted.send("owner", "Собери отчёт");
  await until(() => last().prompts.includes("Собери отчёт"));
  init(last(), "s-00");
  await halted.interrupt();
  last().push({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["aborted"], duration_ms: 1, num_turns: 1 });
  await until(() => halted.status === "idle");
  ok("Claude: отказ по правилам Anthropic назван отказом с его объяснением; ход, прерванный владельцем, сбоем программы не назван", () => {
    assert.deepEqual(r0.turnCut, { kind: "refusal", why: "поставщик модели отклонил задание по своим правилам (кибербезопасность)", said: "Cyber safeguards flagged this message." });
    assert.deepEqual(halted.turnCut, { kind: "other", why: "ход прерван" });
  });

  // «Прервать»: до отправки, без ответа программы, в паузе перед повтором
  const r2 = make();
  await r2.deepen({ effort: "xhigh" });
  r2.send("owner", "Глубоко", [], [], undefined, undefined, { effort: "xhigh" });
  await until(() => last().prompts.includes("Глубоко"));
  init(last(), "s-2");
  let open = () => undefined as void;
  prog.wait = new Promise<void>((r) => (open = r));
  await endTurn(last());
  r2.send("owner", "Передумал", [], [], undefined, undefined, { word: false });
  await tick();
  await r2.interrupt();
  prog.wait = null;
  open();
  await tick();
  const unsent = [last().prompts.includes("Передумал"), r2.isActive];
  const item = r2.items.findLast((x) => x.k === "user") as any;
  const s2 = last();
  r2.send("owner", "Другое");
  await until(() => s2.prompts.includes("Другое"));
  prog.deaf = "нет связи с программой";
  const refused = await r2.interrupt().then(() => "", (e: Error) => e.message);
  const goes = r2.status;
  prog.deaf = "";
  const r3 = make();
  r3.send("owner", "Собери");
  await until(() => last().prompts.includes("Собери"));
  init(last(), "s-3");
  last().push({ type: "result", subtype: "success", is_error: true, api_error_status: 529, terminal_reason: "api_error", result: "API Error: 529 Overloaded", duration_ms: 1, num_turns: 1 });
  await tick();
  const [n, paused] = [sdk.sessions.length, r3.status];
  await r3.interrupt();
  await wait(60);
  ok("Claude, «Прервать»: неотправленное не уходит следом и возвращается владельцу; не вышло — сказано прямо, ход идёт; в паузе перед повтором — повтора нет", () => {
    assert.deepEqual([unsent, item.text, item.miss], [[false, false], "Передумал", "returned"]);
    assert.match(refused, /нет связи с программой.*Ход идёт дальше/);
    assert.equal(goes, "working");
    assert.match(notes(r2), /Прервать не удалось/);
    assert.deepEqual([paused, sdk.sessions.length, r3.status, r3.turnCut?.why], ["working", n, "idle", "ход прерван"]);
  });
  for (const r of runs) r.stop();

  // Продолжение разговора из истории
  const store = path.join(root, "history");
  const line = (type: "user" | "assistant", uuid: string, cwd: string) =>
    JSON.stringify({ type, uuid, cwd, timestamp: "2026-12-01T10:00:00.000Z", message: { id: uuid, role: type, model: "claude-opus-5-5", content: type === "user" ? "Смета" : [{ type: "text", text: "Готова." }], ...(type === "assistant" ? { usage: { input_tokens: 5000, output_tokens: 10 } } : {}) } });
  for (const [id, home] of [["s-work", work], ["s-gone", path.join(root, "gone")], ["s-lead", paths.memory]] as const) {
    const dir = path.join(store, home.replace(/[^a-zA-Z0-9]/g, "-"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${line("user", `${id}-1`, home)}\n${line("assistant", `${id}-2`, home)}\n`);
  }
  const index = new HistoryIndex(path.join(root, "index.json"), store);
  await index.scan();
  const t = desk(root, { sessionRecord: (id: string) => index.records.get(id) });
  const c = t.boot();
  await c.models();
  const why = (id: string) => c.resumeFrom(id).then(() => "", (e: Error) => e.message);
  const denied = [await why("s-gone"), await why("s-lead"), await why("нет")];
  const run = c.startWorker({ from: await c.resumeFrom("s-work"), projectId: "", task: "Дополни смету", model: "claude-opus-5-5", mode: "auto" } as any);
  await t.session("Дополни смету");
  index.records.set(run.view().sessionId!, { ...index.records.get("s-work")!, id: run.view().sessionId! });
  const own = [await why(run.view().sessionId!), ((await c.resumeView(run.view().sessionId!)) as any).runId];
  const engines = (c as any).engines;
  engines.windowOf = () => 4000;
  const route = (tokens: number) => c.runRoute({ model: "claude-opus-5-5", mode: "auto", fallbacks: [], resumes: { tokens } as any });
  const [big, fits] = [route(5000), route(3000)];
  await t.stop();
  ok("продолжение из истории: разговор больше окна, пропавшая папка, разговор Джарвиса и уже открытая сессия — отказ до запуска с причиной", () => {
    assert.match(denied[0]!, /больше нет: продолжать негде/);
    assert.match(denied[1]!, /разговор Джарвиса/);
    assert.match(denied[2]!, /нет в истории/);
    assert.match(own[0]!, /принадлежит запуску панели/);
    assert.equal(own[1], run.id);
    assert.match(big.why, /больше окна модели/);
    assert.ok(fits.model);
  });
}
