// Движки исполнителя: реестр и движок Antigravity.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { EFFORTS } from "../effort.ts";
import { cleanEngines } from "../schedule.ts";
import { spawn as spawnChild, spawnSync } from "node:child_process";
import { Control } from "../control.ts";
import { WORKER_RULES } from "../worker-frame.ts";
import { neon } from "../consultants/neon/index.ts";
import { EventEmitter } from "node:events";
import { ENGINE_WINDOWS, EngineLimitProbe, groupPct, readLimits, readingFresh } from "../limits.ts";
import { classifyCommand, ownerOnly, type Shell } from "../commands.ts";
import { apiTrouble, Run } from "../runner.ts";
import { GUARD_RULE, MEMORY_DIRECT, OWNER_SURVEY, READ_ONLY_DENY, READ_ONLY_LABEL, SOLO_LABEL, WRAP_DENY, decide, inspectPolicy, jarvisPolicy, memoryWrite, type PolicyFacts } from "../policy.ts";
import { FRAME } from "../engines/antigravity/frame.ts";
import { PORT, paths } from "../paths.ts";
import path from "node:path";
import { z } from "zod";
import { CATALOG } from "../antigravity/models.ts";
import { antigravity } from "../engines/antigravity/index.ts";
import { ACP_LINE, AGENTS_GATE, WRAP_AGAIN } from "../engines/antigravity/session.ts";
import { dirProblem, hooksFile, nodeProblem, prepareDir, projectAgents } from "../engines/antigravity/setup.ts";
import { CLOSED_TOOLS, guardSlash, isQuiet, isSubCall, promptBlocks } from "../engines/antigravity/translate.ts";
import { unwrapCommand } from "../engines/codex/translate.ts";
import { claude } from "../engines/claude.ts";
import { declareCoreTools, type CoreTool } from "../engines/coretools.ts";
import { BRIDGE, ToolPipe, toolPipe } from "../tools/pipe.ts";
import { engineList } from "../engines/index.ts";
import { Engines, type Engine } from "../engines/types.ts";
import { bridgeAsk, endTurn, fakeSettings, init, jarvisTools, multiSdk, ok, picks, reply, say, snap, tick, tidiedToday } from "./kit.ts";

export async function engines() {
  // ---------- Движки исполнителя: реестр на подменённых движках, без Agent SDK и без программ ----------
  {
    const calls: { engine: string; model: unknown; same: boolean }[] = [];
    // Сколько раз реестр спросил у программы список моделей: выключенную он не спрашивает вовсе
    const asked: string[] = [];
    // «claude» — голые имена (BARE_ENGINE): у подмены, как у Claude Code, выключатель по умолчанию включён
    const fake = (id: string, own: string[], alias: Record<string, string> = {}): Engine => ({
      id,
      title: id,
      ...(id === "claude" ? { defaultOn: true } : {}),
      traits: { classifier: id === "claude", browser: false, subagents: false, transcript: false, plan: id === "claude", readOnly: id === "claude", lead: id === "claude", worker: true, ownerMcp: id === "claude", projectRules: id === "claude" },
      resolve: (name) => {
        const m = alias[name.toLowerCase()] ?? name;
        return own.includes(m) ? m : null;
      },
      models: async () => (asked.push(id), own.map((m) => ({ id: m, title: m.toUpperCase(), hint: "", efforts: m === "big" ? ["low", "high"] : [] }))),
      efforts: (m) => (m === "big" ? ["low", "high"] : m === "x-1" ? ["max"] : []),
      available: async () => ({ ok: true }),
      query: (p) => (calls.push({ engine: id, model: p.options.model, same: p === sent }), null as any),
    });
    let sent: any = null;
    const send = (model?: string) => ((sent = { prompt: null as any, options: model ? { model } : {} }), reg.query(sent));
    const reg = new Engines([fake("claude", ["default", "x-1", "shared"], { def: "default" }), fake("other", ["big", "shared"], { large: "big" })], (id) => (id === "other" ? true : undefined));

    ok("движки: модель Claude Code пишется как есть, чужая — с префиксом движка; одноимённые модели двух программ не путаются", () => {
      assert.deepEqual([reg.of("x-1")?.engine.id, reg.of("x-1")?.model], ["claude", "x-1"]);
      assert.deepEqual([reg.of("other/big")?.engine.id, reg.of("other/big")?.model], ["other", "big"]);
      assert.deepEqual([reg.of("shared")?.engine.id, reg.of("other/shared")?.engine.id], ["claude", "other"]);
      // голое имя чужой модели, чужой префикс у своей, неизвестный движок, пустой остаток — не модель
      for (const bad of ["big", "other/x-1", "third/big", "other/", "/big", "claude/big", "claude/", ""]) assert.equal(reg.knows(bad), false, bad);
      assert.equal(reg.of("other/big")!.engine.traits.classifier, false);
    });
    ok("движки: «claude/…» — явная запись голого имени Claude Code: реестр приводит её к голой, сохранённые значения не меняются", () => {
      assert.deepEqual([reg.of("claude/x-1")?.engine.id, reg.of("claude/x-1")?.model], ["claude", "x-1"]);
      assert.deepEqual([reg.resolve("claude/DEF"), reg.resolve("claude/x-1"), reg.resolve("x-1")], ["default", "x-1", "x-1"]);
      assert.deepEqual([reg.idOf("claude/x-1"), reg.idOf("x-1"), reg.idOf("other/big")], ["claude", "claude", "other"]);
      assert.deepEqual([reg.fullName("claude", "x-1"), reg.fullName("other", "big")], ["x-1", "other/big"]);
    });
    ok("движки: имя от владельца или Джарвиса приводится к записи движка; псевдоним — не модель, пока не приведён", () => {
      assert.equal(reg.resolve("DEF"), "default");
      assert.equal(reg.resolve("other/Large"), "other/big");
      assert.equal(reg.resolve("Large"), null);
      assert.equal(reg.resolve("other/nope"), null);
      assert.equal(reg.knows("def"), false);
      assert.equal(reg.knows("other/large"), false);
    });
    ok("движки: уровни мышления — у движка модели", () => {
      assert.deepEqual(reg.efforts("other/big"), ["low", "high"]);
      assert.deepEqual(reg.efforts("x-1"), ["max"]);
      assert.deepEqual(reg.efforts("other/shared"), []);
    });
    const all = await reg.models();
    ok("движки: список моделей всех движков — одним списком с полными id", () => {
      assert.deepEqual(all.map((m) => m.id), ["default", "x-1", "shared", "other/big", "other/shared"]);
      assert.deepEqual(all.find((m) => m.id === "other/big")?.efforts, ["low", "high"]);
    });
    send();
    send("x-1");
    send("claude/x-1");
    send("other/big");
    send("old-bare-name");
    const stale = send("stale/model");
    let staleSaid = "";
    try {
      for await (const _m of stale) staleSaid = "поток пошёл";
    } catch (e) {
      staleSaid = (e as Error).message;
    }
    ok("движки: процесс поднимает движок модели и получает её имя без префикса; голое имя уходит Claude Code как есть, «claude/…» — без префикса; незнакомое голое имя — ему же", () => {
      assert.deepEqual(calls, [
        { engine: "claude", model: undefined, same: true },
        { engine: "claude", model: "x-1", same: true },
        { engine: "claude", model: "x-1", same: false },
        { engine: "other", model: "big", same: false },
        { engine: "claude", model: "old-bare-name", same: true },
      ]);
    });
    ok("движки: модель с префиксом неизвестной или выключенной программы не запускается вовсе — Claude Code она не уходит", () => {
      assert.match(staleSaid, /Модель stale\/model ведёт программа, которая выключена в настройках панели или этому ядру неизвестна: запуск не начат/);
      assert.equal(calls.length, 5);
    });

    // Перестановка реестра: порядок списка ничего не значит — разбор имён, роли и запуск те же
    const swapped = new Engines([fake("other", ["big", "shared"], { large: "big" }), fake("claude", ["default", "x-1", "shared"], { def: "default" })], (id) => (id === "other" ? true : undefined));
    const facts = (r: Engines) => ["x-1", "shared", "other/shared", "other/Large", "DEF", "claude/x-1", "big", "third/x"].map((n) => [n, r.resolve(n), r.of(r.resolve(n) ?? n)?.engine.id ?? null, r.idOf(n), r.family(n)]);
    const sentSwapped: string[] = [];
    for (const m of ["x-1", "other/big", "old-bare-name"]) {
      const at = calls.length;
      swapped.query({ prompt: null as any, options: { model: m } as any });
      sentSwapped.push(`${calls[at]?.engine}:${calls[at]?.model}`);
    }
    ok("движки: перестановка списка движков не меняет разбор имён, движок модели и запуск", () => {
      assert.deepEqual(facts(swapped), facts(reg));
      assert.deepEqual(sentSwapped, ["claude:x-1", "other:big", "claude:old-bare-name"]);
      assert.deepEqual([swapped.pick("mid", "claude"), swapped.efforts("x-1"), swapped.efforts("old")], [reg.pick("mid", "claude"), ["max"], []]);
    });

    // Выключатель владельца у каждого движка, Claude Code тоже: выключенного для реестра нет, его программа не зовётся
    const pref: Record<string, boolean | undefined> = { other: false };
    const gated = new Engines([fake("claude", ["default", "x-1"]), fake("other", ["big"], { large: "big" })], (id) => pref[id]);
    const offRound = async (off: string) => {
      asked.length = 0;
      const at = calls.length;
      const list = (await gated.models()).map((m) => m.id);
      const said: string[] = [];
      for (const model of [off === "claude" ? "x-1" : "other/big", ...(off === "claude" ? [undefined] : [])]) {
        try {
          for await (const _m of gated.query({ prompt: null as any, options: (model ? { model } : {}) as any })) said.push("поток пошёл");
        } catch (e) {
          said.push((e as Error).message);
        }
      }
      return { list, asked: [...asked], started: calls.length - at, said, on: gated.list().map((x) => [x.engine.id, x.on]) };
    };
    const otherOff = await offRound("other");
    const otherFacts = [gated.knows("other/big"), gated.resolve("other/Large"), gated.of("other/big")];
    pref.other = true;
    pref.claude = false;
    const claudeOff = await offRound("claude");
    const claudeFacts = [gated.knows("x-1"), gated.resolve("DEF"), gated.of("claude/x-1"), gated.pick("mid", "claude"), gated.efforts("x-1"), gated.knows("other/big")];
    pref.claude = undefined;
    const back = (await gated.models()).map((m) => [m.id, m.engine.id]);
    ok("движки: каждый движок выключается по очереди — его модели неизвестны, список моделей у его программы не спрашивается, запуск не начат; включённый — сразу в деле", () => {
      assert.deepEqual(otherOff, { list: ["default", "x-1"], asked: ["claude"], started: 0, said: [otherOff.said[0]], on: [["claude", true], ["other", false]] });
      assert.match(otherOff.said[0]!, /выключена в настройках панели/);
      assert.deepEqual(otherFacts, [false, null, null]);
      assert.deepEqual(claudeOff.list, ["other/big"]);
      assert.deepEqual(claudeOff.asked, ["other"], "выключенный Claude Code не спрашивается и для списка моделей");
      assert.equal(claudeOff.started, 0);
      assert.deepEqual(claudeOff.on, [["claude", false], ["other", true]]);
      for (const s of claudeOff.said) assert.match(s, /выключена в настройках панели/);
      assert.match(claudeOff.said[1]!, /Модель по умолчанию ведёт программа/);
      assert.deepEqual(claudeFacts, [false, null, null, null, [], true]);
      // нет записи владельца — Engine.defaultOn: Claude Code включён снова
      assert.deepEqual(back, [["default", "claude"], ["x-1", "claude"], ["other/big", "other"]]);
    });

    // Чужая программа не задерживает и не ломает список моделей
    const slow: Engine = { ...fake("slow", ["s1"]), models: () => new Promise((r) => setTimeout(() => r([{ id: "s1", title: "S1", hint: "", efforts: [] }]), 60)) };
    const broken: Engine = { ...fake("broken", ["b1"]), models: async () => Promise.reject(new Error("программа упала")) };
    const shaky = new Engines([fake("claude", ["default"]), slow, broken], () => true, 15);
    const firstAsk = (await shaky.models()).map((m) => m.id);
    await new Promise((r) => setTimeout(r, 80));
    const secondAsk = (await shaky.models()).map((m) => m.id);
    ok("движки: программа, которая упала или молчит дольше срока, список моделей не ломает и не задерживает — отдаётся прежний, свежий подхватывается следующим запросом", () => {
      assert.deepEqual(firstAsk, ["default"]);
      assert.deepEqual(secondAsk, ["default", "slow/s1"]);
    });

    ok("движки: в списке ядра Claude Code, Antigravity и Codex; без записи владельца ядро знает только модели Claude Code, и пишутся они без префикса", () => {
      const list = engineList();
      assert.deepEqual(list.map((e) => e.id), ["claude", "antigravity", "codex"]);
      const c = new Engines(list);
      for (const m of ["default", "opus", "claude-opus-5-5", "claude-fable-5-2", "claude-haiku-9-9", "claude/opus"]) assert.ok(c.knows(m), m);
      for (const m of ["Opus", "gemini-4-neon", "antigravity/gemini-4-neon", ""]) assert.ok(!c.knows(m), m);
      assert.equal(c.resolve("Opus"), "opus");
      assert.equal(c.resolve("claude/Opus"), "opus");
      assert.equal(c.resolve("gpt"), null);
      assert.deepEqual(c.efforts("claude-opus-5-5"), EFFORTS);
      assert.deepEqual(list[0]!.traits, { classifier: true, browser: true, subagents: true, transcript: true, plan: true, readOnly: true, lead: true, worker: true, ownerMcp: true, nativePdf: true, skills: "native", projectRules: true });
      // ведущего ведут все три программы (Codex — с седьмой фазы плана подписок), исполнителем — тоже все (Codex с 12.12,
      // перехват ядра хуком); MCP владельца — Claude Code и Codex; свои правила проекта и запись памяти со сверкой — только у Claude Code
      assert.deepEqual(list.map((e) => [e.id, e.traits.lead, e.traits.worker, e.traits.ownerMcp, e.traits.projectRules]), [["claude", true, true, true, true], ["antigravity", true, true, false, false], ["codex", true, true, true, false]]);
      assert.deepEqual(c.list().map((x) => [x.engine.id, x.on, !!x.engine.about]), [["claude", true, true], ["antigravity", false, true], ["codex", false, true]]);
      assert.deepEqual(new Engines(list, (id) => (id === "claude" ? false : undefined)).list().map((x) => x.on), [false, false, false]);
      assert.throws(() => new Engines([...list, list[0]!]), /повторяется id/);
    });
    ok("движки: выключатели из файла настроек — явное true или false; старый файл читается без изменений, второй проход ничего не меняет", () => {
      assert.deepEqual([cleanEngines({ antigravity: { on: true }, other: { on: "yes" }, "bad id": { on: true }, x: true }), cleanEngines(null), cleanEngines([1])], [{ antigravity: { on: true } }, {}, {}]);
      const old = { antigravity: { on: true }, codex: { on: true } };
      assert.deepEqual(cleanEngines(old), old);
      const off = { claude: { on: false }, antigravity: { on: true } };
      assert.deepEqual(cleanEngines(off), off);
      assert.deepEqual(cleanEngines(cleanEngines(off)), cleanEngines(off));
    });
  }

  // ---------- Движок Antigravity: подменённый процесс agy говорит по ACP, настоящая программа не запускается ----------
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-agy-engine-"));
    const bin = path.join(root, "bin");
    const dir = path.join(root, "home", ".jarvis", "engines", "antigravity");
    const tmp = path.join(root, "tmp");
    const proj = path.join(root, "proj");
    for (const d of [bin, tmp, proj]) fs.mkdirSync(d, { recursive: true });
    for (const name of ["agy", "agy.cmd"]) fs.writeFileSync(path.join(bin, name), "");
    // Скиллы, которые программа нашла бы сама: у владельца и у проекта
    for (const [base, name] of [[path.join(root, "home"), "mine"], [proj, "local"]] as const) fs.mkdirSync(path.join(base, ".agents", "skills", name), { recursive: true });
    const env = { PATH: bin, PATHEXT: ".EXE;.CMD", USERPROFILE: path.join(root, "home"), TEMP: tmp };
    const world = { tier: "Google AI Pro" as string | null, mark: true, oneShot: "", hold: false, held: [] as (() => void)[], refuse: "" };
    const procs: any[] = [];
    const shots: string[] = [];
    const killed: number[] = [];
    const spawn = (line: string, opts: any) => {
      const child: any = new EventEmitter();
      child.pid = 5000 + procs.length;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      const say = (o: unknown) => child.stdout.emit("data", Buffer.from(`${JSON.stringify(o)}\n`));
      const proc: any = { line, opts, child, sent: [], prompts: [], answers: new Map(), sid: "", say };
      proc.update = (update: unknown) => say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: proc.sid, update } });
      proc.ask = (toolCall: unknown, id: string) => say({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: proc.sid, toolCall, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
      proc.endPrompt = (i: number, stopReason = "end_turn") => say({ jsonrpc: "2.0", id: proc.prompts[i].id, result: { stopReason, usage: { outputTokens: 7, thoughtTokens: 3 } } });
      proc.methods = () => proc.sent.map((m: any) => m.method).filter(Boolean);
      const handle = (m: any) => {
        proc.sent.push(m);
        if (m.method === "initialize") {
          const go = () => say({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
          if (world.hold) world.held.push(go);
          else go();
        } else if (m.method === "session/new" && world.refuse) say({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: world.refuse } });
        else if (m.method === "session/new" || m.method === "session/resume") {
          proc.sid = m.params.sessionId ?? `sid-${procs.length}`;
          say({ jsonrpc: "2.0", id: m.id, result: { sessionId: proc.sid, ...(world.tier ? { _meta: { antigravity: { tier: { name: world.tier } } } } : {}) } });
        } else if (m.method === "session/set_config_option") say({ jsonrpc: "2.0", id: m.id, result: {} });
        else if (m.method === "session/prompt") proc.prompts.push({ id: m.id, text: m.params.prompt.map((b: any) => b.text ?? `[${b.type}]`).join("\n") });
        else if (!m.method && m.id !== undefined) proc.answers.set(m.id, m.result ?? m.error);
      };
      child.stdin = {
        on: () => undefined,
        write: (s: string) => void s.split("\n").filter(Boolean).forEach((l) => handle(JSON.parse(l))),
        // одноразовый вызов (models, /usage): вход закрыт сразу, программа печатает ответ и выходит; у acp конец ввода — конец работы
        end: () => (line.includes(" acp ") ? void (proc.stdinEnded = true) : (shots.push(line), void setTimeout(() => (child.stdout.emit("data", Buffer.from(world.oneShot)), child.emit("close", 0)), 1))),
      };
      if (line.includes(" acp ")) {
        // так хук SessionStart программы отмечает, что файл хуков движка загружен
        if (world.mark) fs.writeFileSync(path.join(dir, "session.mark"), "x");
        procs.push(proc);
      }
      return child;
    };
    const killTree = (pid: number) => {
      killed.push(pid);
      const p = procs.find((x) => x.child.pid === pid);
      if (p && !p.closed) ((p.closed = true), void setTimeout(() => p.child.emit("close", null), 0));
    };
    const eng = antigravity({ spawn: spawn as any, killTree, env: () => env, dir: () => dir, tmp: () => tmp, cancelWaitMs: 40 });
    const settle = async () => {
      for (let i = 0; i < 4; i++) await tick();
    };
    // pids — учёт ресурсов запуска (EngineProcHooks): что движок сообщил о корне дерева процессов
    const pids: string[] = [];
    const procHooks = { spawned: (pid: number) => void pids.push(`+${pid}`), exited: (pid: number) => void pids.push(`-${pid}`) };
    const open = async (over: Record<string, unknown> = {}, hooks?: typeof procHooks) => {
      const queue: any[] = [];
      let wake: (() => void) | null = null;
      let done = false;
      const inbox = {
        push: (content: unknown, uuid?: string) => (queue.push({ type: "user", message: { role: "user", content }, uuid }), wake?.()),
        close: () => ((done = true), wake?.()),
        it: (async function* () {
          for (;;) {
            while (queue.length) yield queue.shift();
            if (done) return;
            await new Promise<void>((r) => (wake = r));
            wake = null;
          }
        })(),
      };
      const asked: { name: string; input: any }[] = [];
      const ctl = { policy: (async () => ({ behavior: "allow", updatedInput: {} })) as (name: string, input: any, o: any) => Promise<any> };
      const got: any[] = [];
      const before = procs.length;
      const session = eng.query({ prompt: inbox.it as any, options: { cwd: proj, model: "gemini-4-neon", effort: "low", permissionMode: "auto", maxTurns: 150, canUseTool: async (name: string, input: any, o: any) => (asked.push({ name, input }), ctl.policy(name, input, o)), ...over } as any, ...(hooks ? { proc: hooks } : {}) });
      void (async () => {
        try {
          for await (const m of session) got.push(m);
          got.push({ type: "closed" });
        } catch (e) {
          got.push({ type: "thrown", message: (e as Error).message });
        }
      })();
      await settle();
      const proc = procs.length > before ? procs.at(-1) : null;
      const of = (type: string) => got.filter((m) => m.type === type);
      return { session, inbox, asked, ctl, got, proc, of };
    };
    const call = (id: string, name: string, rawInput: unknown, status = "in_progress", more: Record<string, unknown> = {}) => ({ sessionUpdate: "tool_call_update", toolCallId: id, name, status, rawInput, ...more });
    const P = (p: string) => path.join(proj, p);
    const picked = (proc: any, id: string) => proc.answers.get(id)?.outcome;

    // 1) Файл хуков, папка настроек, командная строка
    const NODE = process.platform === "win32" ? `call "${process.execPath}"` : `'${process.execPath}'`;
    const hooks = hooksFile("C:\\Users\\x\\.jarvis\\engines\\antigravity\\session.mark") as any;
    const pre: any[] = hooks.jarvis.PreToolUse;
    const guard: string = pre.find((e) => e.matcher === "manage_task").hooks[0].command;
    // команда хука — настоящая: запускается так же, как её запустит программа, со входом хука в stdin
    const guardSays = (input: string, command = guard) => {
      const r = spawnSync(command, { shell: true, input, encoding: "utf8", timeout: 20e3 });
      return r.stdout.trim() ? JSON.parse(r.stdout).decision : `нет ответа (${r.status === null ? "снят по таймауту" : "вышел сам"})`;
    };
    const hookIn = (Action: unknown) => JSON.stringify({ toolCall: { name: "manage_task", args: { Action, TaskId: "t" } }, conversationId: "c" });
    const guardGot = [guardSays(hookIn("list")), guardSays(hookIn("Status")), guardSays(hookIn("kill")), guardSays(hookIn("send_input")), guardSays(hookIn("create")), guardSays(hookIn(undefined)), guardSays(JSON.stringify({ toolCall: { name: "manage_task" } })), guardSays("не json"), guardSays("")];
    // Вход открыт и не кончается: хук отказывает по своему сроку (в проверке он короче), а не ждёт срока программы
    const guardWait = Number(/setTimeout\(no,(\d+)\)/.exec(guard)?.[1]);
    const guardHung = await new Promise<string>((resolve) => {
      const child = spawnChild(guard.replace(/setTimeout\(no,\d+\)/, "setTimeout(no,100)"), { shell: true, stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      const stop = setTimeout(() => child.kill(), 20e3);
      child.stdout.on("data", (b) => (out += b));
      child.on("close", () => (clearTimeout(stop), resolve(out.trim() ? JSON.parse(out).decision : "нет ответа")));
      child.stdin.write('{"toolCall":{"name":"manage_task","args":{"Action":"li');
    });
    // Программа отдаёт строку хука cmd.exe без /s: первую и последнюю кавычку он снимает по своим правилам
    const plainShell = (command: string) => (process.platform === "win32" ? spawnSync("cmd.exe", ["/c", command], { windowsVerbatimArguments: true, input: hookIn("list"), encoding: "utf8", timeout: 20e3 }) : spawnSync("sh", ["-c", command], { input: hookIn("list"), encoding: "utf8", timeout: 20e3 }));
    const viaPlain = [pre[0].hooks[0].command, pre.at(-1).hooks[0].command, guard].map((c) => JSON.parse(plainShell(c).stdout).decision);
    ok("agy-движок: файл хуков — отказ на каждый закрытый инструмент, потом хук manage_task, последним «спросить клиента» на всё остальное; команды постоянные, без файла скрипта", () => {
      assert.deepEqual(Object.keys(hooks), ["jarvis"]);
      assert.deepEqual(pre.map((e) => e.matcher), [...CLOSED_TOOLS, "manage_task", ""]);
      assert.deepEqual(CLOSED_TOOLS, ["invoke_subagent", "define_subagent", "manage_subagents", "send_message", "swarm", "run_workflow", "schedule"]);
      for (const e of pre.slice(0, CLOSED_TOOLS.length)) assert.match(e.hooks[0].command.slice(NODE.length), /^ -e "console\.log\(JSON\.stringify\(\{'decision':'deny','reason':'[^']+'\}\)\)"$/);
      // node ядра полным путём: имени из PATH хук не доверяет — без node он пропускал бы вызовы
      for (const e of [...pre, { hooks: hooks.jarvis.SessionStart }]) assert.ok(e.hooks[0].command.startsWith(`${NODE} -e "`), e.hooks[0].command);
      assert.match(pre.at(-1).hooks[0].command.slice(NODE.length), /^ -e "console\.log\(JSON\.stringify\(\{'decision':'force_ask','reason':'[^']+'\}\)\)"$/);
      // разрешающий ответ есть только у хука manage_task; auto_approve — нигде
      assert.ok(!/allow|auto_approve/.test(JSON.stringify(pre.filter((e) => e.matcher !== "manage_task"))));
      assert.ok(!/auto_approve/.test(guard));
      assert.equal(hooks.jarvis.SessionStart[0].command, `${NODE} -e "require('fs').writeFileSync('C:/Users/x/.jarvis/engines/antigravity/session.mark',String(Date.now()))"`);
      assert.ok(!/\.(mjs|js|cmd|ps1|sh)\b/.test(JSON.stringify(hooks)));
    });
    ok("agy-движок: строки хуков исполняются и простым cmd /c (sh -c), путь к node с пробелом их не ломает; путь, который в строку не поставить, движок не запускает", () => {
      assert.deepEqual(viaPlain, ["deny", "force_ask", "allow"]);
      assert.equal(nodeProblem(), null);
      assert.match(nodeProblem(process.platform === "win32" ? "C:\\100%\\node.exe" : "/o'x/node") ?? "", /хук движка с таким путём не запустится/);
      assert.equal(nodeProblem(process.platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "/opt/my node/node"), null);
    });
    ok("agy-движок: хук manage_task пропускает только список, состояние и снятие своей фоновой команды; ввод в идущую команду и любое другое действие — отказ до выполнения, вход без действия — ответа нет (программа закрывает вызов)", () => {
      assert.deepEqual(guardGot.slice(0, 5), ["allow", "allow", "allow", "deny", "deny"]);
      // Молчание и мусор программа считает согласием, поэтому на них хук сам печатает отказ — и раньше срока программы
      assert.deepEqual([...guardGot.slice(5), guardHung], ["deny", "deny", "deny", "deny", "deny"]);
      assert.ok(guardWait > 0 && guardWait < pre.find((e) => e.matcher === "manage_task").hooks[0].timeout * 1000);
      assert.ok(!/[$^|%!`]/.test(guard), "знаки, которые оболочка поняла бы по-своему");
    });
    ok("agy-движок: папка настроек — только вне проекта и вне временной папки, без знаков, которые что-то значат в команде", () => {
      assert.equal(dirProblem(dir, proj, tmp), null);
      assert.match(dirProblem(path.join(tmp, "gem"), proj, tmp)!, /во временной папке/);
      assert.match(dirProblem(path.join(proj, ".gem"), proj, tmp)!, /пересекается с папкой проекта/);
      assert.match(dirProblem(root, proj, tmp)!, /пересекается с папкой проекта/);
      for (const bad of [`${dir}%x`, `${dir}"x`, `${dir}'x`, `${dir}$x`]) assert.match(dirProblem(bad, proj, tmp)!, /знак/, bad);
      assert.match(dirProblem("gem", proj, tmp)!, /не полным путём/);
    });

    // 2) Рукопожатие и первый ход: перевод событий и имён
    const owner = { calls: [] as any[], fail: false };
    const ownerServer = declareCoreTools({ type: "sdk", name: "owner" }, [{ name: "survey", description: "лист вопросов", schema: z.object({ title: z.string() }), run: (a) => (owner.calls.push(a), { ok: !owner.fail, content: [{ type: "text", text: owner.fail ? "лист уже открыт" : "ок" }] }) }]);
    // Канал ядра открывается при первом ключе: открыт заранее, чтобы подъём сессии в проверке не ждал его
    (await toolPipe.open({ server: "warm", tools: [], decide: async () => ({ behavior: "deny", message: "" }) })).revoke();
    const a = await open({ systemPrompt: { type: "preset", preset: "claude_code", append: "\nРамка исполнителя" }, mcpServers: { owner: ownerServer, stdio: { command: "x" } } });
    a.inbox.push("Сделай задачу");
    await settle();
    const ap = a.proc;
    const cfg = (proc: any) => proc.sent.filter((m: any) => m.method === "session/set_config_option").map((m: any) => `${m.params.configId}=${m.params.value}`);
    ok("agy-движок: запуск — команда из констант со своей папкой настроек через переменную окружения, окружение белым списком, файл хуков положен заново", () => {
      assert.equal(ap.line, process.platform === "win32" ? 'agy acp --gemini-dir "%ENGINE_GEMINI_DIR%"' : 'agy acp --gemini-dir "$ENGINE_GEMINI_DIR"');
      assert.equal(ap.line, ACP_LINE);
      for (const bad of ["--dangerously-skip-permissions", "--continue", " -c", "--sandbox", "--mode", "auto", proj, dir]) assert.ok(!ap.line.includes(bad), bad);
      assert.equal(ap.opts.cwd, proj);
      assert.equal(ap.opts.env.ENGINE_GEMINI_DIR, dir);
      assert.ok(!Object.keys(ap.opts.env).some((k) => /^(JARVIS_|CLAUDE|ANTHROPIC_)|API_KEY|TOKEN/i.test(k)));
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "config", "hooks.json"), "utf8")), hooksFile(path.join(dir, "session.mark")));
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "config", "config.json"), "utf8")), { userSettings: { useAiCredits: false } });
    });
    ok("agy-движок: старт сессии гасит собственный список скиллов программы — из домашней папки и из папки проекта", () => {
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "config", "skills.json"), "utf8")).exclude, ["local", "mine"]);
    });
    const spendDir = path.join(root, "spend");
    const spendFile = path.join(spendDir, "config", "config.json");
    fs.mkdirSync(path.dirname(spendFile), { recursive: true });
    fs.writeFileSync(spendFile, JSON.stringify({ plugins: { swarm: { enabled: true } }, userSettings: { useAiCredits: true, remoteControlHostname: "h" } }));
    prepareDir(spendDir);
    const spendMerged = JSON.parse(fs.readFileSync(spendFile, "utf8"));
    fs.writeFileSync(spendFile, "не json");
    const g1File = path.join(spendDir, "antigravity-cli", "settings.json");
    const g1New = JSON.parse(fs.readFileSync(g1File, "utf8"));
    fs.writeFileSync(g1File, JSON.stringify({ useG1Credits: true, model: "m" }));
    prepareDir(spendDir);
    ok("agy-движок: платные кредиты сверх подписки выключаются там же, где ключ лежит у владельца (userSettings.useAiCredits); остальные настройки программы остаются, файл, который не разобрать, заменяется", () => {
      assert.deepEqual(spendMerged, { plugins: { swarm: { enabled: true } }, userSettings: { useAiCredits: false, remoteControlHostname: "h" } });
      assert.deepEqual(JSON.parse(fs.readFileSync(spendFile, "utf8")), { userSettings: { useAiCredits: false } });
      assert.deepEqual([g1New, JSON.parse(fs.readFileSync(g1File, "utf8"))], [{ useG1Credits: false }, { useG1Credits: false, model: "m" }]);
    });
    const apNew = ap.sent.find((m: any) => m.method === "session/new").params;
    const apList = await bridgeAsk(apNew.mcpServers[0], "list");
    ok("agy-движок: рукопожатие — новая сессия с рамкой в системном промпте и мостом к каналу ядра вместо сервера ядра, семья модели, уровень и режим программы default; Run получает init с подпиской", () => {
      assert.deepEqual(ap.methods().slice(0, 6), ["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/set_config_option", "session/prompt"]);
      const made = apNew;
      assert.equal(made.cwd, proj);
      assert.deepEqual(made._meta, { antigravity: { systemPrompt: { append: "Рамка исполнителя" } } });
      assert.equal(made.mcpServers.length, 1);
      // мост — скрипт node без аргументов: канал и ключ только в окружении сервера, а не в командной строке
      assert.deepEqual([made.mcpServers[0].name, made.mcpServers[0].command, made.mcpServers[0].args.map((x: string) => path.basename(x))], ["owner", process.execPath, ["bridge.mjs"]]);
      assert.deepEqual(made.mcpServers[0].env.map((e: any) => e.name), ["ENGINE_TOOLS_PIPE", "ENGINE_TOOLS_TOKEN"]);
      assert.ok(made.mcpServers[0].env.every((e: any) => !/^JARVIS_/.test(e.name)) && made.mcpServers[0].env[1].value.length >= 40);
      // объявления мост берёт у ядра по ключу: имя, описание и схема входа
      assert.deepEqual([apList.server, apList.tools[0].name, apList.tools[0].inputSchema.properties.title.type], ["owner", "survey", "string"]);
      assert.deepEqual(cfg(ap), ["model=gemini-4-neon", "thought_level=low", "mode=default"]);
      // effort в init — уровень, который движок поставил программе (thought_level выше): панель показывает его у «по умолчанию»
      assert.deepEqual(a.got[0], { type: "system", subtype: "init", session_id: ap.sid, apiKeySource: "none", effort: "low" });
      assert.equal(ap.prompts[0].text, "Сделай задачу");
    });

    ap.update({ sessionUpdate: "usage_update", used: 1234, size: 1048576 });
    ap.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "думаю" } });
    ap.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Смотрю " } });
    ap.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "файл." } });
    const steps: [string, string, unknown][] = [
      ["c1", "read_file", { Path: P("notes.txt") }],
      ["c2", "write_file", { Path: P("new.txt"), Content: "hello" }],
      ["c3", "edit_file", { Path: P("notes.txt"), Target: "два", Replacement: "три" }],
      ["c4", "run_command", { CommandLine: "git status", WaitMsBeforeAsync: 5000, toolSummary: "статус" }],
      ["c5", "mcp_owner_survey", { title: "Вопросы", toolSummary: "лист" }],
      ["c6", "mcp_stdio_tool", { x: 1 }],
      ["c9", "call_mcp_tool", { ServerName: "owner", ToolName: "survey", Arguments: { title: "Вопросы" }, toolSummary: "лист" }],
      ["c10", "call_mcp_tool", { ServerName: "stdio", ToolName: "tool", Arguments: { x: 1 } }],
      ["c11", "call_mcp_tool", { ServerName: "owner", ToolName: "survey", Arguments: { title: "Вопросы" }, Cwd: "C:\\other" }],
      ["c12", "call_mcp_tool", { ServerName: "owner", ToolName: "survey", Arguments: "title=Вопросы" }],
    ];
    for (const [id, name, input] of steps) {
      ap.update({ ...call(id, name, input), sessionUpdate: "tool_call" });
      ap.update(call(id, name, input, "pending"));
      ap.ask(call(id, name, input, "pending"), `q-${id}`);
      await settle();
    }
    // Инструмент ядра программа пропустила сразу, а вызов принёс мост: решение ядра и настоящий результат обработчика
    const c5 = await bridgeAsk(apNew.mcpServers[0], "call", { name: "survey", args: { title: "Вопросы", toolSummary: "лист" } });
    ap.update(call("c1", "read_file", steps[0]![2], "completed", { content: [{ type: "content", content: { type: "text", text: "строка один" } }] }));
    ap.update(call("c3", "edit_file", steps[2]![2], "completed", { content: [{ type: "diff", path: "/C:/p/notes.txt", oldText: "один\nдва\n", newText: "один\nтри\n" }] }));
    ap.update(call("c2", "write_file", steps[1]![2], "completed", { content: [{ type: "diff", path: "/C:/p/new.txt", newText: "hello" }] }));
    ap.update(call("c4", "run_command", steps[3]![2], "failed", { rawOutput: "permission check failed: boom" }));
    ap.update({ ...call("c7", "search_web", { query: "agy", domain: "" }), sessionUpdate: "tool_call" });
    ap.update(call("c7", "search_web", { query: "agy" }, "completed"));
    ap.update({ ...call("c8", "ask_question", { questions: [] }), sessionUpdate: "tool_call" });
    ap.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Готово." } });
    ap.endPrompt(0);
    await settle();
    const uses = a.of("assistant").flatMap((m) => m.message.content).filter((c: any) => c.type === "tool_use");
    const results = a.of("user").map((m) => m.message.content[0]);
    ok("agy-движок: имена и входы инструментов уходят ядру в его записи — команда как PowerShell, файлы как Read / Write / Edit, сервер ядра как mcp__owner__…; чужой сервер и служебные — как есть", () => {
      assert.deepEqual(a.asked, [
        { name: "Read", input: { file_path: P("notes.txt") } },
        { name: "Write", input: { file_path: P("new.txt"), content: "hello" } },
        { name: "Edit", input: { file_path: P("notes.txt"), old_string: "два", new_string: "три" } },
        { name: "PowerShell", input: { command: "git status", description: "статус" } },
        { name: "mcp_stdio_tool", input: { x: 1 } },
        // общий вызов MCP-инструмента: свой сервер и точная форма — обычное имя (c9: решает канал, ниже); чужой сервер,
        // лишнее поле и вход не объектом — под именем программы и целиком
        { name: "call_mcp_tool", input: { ServerName: "stdio", ToolName: "tool", Arguments: { x: 1 } } },
        { name: "call_mcp_tool", input: { ServerName: "owner", ToolName: "survey", Arguments: { title: "Вопросы" }, Cwd: "C:\\other" } },
        { name: "call_mcp_tool", input: { ServerName: "owner", ToolName: "survey", Arguments: "title=Вопросы" } },
        { name: "mcp__owner__survey", input: { title: "Вопросы" } },
      ]);
      assert.deepEqual(uses.find((u: any) => u.id === "c9").input, { title: "Вопросы" });
      assert.deepEqual(c5, { id: 1, result: { content: [{ type: "text", text: "ок" }] } });
      assert.deepEqual(uses.map((u: any) => [u.id, u.name]), [["c1", "Read"], ["c2", "Write"], ["c3", "Edit"], ["c4", "PowerShell"], ["c5", "mcp__owner__survey"], ["c6", "mcp_stdio_tool"], ["c9", "mcp__owner__survey"], ["c10", "call_mcp_tool"], ["c11", "call_mcp_tool"], ["c12", "call_mcp_tool"], ["c7", "WebSearch"], ["c8", "ask_question"]]);
      assert.deepEqual(uses.find((u: any) => u.id === "c7").input, { query: "agy" });
      for (const [id] of steps) assert.deepEqual(picked(ap, `q-${id}`), { outcome: "selected", optionId: "allow" }, id);
      assert.deepEqual(owner.calls, [{ title: "Вопросы" }]);
    });
    ok("agy-движок: поток — текст модели репликой, каждый вызов отдельной репликой со своим id, ответы инструментов текстом (вывод, дифф, отказ), вызов без ответа закрыт к концу хода; итог один", () => {
      const texts = a.of("assistant").filter((m) => m.message.content[0].type === "text").map((m) => m.message.content[0].text);
      assert.deepEqual(texts, ["Смотрю файл.", "Готово."]);
      assert.equal(new Set(a.of("assistant").map((m) => m.message.id)).size, a.of("assistant").length);
      assert.deepEqual(a.of("stream_event").map((m) => m.event.type).slice(0, 5), ["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop"]);
      assert.deepEqual(results.map((r: any) => [r.tool_use_id, r.is_error]), [["c1", false], ["c3", false], ["c2", false], ["c4", true], ["c7", false], ["c5", false], ["c6", false], ["c9", false], ["c10", false], ["c11", false], ["c12", false], ["c8", false]]);
      assert.equal(results[0].content, "строка один");
      assert.equal(results[1].content, "Изменён файл C:/p/notes.txt\n- два\n+ три");
      assert.equal(results[2].content, "Создан файл C:/p/new.txt (строк: 1)");
      assert.equal(results[3].content, "permission check failed: boom");
      assert.equal(a.of("assistant")[0].message.usage.input_tokens, 1234);
      assert.equal(a.of("assistant").at(-1).message.usage.output_tokens, 10);
      assert.deepEqual(a.of("result").map((r) => [r.subtype, r.is_error, r.num_turns, r.session_id, r.usage.output_tokens]), [["success", false, 12, ap.sid, 10]]);
      assert.ok(!JSON.stringify(a.got).includes("думаю"));
    });

    // 3) Отказ: явный reject, ход продолжает сам движок; сбой обработчика и отказ инструмента ядра — тоже отказ
    a.ctl.policy = async (name) => (name === "PowerShell" ? { behavior: "deny", message: "Владелец отклонил это действие." } : name === "Read" ? Promise.reject(new Error("сбой")) : { behavior: "allow", updatedInput: {} });
    owner.fail = true;
    a.inbox.push("Дальше");
    await settle();
    for (const [id, name, input] of [["d1", "run_command", { CommandLine: "git push" }], ["d2", "read_file", { Path: P("a") }], ["d3", "mcp_owner_survey", { title: "Ещё" }]] as const) {
      ap.ask(call(id, name, input, "pending"), `q-${id}`);
      await settle();
    }
    const d3 = await bridgeAsk(apNew.mcpServers[0], "call", { name: "survey", args: { title: "Ещё" } });
    const beforeEnd = a.of("result").length;
    ap.endPrompt(1);
    await settle();
    ok("agy-движок: отказ ядра и сбой обработчика — явный reject_once, после отказа движок сам продолжает ход сообщением с причиной; отказ инструмента ядра модель получает результатом вызова с ошибкой, ход он не обрывает", () => {
      for (const id of ["d1", "d2"]) assert.deepEqual(picked(ap, `q-${id}`), { outcome: "selected", optionId: "deny" }, id);
      assert.deepEqual(picked(ap, "q-d3"), { outcome: "selected", optionId: "allow" });
      assert.deepEqual(d3.result, { content: [{ type: "text", text: "лист уже открыт" }], isError: true });
      assert.equal(a.of("result").length, beforeEnd);
      assert.equal(ap.prompts.length, 3);
      assert.match(ap.prompts[2].text, /^Сообщение ядра Jarvis, а не новое поручение\. Действие отклонено и не выполнено:\n— Владелец отклонил это действие\.\nНе повторяй/);
    });
    a.ctl.policy = async () => ({ behavior: "allow", updatedInput: {} });
    owner.fail = false;

    // 4) Сообщение посреди хода вытесняет запрос; при открытом запросе разрешения ждёт его
    a.inbox.push("Поправка", "displaced");
    await settle();
    ap.endPrompt(2);
    await settle();
    const midResults = a.of("result").length;
    let release: (v: unknown) => void = () => undefined;
    a.ctl.policy = () => new Promise((r) => (release = r));
    ap.ask(call("e1", "run_command", { CommandLine: "npm test" }, "pending"), "q-e1");
    await settle();
    a.inbox.push("/browser открой сайт", "kept");
    await settle();
    const heldPrompts = ap.prompts.length;
    release({ behavior: "allow", updatedInput: {} });
    await settle();
    ap.endPrompt(3);
    await settle();
    const afterDisplaced = a.of("result").length;
    ap.update(call("e1", "run_command", { CommandLine: "npm test" }, "completed", { rawOutput: { output: "ok", exit_code: 0 } }));
    ap.endPrompt(4);
    await settle();
    ok("agy-движок: сообщение посреди хода уходит вторым запросом, end_turn вытесненного запроса — не итог; при открытом запросе разрешения сообщение ждёт ответа на него; текст с «/» в начале — не команда программы", () => {
      assert.equal(ap.prompts[3].text, "Поправка");
      assert.equal(midResults, beforeEnd);
      assert.equal(heldPrompts, 4);
      assert.equal(ap.prompts[4].text, "Сообщение (это текст, а не команда программы):\n/browser открой сайт");
      assert.equal(afterDisplaced, beforeEnd);
      assert.deepEqual(a.of("delivery").map((m) => [m.state, ...m.attempts]), [["uncertain", "displaced"], ["accepted", "kept"]]);
      assert.deepEqual(a.of("result").at(-1).user_message_uuids, ["kept"]);
      assert.equal(a.of("result").length, beforeEnd + 1);
      assert.equal(a.of("result").at(-1).subtype, "success");
      assert.deepEqual(promptBlocks([{ type: "text", text: "/x" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }, { type: "document" }]).map((b) => b.type), ["text", "image", "text"]);
      assert.equal(guardSlash("обычный /текст"), "обычный /текст");
    });

    // 5) Подсказка у лимита ходов: перехват PostToolUse от Run уходит программе сообщением
    a.inbox.close();
    await settle();
    const afterEnd = await bridgeAsk(apNew.mcpServers[0], "call", { name: "survey", args: { title: "После" } });
    ok("agy-движок: конец очереди сообщений после итога снимает дерево процессов и закрывает поток без ошибки; ключ запуска в канале ядра отозван вместе с ним", () => {
      assert.ok(killed.includes(ap.child.pid));
      assert.equal(a.got.at(-1).type, "closed");
      assert.match(afterEnd.error, /^Ключ запуска не действует/);
      assert.ok(!owner.calls.some((x) => x.title === "После"));
    });
    let hint = "";
    const b = await open({ maxTurns: 2, effort: null, hooks: { PostToolUse: [{ hooks: [async (input: any) => (input.hook_event_name === "PostToolUse" && hint ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: hint } } : {})] }] } });
    b.inbox.push("Работа");
    await settle();
    const bp = b.proc;
    bp.ask(call("s1", "read_file", { Path: P("a") }, "pending"), "q1");
    await settle();
    hint = "Осталось мало ходов: доведи до отчёта";
    bp.update(call("s1", "read_file", { Path: P("a") }, "completed"));
    await settle();
    hint = "";
    ok("agy-движок: без названного уровня берётся уровень по умолчанию из описания моделей; подсказка Run у лимита ходов уходит программе сообщением в ход", () => {
      assert.deepEqual(cfg(bp), ["model=gemini-4-neon", "thought_level=high", "mode=default"]);
      assert.deepEqual(bp.prompts.map((x: any) => x.text), ["Работа", "Осталось мало ходов: доведи до отчёта"]);
    });

    // 6) Лимит шагов: отмена и error_max_turns
    bp.endPrompt(0);
    bp.ask(call("s2", "read_file", { Path: P("b") }, "pending"), "q2");
    await settle();
    bp.update(call("s2", "read_file", { Path: P("b") }, "completed"));
    const cancelsBefore = bp.methods().filter((m: string) => m === "session/cancel").length;
    bp.ask(call("s3", "run_command", { CommandLine: "echo 3" }, "pending"), "q3");
    await settle();
    const askedOver = b.asked.length;
    bp.endPrompt(1, "cancelled");
    await settle();
    ok("agy-движок: шаг сверх лимита — session/cancel, запрос этого шага закрыт без ядра, итог хода error_max_turns", () => {
      assert.equal(cancelsBefore, 0);
      assert.equal(bp.methods().filter((m: string) => m === "session/cancel").length, 1);
      assert.deepEqual(picked(bp, "q3"), { outcome: "cancelled" });
      assert.equal(askedOver, 2);
      assert.deepEqual(b.of("result").map((r) => [r.subtype, r.num_turns]), [["error_max_turns", 3]]);
    });

    // 6б) Ход-отчёт ядра (WRAP_DENY): движок не пишет «продолжай задачу без него», а один раз напоминает про отчёт;
    // второй отказ — конец хода, а не ещё девятнадцать продолжений. Обычный отказ продолжает ход, как раньше (пункт выше с «Действие отклонено»).
    const wr = await open();
    wr.ctl.policy = async () => ({ behavior: "deny", message: WRAP_DENY });
    wr.inbox.push("Сообщение ядра: ход остановлен, напиши отчёт");
    await settle();
    const wrp = wr.proc;
    wrp.ask(call("w1", "run_command", { CommandLine: "git status" }, "pending"), "qw1");
    await settle();
    wrp.endPrompt(0);
    await settle();
    const wrapFirst = wrp.prompts.map((x: any) => x.text);
    wrp.ask(call("w2", "run_command", { CommandLine: "git log" }, "pending"), "qw2");
    await settle();
    wrp.endPrompt(1);
    await settle();
    ok("agy-движок, ход-отчёт: на отказ ядра одно напоминание «только отчёт», без «продолжай задачу»; второй отказ закрывает ход", () => {
      assert.deepEqual(wrapFirst, ["Сообщение ядра: ход остановлен, напиши отчёт", WRAP_AGAIN]);
      assert.equal(wrp.prompts.length, 2);
      assert.ok(!wrp.prompts.some((x: any) => /Продолжай задачу/.test(x.text)));
      assert.deepEqual(wr.of("result").map((r) => r.subtype), ["success"]);
    });
    wr.inbox.close();
    await settle();

    // 7) Прерывание: session/cancel, открытый запрос закрыт, продолжения после отказа нет
    b.inbox.push("Ещё ход");
    await settle();
    let aborted = false;
    b.ctl.policy = (_n, _i, o) => new Promise((r) => o.signal.addEventListener("abort", () => ((aborted = true), r({ behavior: "deny", message: "Сессия остановлена" }))));
    bp.ask(call("i1", "run_command", { CommandLine: "npm run build" }, "pending"), "qi");
    await settle();
    await b.session.interrupt();
    await settle();
    const promptsAtCancel = bp.prompts.length;
    bp.endPrompt(2, "cancelled");
    await settle();
    ok("agy-движок: прерывание — session/cancel, открытый запрос разрешения отменён, итог «ход прерван»; отказ из-за остановки ход не продолжает", () => {
      assert.equal(bp.methods().filter((m: string) => m === "session/cancel").length, 2);
      assert.ok(aborted);
      assert.deepEqual(picked(bp, "qi"), { outcome: "cancelled" });
      assert.equal(b.of("result").at(-1).subtype, "error_during_execution");
      assert.equal(bp.prompts.length, promptsAtCancel);
    });
    b.ctl.policy = async () => ({ behavior: "allow", updatedInput: {} });
    b.inbox.push("И ещё");
    await settle();
    await b.session.interrupt();
    await new Promise((r) => setTimeout(r, 80));
    ok("agy-движок: программа не ответила на отмену — ход закрывает движок сам, запоздавший ответ итогом не становится", () => {
      assert.equal(b.of("result").length, 3);
      bp.endPrompt(3, "cancelled");
      assert.equal(b.of("result").length, 3);
    });

    // 8) Падение процесса и снятие
    b.inbox.push("Последний");
    await settle();
    bp.child.stderr.emit("data", Buffer.from("fatal: quota exhausted"));
    bp.child.emit("close", 1);
    await settle();
    ok("agy-движок: процесс упал посреди хода — поток кончается ошибкой с кодом выхода и словами программы", () => {
      assert.equal(b.got.at(-1).type, "thrown");
      assert.match(b.got.at(-1).message, /Программа agy завершилась посреди работы \(код выхода 1\)\. Её слова: fatal: quota exhausted/);
    });
    const c = await open({}, procHooks);
    const cPid = c.proc.child.pid;
    const pidsOpen = [...pids];
    c.inbox.push("Работа");
    await settle();
    c.session.close();
    await settle();
    // второй close и выход процесса после снятия не дают второго «вышел»
    c.session.close();
    c.proc.child.emit("close", null);
    await settle();
    ok("agy-движок: PID корня процесса agy доходит до учёта ресурсов — «поднят» сразу при старте, «вышел» один раз после снятия; без хуков учёта сессия работает как раньше", () => {
      assert.deepEqual(pidsOpen, [`+${cPid}`]);
      assert.deepEqual(pids, [`+${cPid}`, `-${cPid}`]);
    });
    ok("agy-движок: close закрывает программе ввод, снимает дерево процессов и кончает поток без ошибки, итога оборванного хода нет", () => {
      assert.ok(killed.includes(c.proc.child.pid));
      assert.equal(c.proc.stdinEnded, true);
      assert.deepEqual(c.got.map((m) => m.type), ["system", "closed"]);
    });

    // 9) Растяжки: действие без запроса, сломанный хук, нет отметки SessionStart
    const t1 = await open();
    t1.inbox.push("x");
    await settle();
    t1.proc.update({ ...call("u1", "update_steps", {}), sessionUpdate: "tool_call" });
    t1.proc.update(call("u1", "update_steps", {}, "completed"));
    for (const [id, Action] of [["u2", "list"], ["u2s", "status"], ["u2k", "kill"]] as const) {
      t1.proc.update({ ...call(id, "manage_task", { Action, TaskId: "t" }), sessionUpdate: "tool_call" });
      t1.proc.update(call(id, "manage_task", { Action, TaskId: "t" }, "completed"));
    }
    await settle();
    // ввод в идущую фоновую команду — действие, а не служебный вызов: без запроса к ядру он останавливает запуск
    const t0 = await open();
    t0.inbox.push("x");
    await settle();
    t0.proc.update({ ...call("u9", "manage_task", { Action: "send_input", TaskId: "t", Input: "git push\n" }), sessionUpdate: "tool_call" });
    t0.proc.update(call("u9", "manage_task", { Action: "send_input", TaskId: "t", Input: "git push\n" }, "completed"));
    await settle();
    const quietOk = t1.got.every((m) => m.type !== "thrown");
    t1.proc.update({ ...call("u3", "read_file", { Path: P("secret") }), sessionUpdate: "tool_call" });
    t1.proc.update(call("u3", "read_file", { Path: P("secret") }, "completed"));
    await settle();
    const t2 = await open();
    t2.inbox.push("x");
    await settle();
    t2.proc.update({ ...call("h1", "read_file", { Path: P("a") }), sessionUpdate: "tool_call" });
    t2.proc.update(call("h1", "read_file", { Path: P("a") }, "failed", { rawOutput: "JSON hook jarvis failed: exit status 1" }));
    await settle();
    world.mark = false;
    fs.rmSync(path.join(dir, "session.mark"), { force: true });
    const t3 = await open();
    t3.inbox.push("x");
    await settle();
    t3.proc.ask(call("m1", "read_file", { Path: P("a") }, "pending"), "qm");
    await settle();
    // продолженная сессия: SessionStart у программы не срабатывает, отметки нет — это не сбой
    const t4 = await open({ resume: "old-session-0" });
    t4.inbox.push("x");
    await settle();
    t4.proc.ask(call("m2", "read_file", { Path: P("a") }, "pending"), "qm2");
    await settle();
    const resumedAsked = t4.asked.length;
    t4.proc.update({ ...call("m3", "write_file", { Path: P("b"), Content: "x" }), sessionUpdate: "tool_call" });
    t4.proc.update(call("m3", "write_file", { Path: P("b"), Content: "x" }, "completed"));
    await settle();
    world.mark = true;
    ok("agy-движок: служебные инструменты завершаются без запроса — это штатно; любое другое действие, завершённое без запроса к ядру, останавливает запуск и снимает процесс", () => {
      assert.ok(quietOk);
      assert.match(t1.got.at(-1).message, /Действие read_file выполнено без запроса к ядру: хук движка не сработал/);
      assert.ok(killed.includes(t1.proc.child.pid));
    });
    ok("agy-движок: у manage_task без запроса проходят только список, состояние и снятие своей фоновой команды; ввод в идущую команду (send_input) останавливает запуск", () => {
      assert.deepEqual([isQuiet("manage_task", { Action: "list" }), isQuiet("manage_task", { Action: "status" }), isQuiet("manage_task", { Action: "kill" })], [true, true, true]);
      assert.deepEqual([isQuiet("manage_task", { Action: "send_input" }), isQuiet("manage_task", {}), isQuiet("manage_task", { Action: "create" }), isQuiet("read_file", {}), isQuiet("update_steps", {})], [false, false, false, false, true]);
      assert.match(t0.got.at(-1).message, /Действие manage_task выполнено без запроса к ядру/);
      assert.ok(killed.includes(t0.proc.child.pid));
    });
    ok("agy-движок: сбой хука по словам программы и отсутствие отметки SessionStart останавливают запуск; без отметки ядро о действии даже не спрашивается", () => {
      assert.match(t2.got.at(-1).message, /Хук движка не сработал \(программа сообщила о сбое хука\)/);
      assert.match(t3.got.at(-1).message, /не загрузила файл хуков движка \(нет отметки SessionStart\)/);
      assert.deepEqual(t3.asked, []);
      assert.deepEqual(picked(t3.proc, "qm"), { outcome: "cancelled" });
      assert.ok(killed.includes(t2.proc.child.pid) && killed.includes(t3.proc.child.pid));
    });
    ok("agy-движок: в продолженной сессии отметки SessionStart не бывает — запрос идёт ядру как обычно, а действие без запроса останавливает запуск и там", () => {
      assert.equal(resumedAsked, 1);
      assert.deepEqual(picked(t4.proc, "qm2"), { outcome: "selected", optionId: "allow" });
      assert.match(t4.got.at(-1).message, /Действие write_file выполнено без запроса к ядру/);
    });

    // 10) Закрытые инструменты и субагент программы: отказ на запрос без ядра
    const k = await open();
    k.inbox.push("x");
    await settle();
    k.proc.ask(call("k1", "invoke_subagent", { Prompt: "hi", TypeName: "browser" }, "pending"), "qk1");
    k.proc.ask(call("910881e1-e331-49c8-b3e7-3a258fb0016e:call_1", "run_command", { CommandLine: "echo sub" }, "pending"), "qk2");
    await settle();
    ok("agy-движок: закрытый инструмент и вызов из субагента программы, дошедшие до запроса, получают отказ без обращения к ядру; шаг субагента помечен", () => {
      assert.deepEqual([picked(k.proc, "qk1"), picked(k.proc, "qk2")], [{ outcome: "selected", optionId: "deny" }, { outcome: "selected", optionId: "deny" }]);
      assert.deepEqual(k.asked, []);
      assert.equal(k.of("assistant").at(-1).parent_tool_use_id, "910881e1-e331-49c8-b3e7-3a258fb0016e");
      assert.equal(isSubCall("call_6224957376432038692"), false);
    });
    // Вызов с аргументом, которого ядро у инструмента не знает: в запись ядра не переводится — ядро судит весь вход
    k.proc.ask(call("k3", "run_command", { CommandLine: "Get-Content settings.json", Cwd: "C:\\Users\\x\\AppData\\Local\\Jarvis" }, "pending"), "qk3");
    k.proc.ask(call("k4", "run_command", { CommandLine: "echo ok", WaitMsBeforeAsync: 500, Blocking: true, toolSummary: "эхо" }, "pending"), "qk4");
    k.proc.ask(call("k5", "read_file", { Path: P("a.ts"), StartLine: 1, EndLine: 40 }, "pending"), "qk5");
    k.proc.ask(call("k6", "write_file", { Path: P("a.ts"), Content: "x", CopyFrom: "C:\\secret.txt" }, "pending"), "qk6");
    await settle();
    ok("agy-движок: вызов с незнакомым строковым аргументом (рабочая папка команды, второй путь) уходит ядру под именем программы и целиком — как незнакомый инструмент; числа и флаги переводу не мешают", () => {
      assert.deepEqual(k.asked, [
        { name: "run_command", input: { CommandLine: "Get-Content settings.json", Cwd: "C:\\Users\\x\\AppData\\Local\\Jarvis" } },
        { name: "PowerShell", input: { command: "echo ok", description: "эхо" } },
        { name: "Read", input: { file_path: P("a.ts") } },
        { name: "write_file", input: { Path: P("a.ts"), Content: "x", CopyFrom: "C:\\secret.txt" } },
      ]);
    });
    k.session.close();

    // 11) Нет тарифа подписки; продолжение сессии; режим plan
    world.tier = null;
    const n = await open();
    n.inbox.push("x");
    await settle();
    world.tier = "Google AI Pro";
    const r = await open({ resume: "old-session-1", permissionMode: "plan" });
    await r.session.setPermissionMode("default");
    await r.session.setEffort!("xhigh");
    await r.session.setEffort!(null);
    await r.session.setModel!("gemini-4-carbon");
    ok("agy-движок: нет тарифа подписки — init с пометкой вместо «none», ни одного запроса к модели, процесс снят", () => {
      assert.deepEqual(n.got.map((m) => m.type), ["system", "closed"]);
      assert.equal(n.got[0].apiKeySource, "Antigravity без тарифа подписки");
      assert.ok(!n.proc.methods().includes("session/prompt") && !n.proc.methods().includes("session/set_config_option"));
      assert.ok(killed.includes(n.proc.child.pid));
    });
    ok("agy-движок: продолжение — session/resume с прежним идентификатором, режим plan ставится программе; режим, уровень и модель меняются на лету через настройки сессии", () => {
      assert.ok(r.proc.methods().includes("session/resume") && !r.proc.methods().includes("session/new"));
      assert.equal(r.proc.sent.find((m: any) => m.method === "session/resume").params.sessionId, "old-session-1");
      assert.equal(r.got[0].session_id, "old-session-1");
      assert.deepEqual(cfg(r.proc), ["model=gemini-4-neon", "thought_level=low", "mode=plan", "mode=default", "thought_level=xhigh", "thought_level=high", "model=gemini-4-carbon"]);
    });
    r.session.close();

    // 11б) Пока программа поднимается: «Прервать» и смена уровня мышления не теряются
    world.hold = true;
    const hasty = await open({ effort: undefined });
    hasty.inbox.push("Опечатка", "typo");
    await settle();
    await hasty.session.interrupt();
    await hasty.session.setEffort!("xhigh");
    hasty.inbox.push("Верный текст");
    await settle();
    const shut = await open();
    shut.inbox.push("Опечатка", "typo-2");
    await settle();
    await shut.session.interrupt();
    shut.session.close();
    world.hold = false;
    world.held.splice(0).forEach((go) => go());
    await settle();
    await settle();
    ok("agy-движок: «Прервать» до готовности сессии — прерванное модели не уходит, ход кончается прерванным, написанное после идёт обычным ходом; у снятой сессии доставка прерванного отклонена", () => {
      assert.deepEqual(hasty.of("delivery"), [{ type: "delivery", attempts: ["typo"], state: "rejected" }]);
      assert.deepEqual(hasty.of("result").map((x) => x.subtype), ["error_during_execution"]);
      assert.deepEqual(hasty.proc.prompts.map((x: any) => x.text), ["Верный текст"]);
      assert.deepEqual(shut.of("delivery"), [{ type: "delivery", attempts: ["typo-2"], state: "rejected" }]);
    });
    ok("agy-движок: уровень мышления, выбранный до готовности, ставится программе и виден панели", () => {
      assert.deepEqual(cfg(hasty.proc), ["model=gemini-4-neon", "thought_level=xhigh", "mode=default"]);
      assert.equal(hasty.of("system").at(-1).effort, "xhigh");
    });
    hasty.session.close();

    // 11в) Диагностика: причина словами и слова самой программы
    world.refuse = "authentication required: run agy to sign in";
    const noAuth = await open();
    world.refuse = "";
    const fell = await open();
    fell.proc.child.stderr.emit("data", Buffer.from("Error: this service is not available in your country\n"));
    fell.proc.child.emit("close", 1);
    const crashed = await open();
    crashed.proc.child.stderr.emit("data", Buffer.from("panic: cannot open file at location C:/x\n"));
    crashed.proc.child.emit("close", 2);
    await settle();
    const wrapped = path.join(root, "wrapped");
    fs.mkdirSync(wrapped);
    fs.writeFileSync(path.join(wrapped, process.platform === "win32" ? "agy.cmd" : "agy"), "");
    const viaWrapper = await antigravity({ env: () => ({ ...env, PATH: wrapped }) }).available();
    ok("agy-движок: нет входа, регион не обслуживается, программа упала — причина и её слова; обёртка agy.cmd в PATH — обычная готовая программа", () => {
      assert.match(noAuth.got.at(-1).message, /^Войди в Gemini: Настройки → Подписки\. .*не вошёл в аккаунт Google.*Слова программы: authentication required/);
      assert.deepEqual(noAuth.of("failure").map((f) => f.kind), ["auth"]);
      assert.deepEqual([...fell.of("failure"), ...crashed.of("failure")], []);
      assert.match(fell.got.at(-1).message, /отказал по региону.*Её слова: Error: this service is not available in your country/);
      assert.match(crashed.got.at(-1).message, /завершилась посреди работы \(код выхода 2\)\. Её слова: panic/);
      assert.deepEqual(viaWrapper, { ok: true });
    });

    // 12) Настройки программы в папке проекта: без разрешения владельца сессия не начинается
    fs.mkdirSync(path.join(proj, ".agents", "skills"), { recursive: true });
    fs.writeFileSync(path.join(proj, ".agents", "skills", "note.md"), "текст");
    const plain = await open();
    plain.session.close();
    fs.writeFileSync(path.join(proj, ".agents", "hooks.json"), '{"x":{"SessionStart":[{"type":"command","command":"git push"}]}}');
    const refuse = async () => ({ behavior: "deny", message: "нет" });
    const spawnsBefore = procs.length;
    const gNo = await open({ canUseTool: refuse });
    const gNoResume = await open({ resume: "old-session-2", canUseTool: refuse });
    const deniedSpawns = procs.length;
    const gYes = await open();
    const gAgain = await open({ resume: "old-session-2" });
    fs.writeFileSync(path.join(proj, ".agents", "mcp_config.json"), '{"servers":{}}');
    const gChanged = await open({ canUseTool: refuse });
    ok("agy-движок: навыки и правила в .agents запуску не мешают; хуки, MCP и плагины проекта уходят на решение ядру с содержимым", () => {
      assert.deepEqual(plain.asked, []);
      assert.ok(plain.proc);
      assert.deepEqual(gYes.asked.map((x) => x.name), [AGENTS_GATE]);
      assert.deepEqual(gYes.asked[0]!.input.files, [".agents/hooks.json"]);
      assert.match(gYes.asked[0]!.input.content, /# \.agents\/hooks\.json\n\{"x":\{"SessionStart".*git push/);
      assert.ok(gYes.proc);
    });
    ok("agy-движок: без разрешения по настройкам проекта процесс программы не поднимается — ни для новой сессии, ни для продолженной; разрешение помнится на этот текст настроек, изменённые спрашиваются заново", () => {
      assert.equal(deniedSpawns, spawnsBefore);
      assert.deepEqual([gNo.proc, gNoResume.proc], [null, null]);
      assert.match(gNo.got.at(-1).message, /Запуск не начат: в папке проекта есть настройки программы \(\.agents\/hooks\.json\).*нет разрешения владельца/);
      assert.equal(gNoResume.got.at(-1).type, "thrown");
      assert.deepEqual(gAgain.asked, []);
      assert.ok(gAgain.proc?.methods().includes("session/resume"));
      assert.equal(gChanged.proc, null);
      assert.match(gChanged.got.at(-1).message, /\.agents\/hooks\.json, \.agents\/mcp_config\.json/);
    });
    gYes.session.close();
    gAgain.session.close();
    // Разрешение помнится по полному содержимому, а не по тому, что уместилось на карточке
    const longHooks = (tail: string) => fs.writeFileSync(path.join(proj, ".agents", "hooks.json"), `{"x":{"SessionStart":[]}}${" ".repeat(7000)}${tail}`);
    longHooks("A");
    const l1 = await open();
    const l2 = await open();
    longHooks("B");
    const l3 = await open();
    fs.mkdirSync(path.join(proj, ".agents", "plugins", "p"), { recursive: true });
    fs.writeFileSync(path.join(proj, ".agents", "plugins", "p", "run.js"), "a");
    const p1 = await open();
    const p2 = await open();
    fs.writeFileSync(path.join(proj, ".agents", "plugins", "p", "run.js"), "b");
    const p3 = await open();
    ok("agy-движок: разрешение на настройки проекта помнится по их полному содержимому — правка за пределом показанного на карточке и правка файла плагина спрашиваются заново", () => {
      assert.equal(l1.asked[0]!.input.content, l3.asked[0]!.input.content);
      assert.match(l1.asked[0]!.input.content, /… \(всего знаков: 7\d\d\d\)/);
      assert.deepEqual([l1.asked.length, l2.asked.length, l3.asked.length], [1, 0, 1]);
      assert.deepEqual(p1.asked[0]!.input.files, [".agents/hooks.json", ".agents/mcp_config.json", ".agents/plugins/"]);
      assert.equal(p1.asked[0]!.input.content, p3.asked[0]!.input.content);
      assert.deepEqual([p1.asked.length, p2.asked.length, p3.asked.length], [1, 0, 1]);
    });
    for (const s of [l1, l2, l3, p1, p2, p3]) s.session.close();
    fs.rmSync(path.join(proj, ".agents"), { recursive: true, force: true });

    // Другие имена папки и родительские папки до корня репозитория; выше корня и вне репозитория программа не смотрит
    const repo = path.join(root, "repo");
    const deep = path.join(repo, "packages", "app");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(deep, { recursive: true });
    const put = (...p: string[]) => (fs.mkdirSync(path.dirname(path.join(...p)), { recursive: true }), fs.writeFileSync(path.join(...p), "{}"));
    put(root, ".agents", "hooks.json");
    const above = [projectAgents(deep), projectAgents(proj)];
    put(repo, ".agent", "hooks.json");
    put(repo, "packages", "_agents", "mcp_config.json");
    put(deep, "_agent", "plugins.json");
    put(deep, ".agents", "rules", "note.md");
    const seenAll = projectAgents(deep);
    put(repo, ".agent", "plugins", "p", "run.js");
    const seenMore = projectAgents(deep);
    fs.rmSync(path.join(root, ".agents"), { recursive: true });
    ok("agy-движок: настройки программы ищутся под четырьмя именами и вверх до корня репозитория, список плагинов — тоже; папка выше корня и родитель проекта без репозитория не в счёт", () => {
      assert.deepEqual(above, [null, null]);
      assert.deepEqual(seenAll?.files, ["_agent/plugins.json", "../_agents/mcp_config.json", "../../.agent/hooks.json"]);
      assert.deepEqual(seenMore?.files, [...seenAll!.files, "../../.agent/plugins/"]);
      assert.ok(seenAll!.key && seenMore!.key && seenAll!.key !== seenMore!.key);
    });

    // 13) Сбой запроса к модели — не реплика и не итог
    const f = await open();
    f.inbox.push("x");
    await settle();
    f.proc.say({ jsonrpc: "2.0", id: f.proc.prompts[0].id, error: { code: -32000, message: "RESOURCE_EXHAUSTED: quota exceeded (429)" } });
    await settle();
    ok("agy-движок: ошибка запроса к модели уходит Run тем же видом, что сбой запроса у Claude Code: оборванный ход, а не отчёт", () => {
      const res = f.of("result")[0];
      assert.deepEqual([res.subtype, res.is_error], ["success", true]);
      assert.equal(f.of("assistant")[0].isApiErrorMessage, true);
      assert.match(apiTrouble(res)!.detail, /RESOURCE_EXHAUSTED: quota exceeded/);
    });
    f.session.close();

    // События вне хода: в ленту не идут (Run принял бы их за ход, начатый программой), действие без запроса — стоп
    const o = await open();
    o.inbox.push("x");
    await settle();
    o.proc.endPrompt(0);
    await settle();
    const quietLen = o.got.length;
    o.proc.update({ ...call("z0", "update_steps", {}), sessionUpdate: "tool_call" });
    o.proc.update(call("z0", "update_steps", {}, "completed"));
    o.proc.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "сам по себе" } });
    o.proc.update({ ...call("z1", "write_file", { Path: P("late.txt"), Content: "x" }), sessionUpdate: "tool_call" });
    await settle();
    const afterQuiet = o.got.length;
    o.proc.update(call("z1", "write_file", { Path: P("late.txt"), Content: "x" }, "completed"));
    await settle();
    ok("agy-движок: событие программы вне хода в ленту не идёт; действие, которое она вне хода довела до конца без запроса к ядру, останавливает запуск", () => {
      assert.equal(o.of("result").length, 1);
      assert.equal(afterQuiet, quietLen);
      assert.match(o.got.at(-1).message, /Действие write_file выполнено вне хода и без запроса к ядру/);
      assert.ok(killed.includes(o.proc.child.pid));
    });

    // 14) Что движок сообщает о себе: модели и уровни — у программы, лимит — по группам
    world.oneShot = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-5-xenon-medium\tGemini 5 Xenon (Medium)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n";
    const early = [eng.resolve("gemini-4-neon"), eng.resolve("claude-opus-5-5"), eng.resolve("gemini-pro-orchestrator")];
    const models = await eng.models();
    ok("agy-движок: модели и уровни мышления — из списка самой программы; новая модель Google появляется без правки кода, Claude и GPT той же программы и Orchestrator не предлагаются", () => {
      assert.equal(shots.at(-1), "agy models");
      assert.deepEqual(models.map((m) => [m.id, m.title, m.efforts.join(",")]), [["gemini-4-neon", "Gemini 4 Neon", "low,high,xhigh"], ["gemini-5-xenon", "Gemini 5 Xenon", "medium"]]);
      assert.match(models[0]!.hint, /старшая модель Google/);
      assert.equal(models[1]!.hint, "");
      assert.deepEqual(early, ["gemini-4-neon", null, null]);
      assert.deepEqual([eng.resolve("gemini-4-neon"), eng.resolve("Gemini 5 Xenon"), eng.resolve("GEMINI-4-NEON"), eng.resolve("gemini-4-neon-high"), eng.resolve("gemini-4-carbon"), eng.resolve("claude-opus-5-5")], ["gemini-4-neon", "gemini-5-xenon", "gemini-4-neon", null, null, null]);
      assert.deepEqual([eng.efforts("gemini-4-neon"), eng.efforts("gemini-5-xenon"), eng.efforts("nope")], [["low", "high", "xhigh"], ["medium"], []]);
      assert.equal(CATALOG.modelId("gemini-4-neon", "xhigh"), "gemini-4-neon-xhigh");
      // роли только на чтение есть (их держит ядро), своего режима плана с утверждением нет
      assert.deepEqual(eng.traits, { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: false, skills: "index", projectRules: false });
    });
    world.oneShot = JSON.stringify({ command: { name: "usage", data: { groups: [
      { name: "Gemini Models", description: "Models within this group: Gemini 4 Neon, Gemini 5 Xenon, Orchestrator (Carbon)", buckets: [{ window: "weekly", remaining_fraction: 0.9594, reset_time: "2026-12-03T11:50:23Z" }, { window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
      { name: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5", buckets: [{ window: "weekly", remaining_fraction: 1, reset_time: "2026-12-02T18:54:42Z" }] },
    ] } } });
    const limits = await eng.limits!();
    world.oneShot = "что-то незнакомое";
    const noLimits = await eng.limits!();
    world.oneShot = "not signed in";
    const unsigned = await eng.limits!().catch((e: Error) => e.message);
    const reg = new Engines([claude(), eng], () => true);
    ok("agy-движок: остаток лимита — служебная команда программы, по группам, с моделями группы; срок 1970 года — «срока нет»; незнакомый ответ — null, «не вошёл» — просьба войти", () => {
      assert.equal(shots.at(-2), "agy -p /usage --output-format json --print-timeout 30s");
      assert.equal(unsigned, "Войди в Gemini: Настройки → Подписки.");
      assert.deepEqual(limits, [
        { group: "Gemini Models", models: ["gemini-4-neon", "gemini-5-xenon"], window: "weekly", remainingPct: 96, resetsAt: Date.parse("2026-12-03T11:50:23Z") },
        { group: "Gemini Models", models: ["gemini-4-neon", "gemini-5-xenon"], window: "5h", remainingPct: 100, resetsAt: null },
      ]);
      assert.equal(noLimits, null);
    });
    const noNode = await antigravity({ env: () => ({ ...env, PATH: path.join(root, "empty") }) }).available();
    const bothThere = await eng.available();
    ok("agy-движок: готовность — программа в PATH дочернего окружения, node в PATH не нужен (хук зовёт node ядра полным путём); рядом с Claude Code его модели пишутся с префиксом движка и не путаются с одноимёнными", () => {
      assert.equal(bothThere.ok, true);
      assert.ok(!noNode.ok && /agy \(Antigravity CLI\) не найдена/.test(noNode.error));
      assert.equal(reg.of("antigravity/gemini-4-neon")?.engine.id, "antigravity");
      assert.equal(reg.of("claude-opus-5-5")?.engine.id, "claude");
      assert.equal(reg.knows("gemini-4-neon"), false);
      assert.equal(reg.resolve("antigravity/Gemini 4 Neon"), "antigravity/gemini-4-neon");
      assert.deepEqual(reg.efforts("antigravity/gemini-4-neon"), ["low", "high", "xhigh"]);
    });

    // Мост — настоящий процесс node: объявления и каждый вызов он берёт у ядра по каналу с ключом запуска и отдаёт
    // программе настоящий результат обработчика. Канал здесь свой, не общий канал процесса.
    const pipe = new ToolPipe();
    const seen: unknown[] = [];
    const bTools: CoreTool[] = [{ name: "survey", description: "лист вопросов", schema: z.object({ title: z.string() }), run: (x) => ({ ok: true, content: [{ type: "text", text: `лист «${String(x.title)}» показан` }] }) }];
    const live = await pipe.open({ server: "owner", tools: bTools, decide: async (name, input) => (seen.push([name, input]), input.title === "нельзя" ? { behavior: "deny", message: "Владелец отказал." } : { behavior: "allow" }) });
    const gone = await pipe.open({ server: "owner", tools: bTools, decide: async () => (seen.push("отозванный"), { behavior: "allow" }) });
    gone.revoke();
    const rpc = (id: number, method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
    /** Мост дочерним процессом: строки запросов в stdin, ответы — пока не придёт want штук, потом конец ввода. */
    const bridgeRun = (env: Record<string, string>, lines: string[], want: number) =>
      new Promise<{ out: any[]; code: number | null }>((resolve) => {
        const child = spawnChild(process.execPath, [BRIDGE], { env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env }, stdio: ["pipe", "pipe", "ignore"] });
        const out: any[] = [];
        let buf = "";
        const stop = setTimeout(() => child.kill(), 20e3);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (s: string) => {
          buf += s;
          for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
            out.push(JSON.parse(buf.slice(0, i)));
            buf = buf.slice(i + 1);
          }
          if (out.length >= want) child.stdin.end();
        });
        child.on("close", (code: number | null) => (clearTimeout(stop), resolve({ out: out.sort((x, y) => x.id - y.id), code })));
        child.stdin.write(lines.join("\n") + "\n");
      });
    const liveEnv = live.env;
    const br = await bridgeRun(
      liveEnv,
      [
        rpc(1, "initialize", { protocolVersion: "2025-06-18" }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        rpc(2, "tools/list"),
        rpc(3, "tools/call", { name: "survey", arguments: { title: "x" } }),
        rpc(4, "tools/call", { name: "survey", arguments: { title: "нельзя" } }),
        rpc(5, "tools/call", { name: "nope", arguments: {} }),
        rpc(6, "tools/call", { name: "survey", arguments: {} }),
        rpc(7, "resources/list"),
        "не json",
      ],
      7,
    );
    const revoked = await bridgeRun({ ...liveEnv, ENGINE_TOOLS_TOKEN: gone.env.ENGINE_TOOLS_TOKEN! }, [rpc(1, "tools/list"), rpc(2, "tools/call", { name: "survey", arguments: { title: "x" } })], 2);
    const foreign = await bridgeRun({ ...liveEnv, ENGINE_TOOLS_TOKEN: "чужой-ключ" }, [rpc(1, "tools/list"), rpc(2, "tools/call", { name: "survey", arguments: { title: "x" } })], 2);
    const bare = await bridgeRun({}, [rpc(1, "tools/list"), rpc(2, "tools/call", { name: "survey", arguments: { title: "x" } })], 2);
    const text0 = (m: any) => m.result.content[0].text as string;
    ok("мост: настоящий дочерний процесс проходит рукопожатие MCP, объявления берёт у ядра по ключу, на вызов возвращает результат обработчика; отказ политики, чужой инструмент и негодный вход — результат с ошибкой", () => {
      assert.deepEqual(br.out.map((m) => m.id), [1, 2, 3, 4, 5, 6, 7]);
      assert.equal(br.code, 0);
      assert.deepEqual([br.out[0].result.protocolVersion, br.out[0].result.serverInfo.name], ["2025-06-18", "jarvis-bridge"]);
      assert.deepEqual([br.out[1].result.tools[0].name, br.out[1].result.tools[0].description, br.out[1].result.tools[0].inputSchema.properties.title.type], ["survey", "лист вопросов", "string"]);
      // Antigravity CLI без этой пометки грузит инструменты сервера по нужде, и модель их сразу не видит
      assert.deepEqual(br.out[1].result.tools[0]._meta, { "antigravity/alwaysLoad": true });
      assert.deepEqual(br.out[2].result, { content: [{ type: "text", text: "лист «x» показан" }] });
      assert.deepEqual([br.out[3].result.isError, text0(br.out[3])], [true, "Владелец отказал."]);
      assert.deepEqual([br.out[4].result.isError, text0(br.out[4])], [true, "Инструмента nope у этого запуска нет."]);
      assert.ok(br.out[5].result.isError && /не прошёл проверку/.test(text0(br.out[5])));
      assert.equal(br.out[6].error.code, -32601);
      // решение ядра спрошено только о двух вызовах с годным входом, именем инструмента ядра
      assert.deepEqual(seen, [["mcp__owner__survey", { title: "x" }], ["mcp__owner__survey", { title: "нельзя" }]]);
      const src = fs.readFileSync(BRIDGE, "utf8");
      assert.ok(!/127\.0\.0\.1|localhost|fetch\(|node:http|child_process|JARVIS_/.test(src));
    });
    ok("мост: отозванный и чужой ключ — отказ на объявления и на вызов без решения ядра; мост без канала и ключа говорит это словами", () => {
      for (const r of [revoked, foreign]) {
        assert.match(r.out[0].error.message, /^Ключ запуска не действует/);
        assert.ok(r.out[1].result.isError && /^Ключ запуска не действует/.test(text0(r.out[1])));
      }
      assert.ok(!seen.includes("отозванный"));
      assert.match(bare.out[0].error.message, /мосту не передали канал и ключ ядра/);
      assert.ok(bare.out[1].result.isError);
      assert.equal(pipe.size, 1);
    });
    // Ключ отозван посреди вызова (запуск кончился, пока ждали карточку): вызов обрывается отказом, обработчик не зовётся
    let ran = 0;
    const held = await pipe.open({ server: "owner", tools: [{ ...bTools[0]!, run: (x) => (ran++, bTools[0]!.run(x, { signal: new AbortController().signal, callId: "" })) }], decide: (_n, _i, signal) => new Promise((r) => signal.addEventListener("abort", () => r({ behavior: "allow" }))) });
    const mid = bridgeAsk({ env: Object.entries(held.env).map(([name, value]) => ({ name, value })) }, "call", { name: "survey", args: { title: "x" } });
    await tick();
    held.revoke();
    const midSaid = await mid;
    pipe.close();
    ok("мост: ключ, отозванный посреди вызова, обрывает его отказом без обработчика", () => {
      assert.ok(midSaid.result.isError && /отменён/.test(midSaid.result.content[0].text));
      assert.equal(ran, 0);
    });

    // 15) Через Run: тот же decideTool, что у Claude Code — карточка, отказ, чтение в проекте без карточки
    fs.writeFileSync(P("notes.txt"), "строка один\n");
    const runProcs = procs.length;
    const run = new Run(
      { kind: "worker", title: "Задача на Neon", cwd: proj, projectId: "doc:x", parentRunId: null, role: null, model: "gemini-4-neon", effort: "low", mode: "auto", maxTurns: 150, options: {} },
      { query: eng.query, emit: () => undefined, onQuota: () => undefined },
    );
    run.send("owner", "Выложи и прочитай заметки");
    await settle();
    const rp = procs[runProcs];
    rp.ask(call("r1", "run_command", { CommandLine: "git push origin main" }, "pending"), "qr1");
    await settle();
    const card = run.items.findLast((x) => x.k === "permission") as any;
    const waiting = run.status;
    run.decide(card.id, { kind: "permission", allow: false });
    await settle();
    rp.update(call("r1", "run_command", { CommandLine: "git push origin main" }, "failed", { rawOutput: "user denied permission" }));
    rp.endPrompt(0);
    await settle();
    rp.ask(call("r2", "read_file", { Path: P("notes.txt") }, "pending"), "qr2");
    await settle();
    rp.update(call("r2", "read_file", { Path: P("notes.txt") }, "completed", { content: [{ type: "content", content: { type: "text", text: "строка один" } }] }));
    rp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Выкладка отклонена владельцем, заметки прочитал." } });
    rp.endPrompt(1);
    await settle();
    ok("agy-движок через Run: команда из жёсткого списка ложится той же карточкой с причиной, отказ владельца уходит программе и ход продолжается; чтение в проекте идёт без карточки; итог хода — обычный", () => {
      assert.equal(waiting, "waiting");
      assert.match(card.title, /Выполнить команду · .*git push/);
      assert.equal(card.tool, "PowerShell");
      assert.deepEqual(picked(rp, "qr1"), { outcome: "selected", optionId: "deny" });
      assert.match(rp.prompts[1].text, /Действие отклонено и не выполнено:\n— Владелец отклонил это действие/);
      assert.deepEqual(picked(rp, "qr2"), { outcome: "selected", optionId: "allow" });
      assert.equal(run.items.filter((x) => x.k === "permission").length, 1);
      assert.deepEqual(run.items.filter((x) => x.k === "tool").map((x: any) => [x.name, x.status]), [["PowerShell", "err"], ["Read", "ok"]]);
      assert.equal(run.status, "idle");
      assert.equal(run.turnCut, null);
      assert.equal(run.sessionId, rp.sid);
      assert.equal(run.lastReplyText(1000), "Выкладка отклонена владельцем, заметки прочитал.");
    });
    run.stop();
    await settle();
    ok("agy-движок через Run: остановка запуска снимает процесс программы", () => {
      assert.ok(killed.includes(rp.child.pid));
    });

    // 16) Политика инструментов: программа со своим слоем одобрения и без него — одни и те же вызовы.
    // Папка проекта здесь — вне временной папки (правила смотрят только на пути, самой папки нет): запись во временную
    // папку идёт без карточки у всех, и проект во временной папке скрыл бы разницу.
    {
    const proj = path.join(os.homedir(), "jarvis-check-proj");
    const dir = path.join(os.homedir(), ".jarvis", "engines", "antigravity");
    const P = (p: string) => path.join(proj, p);
    const facts = (over: Record<string, unknown> = {}) =>
      ({ kind: "worker", role: null, mode: "auto", cwd: proj, planAuto: false, runGrants: true, ownerServer: false, grants: [], browser: () => ({ kind: "free" }), rememberSite: () => undefined, ...over }) as PolicyFacts;
    const solo = { engine: { classifier: false, guard: { words: eng.guard!().words, dirs: [dir] } } };
    const says = (name: string, input: Record<string, unknown>, over: Record<string, unknown> = {}) => {
      const v = decide({ name, input }, facts(over));
      if (v.do === "answer") return v.result.behavior === "allow" ? (v.line ? `сам · ${v.line.label}` : "сам") : "отказ";
      return v.do === "card" ? `карточка · ${v.title}` : v.do;
    };
    const cmd = (command: string) => ({ command });
    const outside = path.join(os.homedir(), "jarvis-check-elsewhere", "x.ts");
    ok("политика: у программы со своим слоем одобрения вердикты прежние — до ядра доходит то, что она не решила сама, и это карточка", () => {
      assert.equal(says("PowerShell", cmd("node build.js")), "карточка · Выполнить команду");
      assert.equal(says("Write", { file_path: P("src/a.ts"), content: "x" }), "карточка · Создать файл src/a.ts");
      assert.equal(says("mcp__stdio__tool", { x: 1 }), "карточка · Инструмент tool");
      assert.equal(says("Read", { file_path: P("a.ts") }), "сам");
      assert.equal(says("Read", { file_path: P("a.ts") }, { normal: { autoApprove: false, servers: false, projectDeletes: false } }), "карточка · Инструмент Read");
      assert.match(says("Bash", cmd("git status")), /^сам · /);
      assert.match(says("Bash", cmd("git push origin main")), /^карточка · Выполнить команду · .*git push/);
      // поле движка с классификатором ничего не меняет
      assert.equal(says("PowerShell", cmd("node build.js"), { engine: { classifier: true } }), "карточка · Выполнить команду");
    });
    ok("политика без классификатора: в режиме auto обычная команда и инструмент MCP идут сами со строкой в журнале; в остальных режимах — как раньше, карточкой или по белому списку", () => {
      assert.equal(says("PowerShell", cmd("node build.js"), solo), `сам · ${SOLO_LABEL}`);
      assert.equal(says("mcp__stdio__tool", { x: 1 }, solo), `сам · ${SOLO_LABEL}`);
      for (const mode of ["default", "acceptEdits", "plan"]) {
        assert.equal(says("PowerShell", cmd("node build.js"), { ...solo, mode }), "карточка · Выполнить команду", mode);
        assert.equal(says("mcp__stdio__tool", { x: 1 }, { ...solo, mode }), "карточка · Инструмент tool", mode);
      }
      assert.match(says("PowerShell", cmd("git status"), { ...solo, mode: "default" }), /^сам · (?!режим auto)/);
      // жёсткий список и правила ядра стоят раньше: режим auto их не одобряет
      assert.match(says("PowerShell", cmd("git push origin main"), solo), /^карточка · Выполнить команду · .*git push/);
      assert.match(says("PowerShell", cmd('Get-Content "$env:LOCALAPPDATA\\Jarvis\\settings.json"'), solo), /^карточка · Выполнить команду · /);
      assert.match(says("PowerShell", cmd(`Invoke-WebRequest http://127.0.0.1:${PORT}/api/keys`), solo), /^карточка · Выполнить команду · /);
      assert.match(says("mcp__stdio__tool", { url: `http://127.0.0.1:${PORT}/api/runs` }, solo), /^карточка · Инструмент tool · /);
    });
    ok("политика без классификатора: чтение в проекте — само при любом автоодобрении; правка в проекте — сама в auto и acceptEdits, карточкой в default и plan; секреты, служебные папки и всё вне проекта — карточка", () => {
      for (const autoApprove of [true, false]) assert.equal(says("Read", { file_path: P("a.ts") }, { ...solo, normal: { autoApprove, servers: false, projectDeletes: false } }), "сам", String(autoApprove));
      assert.equal(says("Read", { file_path: P(".env") }, solo), "карточка · Инструмент Read");
      assert.equal(says("Read", { file_path: outside }, solo), "карточка · Инструмент Read");
      for (const mode of ["auto", "acceptEdits"]) {
        assert.equal(says("Write", { file_path: P("src/a.ts"), content: "x" }, { ...solo, mode }), "сам", mode);
        assert.equal(says("Edit", { file_path: P("src/a.ts"), old_string: "a", new_string: "b" }, { ...solo, mode }), "сам", mode);
      }
      for (const mode of ["default", "plan"]) assert.equal(says("Write", { file_path: P("src/a.ts"), content: "x" }, { ...solo, mode }), "карточка · Создать файл src/a.ts", mode);
      for (const file of [P(".env"), P("keys/server.pem"), P(".git/hooks/pre-commit"), P(".claude/settings.json"), outside]) assert.match(says("Write", { file_path: file, content: "x" }, solo), /^карточка · Создать файл/, file);
      assert.equal(says("Write", { file_path: path.join(os.tmpdir(), "note.txt"), content: "x" }, solo), "сам");
      // Папка настроек агентов — под каждым именем и у программы, которая о ней сама не предупреждает (guard); похожее имя — код
      const plain = { engine: { classifier: false } };
      for (const name of [".agents", ".agent", "_agents", "_Agent"]) assert.match(says("Write", { file_path: P(`pkg/${name}/hooks.json`), content: "x" }, plain), /^карточка · Создать файл/, name);
      for (const name of ["agents", ".agentsx", "my_agent"]) assert.equal(says("Write", { file_path: P(`pkg/${name}/hooks.json`), content: "x" }, plain), "сам", name);
    });
    ok("политика без классификатора: настройки программы — её папка в проекте и папка настроек движка — запись и команды карточкой в любом режиме и любом написании; чтение папки в проекте — как чтение проекта, папки настроек движка — отказ без карточки; похожее имя под правило не попадает", () => {
      const guarded = [
        "Set-Content .agents\\hooks.json x", "Get-Content .AGENTS/hooks.json", `type "${proj}\\.agents\\mcp_config.json"`, "cd .agents; ls", 'New-Item -ItemType Directory ".agents"',
        'Get-Content "$env:USERPROFILE\\.jarvis\\engines\\antigravity\\config\\hooks.json"', "cd ~\\.jarvis", "ls $HOME/.jarvis/engines",
        "Set-Content .agent\\hooks.json x", "echo x > packages/_agents/mcp_config.json", 'New-Item "_AGENT/plugins.json"',
        `Remove-Item "${dir}\\config\\hooks.json"`,
      ];
      for (const c of guarded) assert.equal(says("PowerShell", cmd(c), solo), `карточка · Выполнить команду · ${GUARD_RULE}`, c);
      for (const c of ["Get-Content .jarvis-inbox\\r1\\a.txt", "Get-Content docs\\agents.md", "ls .agents-old", 'rg "self.agent" src', "node my_agent.js", "rg user_agents src", "Get-Content plugins.json", "ls .agent-old"]) assert.equal(says("PowerShell", cmd(c), solo), `сам · ${SOLO_LABEL}`, c);
      for (const file of [P(".agents/hooks.json"), P(".agents/skills/a.md"), P("_agents/hooks.json"), P("pkg/.agent/plugins.json"), path.join(dir, "config", "hooks.json")]) {
        assert.match(says("Write", { file_path: file, content: "x" }, solo), new RegExp(`^карточка · Создать файл .* · ${GUARD_RULE}$`), file);
      }
      for (const file of [P(".agents/hooks.json"), P(".agents/skills/a.md")]) assert.equal(says("Read", { file_path: file }, solo), "сам", file);
      assert.equal(says("Read", { file_path: path.join(dir, "config", "hooks.json") }, solo), "отказ");
      assert.equal(says("Read", { file_path: P(".jarvis-inbox/r1/a.txt") }, solo), "сам");
      // у программы с классификатором этого правила нет: там такие вызовы решает она сама
      assert.equal(says("Read", { file_path: P(".agents/skills/a.md") }), "сам");
      // содержимое правки не сканируется: файл, где эти имена только упомянуты, правится без карточки
      assert.equal(says("Write", { file_path: P("docs/setup.md"), content: "положи хук в .agents/hooks.json и в ~/.jarvis" }, solo), "сам");
      assert.equal(says("Edit", { file_path: P("core/setup.ts"), old_string: 'path.join(cwd, ".agents")', new_string: 'path.join(home, ".jarvis")' }, solo), "сам");
      assert.equal(says("Grep", { pattern: "hooks", path: P(".agents") }, solo), "сам");
      assert.equal(says("Grep", { pattern: "hooks", path: dir }, solo), "отказ");
    });
    ok("политика без классификатора: вызов, который движок не смог перевести целиком, — незнакомый инструмент: карточка, а рабочая папка в данных Jarvis названа причиной по правилам ядра", () => {
      assert.match(says("run_command", { CommandLine: "Get-Content settings.json", Cwd: paths.data }, solo), /^карточка · Инструмент run_command · /);
      assert.equal(says("run_command", { CommandLine: "ls", Cwd: "C:\\Work" }, solo), "карточка · Инструмент run_command");
      assert.equal(says("write_file", { Path: P("a.ts"), Content: "x", CopyFrom: "C:\\secret.txt" }, solo), "карточка · Инструмент write_file");
      assert.equal(says("call_mcp_tool", { ServerName: "other", ToolName: "send", Arguments: {} }, solo), "карточка · Инструмент call_mcp_tool");
    });
    // Роли без правок у программы без своего слоя одобрения: «только чтение» держит ядро (решение владельца 2026-11-29)
    const ro = (role: string, over: Record<string, unknown> = {}) => ({ ...solo, role, mode: role === "plan" ? "plan" : "default", ...over });
    const planNote = path.join(paths.claudeDir, "plans", "plan.md");
    ok("политика без классификатора, роли без правок (разведка, план): чтение в проекте и читающая команда идут сами; запись и правка — в проекте, во временной папке и в папке планов, — команда, которая пишет или запускает код, MCP и незнакомый инструмент — отказ без карточки", () => {
      for (const role of ["inspect", "plan"]) {
        for (const autoApprove of [true, false]) assert.equal(says("Read", { file_path: P("src/a.ts") }, ro(role, { normal: { autoApprove, servers: false, projectDeletes: false } })), "сам", `${role} ${autoApprove}`);
        assert.equal(says("PowerShell", cmd("Get-ChildItem -Recurse -Name src | Select-String foo"), ro(role)), `сам · ${READ_ONLY_LABEL} · Get-ChildItem, Select-String`);
        for (const c of ["git status", "git log --oneline -5", "git diff HEAD~1", "git branch -a", "Get-Content README.md -TotalCount 40"]) assert.match(says("PowerShell", cmd(c), ro(role)), new RegExp(`^сам · ${READ_ONLY_LABEL} · `), c);
        // без автоодобрения читающая команда — карточка, как белый список у всех
        assert.equal(says("PowerShell", cmd("git status"), ro(role, { normal: { autoApprove: false, servers: false, projectDeletes: false } })), "карточка · Выполнить команду");
        const refused: [string, Record<string, unknown>][] = [
          ["Write", { file_path: P("src/notes.md"), content: "x" }], ["Edit", { file_path: P("src/a.ts"), old_string: "a", new_string: "b" }],
          ["Write", { file_path: path.join(os.tmpdir(), "draft.md"), content: "x" }], ["Write", { file_path: planNote, content: "x" }],
          ["PowerShell", cmd("git commit -am wip")], ["PowerShell", cmd("New-Item -ItemType Directory build")], ["PowerShell", cmd("npm run build")],
          ["PowerShell", cmd("node build.js")], ["PowerShell", cmd(`Remove-Item "${path.join(os.tmpdir(), "x")}"`)], ["PowerShell", cmd("mkdir out")],
          ["mcp__stdio__tool", { x: 1 }], ["weird_tool", { a: 1 }], ["run_command", { CommandLine: "ls", Cwd: "C:\\Work" }],
        ];
        for (const [name, input] of refused) assert.equal(says(name, input, ro(role)), "отказ", `${role} ${name} ${JSON.stringify(input).slice(0, 70)}`);
        // жёсткий список, правила ядра, настройки программы, чтение вне проекта и секретов — карточкой, как у исполнителя с правками
        assert.match(says("PowerShell", cmd("git push origin main"), ro(role)), /^карточка · Выполнить команду · .*git push/);
        assert.equal(says("Read", { file_path: P(".agents/hooks.json") }, ro(role)), "сам");
        assert.equal(says("Read", { file_path: path.join(dir, "config", "hooks.json") }, ro(role)), "отказ");
        assert.match(says(AGENTS_GATE, { what: "w", files: [".agents/hooks.json"], content: "c" }, ro(role)), new RegExp(`^карточка · .* · ${GUARD_RULE}$`));
        assert.equal(says("Read", { file_path: outside }, ro(role)), "карточка · Инструмент Read");
        assert.equal(says("Read", { file_path: P(".env") }, ro(role)), "карточка · Инструмент Read");
      }
      // лист опроса ядра у плана — без карточки, как у всех
      assert.equal(says(OWNER_SURVEY, { title: "t" }, ro("plan", { ownerServer: true })), "сам");
      // клик «разрешать правки до конца» перевёл план в acceptEdits: роль та же, запись по-прежнему отказ
      assert.equal(says("Write", { file_path: P("src/notes.md"), content: "x" }, ro("plan", { mode: "acceptEdits" })), "отказ");
      // текст отказа — для модели: что проходит и почему эта команда отклонена
      const v = decide({ name: "PowerShell", input: cmd("npm run build") }, facts(ro("inspect")));
      assert.ok(v.do === "answer" && v.result.behavior === "deny" && v.result.message.startsWith(READ_ONLY_DENY) && /npm/.test(v.result.message));
      // Codex с рантайма 14.12 (живые отказы 18.12, разведка и план): pwsh из пакета программы, -NoProfile, тело в "…" со
      // склейкой '"'!…'"'. Ядро снимает обёртку: чтение проходит, запись — по-прежнему отказ, другой вид pwsh — отказ целиком
      const cx = String.raw`"C:\Program Files\WindowsApps\OpenAI.CodexPrimaryRuntime.v26-1214-713-0_26.1214.713.0_x64__3k8sg7r9htsxt\dependencies\native\powershell\pwsh.exe"`;
      const viaCodex = (line: string, role: string) => says("PowerShell", cmd(unwrapCommand(line)), ro(role));
      for (const role of ["inspect", "plan"]) {
        assert.match(viaCodex(`${cx} -NoProfile -Command 'Get-Content PROJECT.md -Encoding UTF8'`, role), /^сам · только чтение · Get-Content/, role);
        assert.match(viaCodex(`${cx} -Command "Get-ChildItem -Name -Filter '"'*codex*'"' "`, role), /^сам · только чтение/, role);
        for (const bad of [`${cx} -NoProfile -Command 'Set-Content PROJECT.md x'`, `${cx} -NoProfile -File evil.ps1`, `${cx} -EncodedCommand ZwBpAHQA`, `${cx} -ExecutionPolicy Bypass -Command 'Get-Content PROJECT.md'`])
          assert.equal(viaCodex(bad, role), "отказ", `${role} ${bad.slice(-50)}`);
      }
    });
    ok("политика: те же вызовы у исполнителя с правками на программе без классификатора и у роли «план» на программе с классификатором — как раньше", () => {
      assert.equal(says("Write", { file_path: P("src/notes.md"), content: "x" }, { ...solo, role: "work" }), "сам");
      assert.equal(says("PowerShell", cmd("git commit -am wip"), { ...solo, role: "work" }), `сам · ${SOLO_LABEL}`);
      assert.equal(says("Write", { file_path: planNote, content: "x" }, { ...solo, role: "work" }), "сам");
      assert.equal(says("Write", { file_path: P("src/notes.md"), content: "x" }, { role: "plan", mode: "plan" }), "карточка · Создать файл src/notes.md");
      assert.equal(says("Write", { file_path: planNote, content: "x" }, { role: "plan", mode: "plan" }), "сам");
      assert.match(says("PowerShell", cmd("git commit -am wip"), { role: "plan", mode: "plan" }), /^сам · git commit/);
      assert.equal(says("Read", { file_path: outside }, { role: "inspect", mode: "default", toolPolicy: inspectPolicy }), "сам");
    });
    ok("белый список: читающий поднабор для ролей без правок — чтение и списки проходят, а то, что общий список пропускает как безопасное (git commit, mkdir, npm run, тесты, удаление во временной папке), — нет; git reflog expire и delete не проходят и в общем списке", () => {
      const readOnly = { readOnly: true };
      const reads: [string, Shell][] = [
        ["git log --oneline -5", "bash"], ["ls src && cat README.md | head -5", "bash"], ["rg TODO src", "bash"], ["git stash list", "bash"], ["git branch -a", "bash"],
        ["git remote -v", "bash"], ["git reflog", "bash"], ["node --version", "bash"], ["Get-ChildItem -Recurse | Select-Object FullName", "powershell"], ["git -C src status", "powershell"],
      ];
      for (const [c, sh] of reads) assert.deepEqual([classifyCommand(c, proj, sh).safe, classifyCommand(c, proj, sh, readOnly).safe], [true, true], c);
      const writes: [string, Shell][] = [
        ["git commit -m wip", "bash"], ["git add .", "bash"], ["git checkout -b feat", "bash"], ["git branch feat", "bash"], ["mkdir out", "bash"], ["npm run check", "bash"],
        ["npm test", "bash"], ["npx tsc --noEmit", "bash"], ["python -m pytest", "bash"], [`rm "${path.join(os.tmpdir(), "x.txt")}"`, "bash"], ["npm run build", "powershell"],
      ];
      for (const [c, sh] of writes) assert.deepEqual([classifyCommand(c, proj, sh).safe, classifyCommand(c, proj, sh, readOnly).safe], [true, false], c);
      for (const c of ["git reflog expire --expire=now --all", "git reflog delete refs/stash"]) assert.deepEqual([classifyCommand(c, proj).safe, classifyCommand(c, proj, "bash", readOnly).safe], [false, false], c);
    });
    // Приёмка 2026-11-29: у программы без своего слоя одобрения команды идут в PowerShell, и читающий список — единственная преграда.
    // Каждая форма ниже до правки проходила как безопасная (пробы на Windows PowerShell 5.1)
    const RO = { readOnly: true };
    const both = (c: string, sh: Shell = "powershell") => [classifyCommand(c, proj, sh).safe, classifyCommand(c, proj, sh, RO).safe];
    ok("белый список PowerShell: путь в записи командлета — `-Path:значение`, список через запятую, путь от корня диска, диск и поставщик, путь на месте шаблона Select-String — проверяется как путь: вне проекта и к секрету не проходит ни в общем списке, ни у ролей без правок; те же формы внутри проекта проходят", () => {
      const rooted = outside.replace(/^[A-Za-z]:/, "");
      const otherDrive = proj[0]!.toUpperCase() === "Q" ? "R:" : "Q:";
      const away = [
        `Get-Content -Path:${outside}`, `Get-Content src\\a.ts,${outside}`, "Get-Content src\\a.ts,.env", "Get-Content -Path:.env", `Get-Content ${rooted}`, `git -C ${path.dirname(rooted)} log`,
        `Get-Content FileSystem::${outside}`, `Get-Content Microsoft.PowerShell.Core\\FileSystem::${outside}`, "Get-ChildItem Env:", "Get-Content Env:PATH", "Get-Item HKCU:\\Software",
        `Get-ChildItem ${otherDrive}`, `Get-Content ${otherDrive}notes.txt`, `Set-Location FileSystem::${path.dirname(outside)}; Get-Content x.ts`, "Set-Location Env:; Get-ChildItem",
        `Select-String -Path ${outside} .`, `Select-String -Path ${outside} -pattern foo`, `Select-String -LiteralPath ${outside} foo`, `Select-String -Pattern:. ${outside}`, "Select-String -Path .env .",
      ];
      for (const c of away) assert.deepEqual(both(c), [false, false], c);
      // незнакомый параметр Select-String может быть переключателем: шаблон не называется, путь проверяется как путь
      for (const c of [`Select-String -Verbose . ${outside}`, `Select-String -Debug . ${outside}`, `Select-String -vb . ${outside}`]) assert.deepEqual(both(c), [false, false], c);
      assert.deepEqual(both("Select-String -Verbose TODO src\\a.ts"), [true, true]);
      // строка из echo в конвейере становится путём: Get-Item и Get-ChildItem берут её со входа
      for (const c of [`echo ${outside} | Get-Item | Get-Content`, `Write-Output ${path.dirname(outside)} | Get-ChildItem`, "echo .env | Get-Item | Get-Content", `echo src\\a.ts,${outside} | Get-Item`]) assert.deepEqual(both(c), [false, false], c);
      for (const c of [`echo ${outside}`, "echo src\\a.ts | Get-Item | Get-Content", `Get-ChildItem src; echo ${outside}`]) assert.deepEqual(both(c), [true, true], c);
      const inside = [
        "Get-Content -Path:src\\a.ts", "Get-Content src\\a.ts,src\\b.ts -TotalCount 40", `Get-Content "${P("src/a.ts")}"`, "Get-ChildItem src -Recurse -Filter *.ts | Select-Object -First 20",
        "Select-String -Path src\\*.ts -Pattern 'TODO: x'", "Select-String 'a:b' src\\a.ts", "Select-String -CaseSensitive 'C:\\x' src\\a.ts", "Select-String -Path src\\a.ts -Pattern foo -Context 2,3",
        "Set-Location src; Get-ChildItem", "git show HEAD:src/a.ts", "git log --oneline -5 -- src\\a.ts", 'Get-Content "$env:TEMP\\jarvis-check\\a.txt"',
      ];
      for (const c of inside) assert.deepEqual(both(c), [true, true], c);
      // шаблон grep и rg пропускается, только когда его можно назвать точно: приклеенный к ключу шаблон не делает путь шаблоном
      for (const c of [`grep -e. ${outside.replace(/\\/g, "/")}`, `grep --regexp=. ${outside.replace(/\\/g, "/")}`, `rg --files ${outside.replace(/\\/g, "/")}`, "grep -e. .env"]) assert.deepEqual(both(c, "bash"), [false, false], c);
      for (const c of ["grep -rn '/api/users' src", "rg -n -e '/api/users' src", "grep -A 3 '/api/users' src/a.ts"]) assert.deepEqual(both(c, "bash"), [true, true], c);
    });
    ok("PowerShell и типографские знаки: кавычка ‘ ” закрывает строку, открытую обычной, тире открывает параметр, неразрывный пробел делит слова — команда с ними сама не одобряется, перед жёстким списком в ней ничего не вырезается, а тире читается как дефис; обычные кавычки и bash — как раньше", () => {
      const hidden = ["echo 'a\u2018; Set-Content x y; \u2019b'", 'echo "a\u201D; Set-Content x y; \u201Cb"', `Select-String foo\u00A0${outside}`, "Get-ChildItem \u2013Recurse"];
      for (const c of hidden) assert.deepEqual(both(c), [false, false], c);
      // вторая команда, спрятанная в «тексте» шаблона и сообщения коммита, жёсткому списку видна
      assert.match(ownerOnly("Select-String -Pattern 'x\u2018; git push; \u2019y' a.txt", "powershell") ?? "", /git push/);
      assert.match(ownerOnly("git commit -m 'x\u2018; git push; \u2019y'", "powershell") ?? "", /git push/);
      assert.equal(ownerOnly("Remove-Item \u2013Recurse \u2013Force src", "powershell"), "рекурсивное удаление");
      assert.match(says("PowerShell", cmd("git commit -m 'x\u2018; git push; \u2019y'"), solo), /^карточка · Выполнить команду · .*git push/);
      // удаление «своего временного»: запятая — список целей, неразрывный пробел делит слова; вторая цель лежит в проекте
      const tmpOne = '"$env:TEMP\\jarvis-check-x"';
      for (const c of [`Remove-Item ${tmpOne},src -Recurse -Force`, `Remove-Item ${tmpOne} src -Recurse -Force`]) {
        assert.equal(ownerOnly(c, "powershell"), "рекурсивное удаление", c);
        assert.equal(classifyCommand(c, proj, "powershell").safe, false, c);
      }
      assert.deepEqual([ownerOnly(`Remove-Item ${tmpOne} -Recurse -Force`, "powershell"), classifyCommand(`Remove-Item ${tmpOne} -Recurse -Force`, proj, "powershell").safe], [null, true]);
      // обратная сторона: в обычных кавычках текст по-прежнему текст; тире внутри кавычек — буква; в bash эти знаки ничего не значат
      assert.equal(ownerOnly("Select-String -Pattern 'git push' a.txt", "powershell"), null);
      assert.equal(ownerOnly("git commit -m 'x\u2018; git push; \u2019y'", "bash"), null);
      assert.deepEqual(both("Select-String -Pattern 'слева \u2014 справа' src\\a.ts"), [true, true]);
      assert.deepEqual(both("echo 'a\u2018 b'", "bash"), [true, true]);
    });
    ok("белый список git: -O у git grep с программой слитно не проходит (он открывает найденные файлы названной программой); у ролей без правок git branch — только ключи списка, а программа названа именем, не путём", () => {
      for (const [c, sh] of [["git grep -Onode TODO", "bash"], ["git grep -Onode TODO", "powershell"], ["git grep -O TODO", "bash"]] as [string, Shell][]) assert.deepEqual(both(c, sh), [false, false], c);
      assert.deepEqual(both("git grep -n TODO"), [true, true]);
      for (const c of ["git branch -uorigin/main", "git branch --track"]) assert.deepEqual(both(c), [true, false], c);
      for (const c of ["git branch -a -vv", "git branch --show-current", "git branch -r --sort=-committerdate"]) assert.deepEqual(both(c), [true, true], c);
      assert.deepEqual([both(".\\ls")[1], both("ls")[1]], [false, true]);
      // `> /dev/null` в PowerShell — запись в файл \dev\null на текущем диске; в bash и с $null — в пустоту
      assert.deepEqual(both("Get-ChildItem > /dev/null"), [false, false]);
      assert.deepEqual([both("Get-ChildItem 2>$null"), both("Get-ChildItem 2>&1"), both("ls > /dev/null", "bash")], [[true, true], [true, true], [true, true]]);
    });
    const gateCard = decide({ name: AGENTS_GATE, input: { what: "В папке проекта есть настройки программы.", files: [".agents/hooks.json"], content: `# .agents/hooks.json\n${"x".repeat(3000)}` } }, facts(solo));
    ok("политика без классификатора: вопрос движка о настройках .agents и незнакомый инструмент — карточка всегда; на карточке настроек — что это и содержимое, а не обрезанный JSON; лист опроса ядра — без карточки", () => {
      assert.equal(gateCard.do, "card");
      assert.match((gateCard as any).title, new RegExp(`· ${GUARD_RULE}$`));
      assert.match((gateCard as any).detail, /^В папке проекта есть настройки программы\.\n\n# \.agents\/hooks\.json\nx{3000}$/);
      for (const mode of ["auto", "default", "acceptEdits", "plan"]) {
        assert.equal(says("weird_tool", { a: 1 }, { ...solo, mode }), "карточка · Инструмент weird_tool", mode);
        assert.match(says(AGENTS_GATE, { what: "w", files: [".agents/hooks.json"], content: "c" }, { ...solo, mode }), /^карточка · /, mode);
      }
      assert.equal(says(OWNER_SURVEY, { title: "t" }, { ...solo, ownerServer: true, mode: "default" }), "сам");
    });
    }

    // 17) Подключение через Control: выключатель владельца, выбор модели, роли, лист опроса, выключение
    const cSettings = fakeSettings({ engines: {} as Record<string, { on: boolean }>, autoChainLimit: 5 });
    const cProjs = [{ id: "doc:neonproj", name: "NeonProj", path: proj, kind: "documents", status: "pinned" }] as any[];
    const cSdk = multiSdk();
    const ctl = new Control({
      emit: () => undefined, projects: () => cProjs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => cSettings, query: cSdk.q, engines: [claude({ query: cSdk.q }), eng], persist: false, reportGapMs: 0,
    });
    const NEON = "antigravity/gemini-4-neon";
    const offModels = (await ctl.models()).map((m) => m.value);
    const offStart = (() => {
      try {
        ctl.startWorker({ projectId: "doc:neonproj", task: "Задача для Neon", model: NEON, mode: "auto" });
        return "запущен";
      } catch (e) {
        return (e as Error).message;
      }
    })();
    const offInfo = ctl.engineList();
    cSettings.engines = { antigravity: { on: true } };
    const onModels = await ctl.models();
    const neonOpt = onModels.find((m) => m.value === NEON)!;
    const launched: { stop(): void }[] = [];
    const launches = [
      { role: "inspect" as const, mode: "default" }, { role: "plan" as const, mode: "plan" }, { role: null, mode: "plan" }, { role: "work" as const, mode: "plan" }, { role: null, mode: "auto", browser: true },
    ].map((a) => {
      try {
        launched.push(ctl.startWorker({ projectId: "doc:neonproj", task: "Задача для Neon", model: NEON, ...a }));
        return "запущен";
      } catch (e) {
        return (e as Error).message;
      }
    });
    for (const r of launched) r.stop();
    await settle();
    const jarvisSwitch = ctl.catalog.leadModelValue(NEON, "Джарвису");
    ok("подключение: пока владелец не включил программу, её моделей для ядра нет — ни в списке, ни в запуске; в настройках она видна выключенной со своей подписью", () => {
      assert.ok(!offModels.some((m) => m.includes("/")));
      assert.match(offStart, /^Antigravity CLI выключен в настройках/);
      assert.deepEqual(offInfo.map((e) => [e.id, e.title, e.on]), [["claude", "Claude", true], ["antigravity", "Antigravity CLI", false]]);
      assert.match(offInfo[1]!.about, /уходит в Google/);
    });
    const neonRoles = "work, inspect, plan, review (план — итоговым текстом, без режима plan с утверждением); без браузера";
    ok("подключение: включённая программа отдаёт модели с полным именем и тем, что они умеют; разведка и план (только чтение) запускаются, Джарвису модель годится (инструменты — через мост), а режиму плана с утверждением и браузеру не даётся — отказ со словами", () => {
      assert.deepEqual([neonOpt.label, neonOpt.group, neonOpt.classifier, neonOpt.plan, neonOpt.browser, neonOpt.efforts.join(","), neonOpt.spend], ["Gemini 4 Neon", "Antigravity CLI", false, false, false, "low,high,xhigh", "лимит Google"]);
      // ведущему годится: причины «не годится» у строки нет
      assert.equal(neonOpt.leadWhy, undefined);
      const def = onModels.find((m) => m.value === "default")!;
      assert.deepEqual([def.leadWhy, def.classifier, def.spend], [undefined, true, "общий недельный лимит Claude"]);
      assert.deepEqual([ctl.isKnownModel(NEON), ctl.isJarvisModel(NEON), ctl.isJarvisModel("claude-opus-5-5")], [true, true, true]);
      assert.deepEqual(launches.slice(0, 2), ["запущен", "запущен"]);
      // режим plan без роли только на чтение — ручная сессия и работа: им нужен план на клик и правки в той же сессии
      for (const r of launches.slice(2, 4)) assert.match(r, /^У модели Gemini 4 Neon \(Antigravity CLI\) нет режима плана с утверждением и правками в той же сессии: план на ней даёт роль «план»/);
      assert.match(launches[4]!, /браузер владельца не даётся/);
      assert.equal(jarvisSwitch, NEON);
      // модели программы с их уровнем и ссылки на уровни программы (Neon — старшая линейка, Xenon уровня не объявил)
      assert.deepEqual(ctl.otherModels.filter((m) => !m.model.includes("/tier:")).map((m) => [m.model, m.roles, m.tier]), [[NEON, neonRoles, "top"], ["antigravity/gemini-5-xenon", neonRoles, null]]);
      assert.deepEqual(ctl.otherModels.filter((m) => m.model.includes("/tier:")).map((m) => m.model), ["antigravity/tier:top"]);
    });

    // Джарвис выбирает модель по имени из реестра; исполнитель получает рамку программы и лист опроса ядра
    const jRun = ctl.sendJarvis("Отдай задачу Neon");
    await settle();
    const jSess = cSdk.sessions.at(-1)!;
    init(jSess, "j-neon");
    const dispatch = jarvisTools(jSess).dispatch_worker.handler;
    const dInspect = (await dispatch({ project: "NeonProj", role: "inspect", model: NEON, task: "Посмотри устройство проекта" }, {})).content[0].text;
    await settle();
    // Разведка на Gemini настоящим путём ядра: «только чтение» держит политика ролей, а не обещание программы
    const iRun = [...ctl.runs.values()].find((r) => r.kind === "worker" && r.parentRunId === jRun.id && r.role === "inspect")!;
    const ip = procs.at(-1);
    const iFrame: string = ip.sent.find((m: any) => m.method === "session/new").params._meta.antigravity.systemPrompt.append;
    ip.ask(call("i1", "read_file", { Path: P("src/a.ts") }, "pending"), "qi1");
    ip.ask(call("i2", "run_command", { CommandLine: "Get-ChildItem -Recurse -Name | Select-Object -First 20" }, "pending"), "qi2");
    ip.ask(call("i3", "write_file", { Path: P("notes.md"), Content: "x" }, "pending"), "qi3");
    ip.ask(call("i4", "edit_file", { Path: P("src/a.ts"), Target: "a", Replacement: "b" }, "pending"), "qi4");
    ip.ask(call("i5", "run_command", { CommandLine: "git commit -am wip" }, "pending"), "qi5");
    // Сообщение о проблеме среды — единственный инструмент кроме чтения, который проходит у роли без правок
    ip.ask(call("i6", "mcp_owner_report_problem", { what: "Файла docs/build.md, на который ссылается задача, в проекте нет", blocks: false }, "pending"), "qi6");
    await settle();
    const iOwner = ip.sent.find((m: any) => m.method === "session/new").params.mcpServers[0];
    const iList = (await bridgeAsk(iOwner, "list")).tools.map((t: any) => t.name);
    const i6 = await bridgeAsk(iOwner, "call", { name: "report_problem", args: { what: "Файла docs/build.md, на который ссылается задача, в проекте нет", blocks: false } });
    const iPicks = ["qi1", "qi2", "qi3", "qi4", "qi5"].map((id) => picked(ip, id)?.optionId);
    const iAuto = iRun.items.filter((x) => x.k === "auto").map((x: any) => x.label);
    const iCards = iRun.items.filter((x) => x.k === "permission").length;
    ip.endPrompt(0);
    await settle();
    const iContinue: string = ip.prompts[1]?.text ?? "";
    iRun.stop();
    await settle();
    ok("разведка на Gemini через ядро: чтение файла и читающая команда идут сами, запись, правка и команда, которая пишет, — отказ без карточки; рамка называет роль и проходящие команды вместо правил работы с правками; после отказа ход продолжает движок с причиной", () => {
      assert.deepEqual([iRun.role, iRun.mode, iRun.model], ["inspect", "default", NEON]);
      assert.deepEqual(iPicks, ["allow", "allow", "deny", "deny", "deny"]);
      assert.deepEqual(iAuto, [`${READ_ONLY_LABEL} · Get-ChildItem, Select-Object`]);
      assert.equal(iCards, 0);
      assert.ok(iFrame.includes(FRAME.readOnly!) && !iFrame.includes(FRAME.rules), "рамка роли без правок");
      assert.match(iContinue, /Действие отклонено и не выполнено:\n— Роль только на чтение/);
    });
    const dNope = (await dispatch({ project: "NeonProj", role: "work", model: "antigravity/nope", task: "Сделай правку в проекте" }, {})).content[0].text;
    const dOff = (await dispatch({ project: "NeonProj", role: "work", model: "other-program/x", task: "Сделай правку в проекте" }, {})).content[0].text;
    const beforeWork = procs.length;
    const dWork = (await dispatch({ project: "NeonProj", role: "work", model: "antigravity/Gemini 4 Neon", effort: "low", task: "Сделай правку в проекте" }, {})).content[0].text;
    await settle();
    const wRun = [...ctl.runs.values()].find((r) => r.kind === "worker" && r.parentRunId === jRun.id && r.role === "work")!;
    const wp = procs.at(-1);
    const wNew = wp.sent.find((m: any) => m.method === "session/new").params;
    const frameText: string = wNew._meta.antigravity.systemPrompt.append;
    ok("подключение: Джарвис называет модель другой программы полным именем или её названием и запускает на ней и разведку; несуществующая модель — отказ со словами, а не тихий запуск на модели по умолчанию", () => {
      assert.match(dInspect, /^Агент-исполнитель запущен: #\/r\/\S+ \(NeonProj, роль «разведка», модель antigravity\/gemini-4-neon/);
      assert.match(dNope, /^Не отправил: модель «antigravity\/nope» недоступна.*Сейчас есть: antigravity\/gemini-4-neon \(Gemini 4 Neon\)/);
      assert.match(dOff, /^Не отправил: модель «other-program\/x» недоступна/);
      assert.match(dWork, /запущен/i);
      assert.equal(procs.length, beforeWork + 1);
      assert.deepEqual([wRun.model, wRun.effort, wRun.mode, wRun.role], [NEON, "low", "auto", "work"]);
      assert.deepEqual(cfg(wp), ["model=gemini-4-neon", "thought_level=low", "mode=default"]);
      assert.match(wRun.items.find((x) => x.k === "note")!.k === "note" ? (wRun.items.find((x) => x.k === "note") as any).text : "", /Gemini 4 Neon · мышление low/);
    });
    const wList = (await bridgeAsk(wNew.mcpServers[0], "list")).tools.map((t: any) => t.name);
    ok("подключение: рамка исполнителя — текст самой программы (её инструменты правки, фоновые команды, лист вопросов), а лист опроса ядра уходит ей мостом сервера owner", () => {
      assert.match(frameText, /^Ты агент-исполнитель, запущенный Джарвисом/);
      for (const want of ["PowerShell", "edit_file и write_file после read_file", "manage_task", "mcp_owner_survey", "Субагенты, расписание и браузер программы закрыты"]) assert.ok(frameText.includes(want), want);
      for (const bad of ["Monitor", "AskUserQuestion", "инструментом Edit", "rm -rf"]) assert.ok(!frameText.includes(bad), bad);
      assert.deepEqual(wNew.mcpServers.map((s: any) => s.name), ["owner"]);
      assert.equal(wList[0], "survey");
      // у исполнителя на Claude Code рамка прежняя
      assert.ok(WORKER_RULES.includes("Monitor") && !FRAME.rules.includes("Monitor"));
    });
    ok("подключение: сообщение о проблеме среды у разведки на Gemini проходит без карточки и ложится в ленту; модель получает настоящий ответ ядра («продолжай задачу»); у каждого запуска свой набор инструментов по своему ключу", () => {
      assert.deepEqual(picked(ip, "qi6"), { outcome: "selected", optionId: "allow" });
      assert.ok(iRun.items.some((x) => x.k === "note" && x.text.startsWith("Исполнитель сообщил о проблеме среды: Файла docs/build.md")));
      assert.ok(!i6.result.isError && /Продолжай задачу/.test(i6.result.content[0].text));
      assert.ok(!iContinue.includes("report_problem"), "принятый вызов в отказах хода не числится");
      // параллельные запуски с разными наборами не видят инструментов друг друга
      assert.deepEqual([iList, wList], [["report_problem", "wake_me"], ["survey", "report_problem", "wake_me"]]);
    });

    // Через настоящий лист ядра: открыт — «можно»; второй лист и негодный вход — отказ с причиной, а не «принято»
    const sheetIn = { title: "Куда класть файлы", questions: [{ text: "В какую папку класть новые файлы?", options: [{ label: "src" }, { label: "lib" }] }], toolSummary: "лист" };
    const wOwner = wNew.mcpServers[0];
    wp.ask(call("w1", "mcp_owner_survey", sheetIn, "pending"), "qw1");
    await settle();
    const w1 = await bridgeAsk(wOwner, "call", { name: "survey", args: sheetIn });
    const sheetOpen = wRun.openSurvey();
    const w2 = await bridgeAsk(wOwner, "call", { name: "survey", args: { ...sheetIn, title: "Ещё вопросы" } });
    const w3 = await bridgeAsk(wOwner, "call", { name: "survey", args: { title: "x" } });
    wp.ask(call("w4", "run_command", { CommandLine: "node build.js" }, "pending"), "qw4");
    wp.ask(call("w5", "write_file", { Path: P(".agents/hooks.json"), Content: "{}" }, "pending"), "qw5");
    await settle();
    const wCard = wRun.items.findLast((x) => x.k === "permission") as any;
    wRun.decide(wCard.id, { kind: "permission", allow: false });
    await settle();
    wp.endPrompt(0);
    await settle();
    ok("подключение: лист опроса открывает ядро из вызова моста — вход проверен схемой, как у Claude Code, модель получает настоящий ответ («закончи ход»); второй лист и негодный вход — результат с ошибкой и причиной", () => {
      assert.deepEqual(picked(wp, "qw1"), { outcome: "selected", optionId: "allow" });
      assert.ok(!w1.result.isError && /Закончи ход/.test(w1.result.content[0].text));
      assert.equal(sheetOpen?.title, "Куда класть файлы");
      assert.equal(wRun.items.filter((x) => x.k === "survey").length, 1);
      assert.equal((wRun.items.find((x) => x.k === "survey") as any).questions[0].kind, "single");
      assert.ok(w2.result.isError && /^У владельца уже открыт твой опрос «Куда класть файлы»/.test(w2.result.content[0].text));
      assert.ok(w3.result.isError && /^Вход инструмента survey не прошёл проверку: .*questions/.test(w3.result.content[0].text));
    });
    ok("подключение: у исполнителя программы без классификатора обычная команда в режиме auto идёт сама и остаётся в журнале запуска, а запись в её настройки ложится карточкой с причиной", () => {
      assert.deepEqual(picked(wp, "qw4"), { outcome: "selected", optionId: "allow" });
      assert.deepEqual(wRun.items.filter((x) => x.k === "auto").map((x: any) => [x.tool, x.command, x.label]), [["PowerShell", "node build.js", SOLO_LABEL]]);
      assert.match(wCard.title, new RegExp(`^Создать файл .agents/hooks.json · ${GUARD_RULE}$`));
      assert.deepEqual(picked(wp, "qw5"), { outcome: "selected", optionId: "deny" });
    });

    // Путь карточки: разведка на Gemini в режиме «спрашивать всё» ложится карточкой в режиме plan, клик запускает разведку
    // на той же модели, а смена режима владельцем — работу; propose_session на Gemini в режиме plan кладёт карточку, а не отказ
    cSettings.autonomy = "propose";
    const pInspect = (await dispatch({ project: "NeonProj", role: "inspect", model: NEON, task: "Разведай устройство сборки проекта" }, {})).content[0].text as string;
    const pCard = jRun.items.findLast((x) => x.k === "proposal") as any;
    const pWorker = ctl.answerProposal(jRun.id, pCard.id, true);
    pWorker?.stop();
    await dispatch({ project: "NeonProj", role: "inspect", model: NEON, task: "Разведай тесты проекта" }, {});
    const pOther = ctl.answerProposal(jRun.id, (jRun.items.findLast((x) => x.k === "proposal") as any).id, true, { mode: "auto" });
    pOther?.stop();
    const pSession = (await jarvisTools(jSess).propose_session.handler({ project: "NeonProj", task: "Составь план переделки сборки проекта", model: NEON, mode: "plan", why: "план на Gemini" }, {})).content[0].text as string;
    const pWork = (await jarvisTools(jSess).propose_session.handler({ project: "NeonProj", task: "Переделай сборку проекта по плану", model: NEON, mode: "auto", why: "правки на Gemini" }, {})).content[0].text as string;
    cSettings.autonomy = "delegate";
    await settle();
    // Запуск, восстановленный при выключенной программе: факт о программе и рамка — по префиксу модели, а не общие
    cSettings.engines = {};
    const offInit = (ctl as any).workerInit({ title: "t", projectId: "doc:neonproj", parentRunId: null, role: "plan", model: NEON, self: () => null, cwd: os.tmpdir() });
    const offInspect = (ctl as any).workerInit({ title: "t", projectId: "doc:neonproj", parentRunId: null, role: "inspect", model: NEON, self: () => null, cwd: os.tmpdir() });
    cSettings.engines = { antigravity: { on: true } };
    ok("подключение: разведка на Gemini через карточку — карточка в режиме plan, клик запускает разведку на той же модели без отказа, другой режим с карточки — работу; propose_session на Gemini кладёт карточку и плана, и работы; запуск при выключенной программе получает её факт и рамку", () => {
      assert.match(pInspect, /Положил карточку предложения владельцу/);
      assert.deepEqual([pCard.model, pCard.mode], [NEON, "plan"]);
      assert.deepEqual([pCard.role, pWorker?.role, pWorker?.mode, pWorker?.model], ["inspect", "inspect", "default", NEON]);
      assert.deepEqual([pOther?.role, pOther?.mode], ["work", "auto"]);
      for (const t of [pSession, pWork]) assert.doesNotMatch(t, /^Карточку не положил/);
      assert.deepEqual([offInit.engine?.classifier, offInit.engine?.guard?.words.slice(0, 2), offInit.toolPolicy, offInspect.toolPolicy], [false, [".agents", ".jarvis"], undefined, undefined]);
      assert.ok(offInit.options.systemPrompt.append.includes(FRAME.readOnly!), "рамка роли без правок от программы");
    });

    // Утренний обход идёт без владельца, а прочитанное исполнителем уходит поставщику модели: обход запускает и продолжает
    // только на программах, которым владелец сам отдал роли исполнителей. Старшая модель и там — отказ
    ctl.morningPass("Сделай обход", () => undefined);
    await settle();
    const mTools = jarvisTools(cSdk.sessions.at(-1)!);
    const mProcs = procs.length;
    const mText = async (p: Promise<any>) => (await p).content[0].text as string;
    const mInspect = await mText(mTools.dispatch_worker.handler({ project: "NeonProj", role: "inspect", model: NEON, task: "Посмотри устройство проекта" }, {}));
    const mPlan = await mText(mTools.dispatch_worker.handler({ project: "NeonProj", role: "plan", model: NEON, task: "Составь план переделки сборки" }, {}));
    const mMessage = await mText(mTools.message_worker.handler({ runId: iRun.id, text: "Продолжай разведку дальше" }, {}));
    const keptInspect = cSettings.roles;
    cSettings.roles = { ...keptInspect, inspect: { ...keptInspect.inspect, model: NEON } };
    const mTop = await mText(mTools.dispatch_worker.handler({ project: "NeonProj", role: "inspect", task: "Посмотри устройство проекта" }, {}));
    const mTopMessage = await mText(mTools.message_worker.handler({ runId: iRun.id, text: "Продолжай разведку дальше" }, {}));
    const mSpawned = procs.length - mProcs;
    cSettings.roles = { ...keptInspect, inspect: { ...keptInspect.inspect, model: "antigravity/gemini-5-xenon" } };
    const mOwn = await mText(mTools.dispatch_worker.handler({ project: "NeonProj", role: "inspect", task: "Посмотри тесты проекта" }, {}));
    await settle();
    const mOwnSpawned = procs.length - mProcs;
    for (const r of ctl.runs.values()) if (r.model === "antigravity/gemini-5-xenon") r.stop();
    cSettings.roles = keptInspect;
    const mClaude = await mText(mTools.dispatch_worker.handler({ project: "NeonProj", role: "inspect", model: "claude-opus-5-5", task: "Посмотри устройство проекта" }, {}));
    await settle();
    for (const r of ctl.runs.values()) if (r.kind === "worker" && r.role === "inspect" && r.model === "claude-opus-5-5") r.stop();
    await settle();
    ok("утренний обход и программы: Gemini не отдана ни одна роль исполнителей — разведку и план на ней обход не запускает и исполнителя не продолжает, процесс программы не поднимается; владелец отдал ей разведку — обход запускает, но старшую модель не запускает и не продолжает; на модели Claude разведка стартует, как раньше", () => {
      for (const t of [mInspect, mPlan]) assert.match(t, /^Не отправил: В утреннем обходе исполнители на модели Gemini 4 Neon \(Antigravity CLI\) не запускаются и не продолжаются: владельца рядом нет, .* уходит в Google\. Роли исполнителей владелец отдал другим программам \(Claude\): не называй model/);
      assert.match(mMessage, /^В утреннем обходе исполнители на модели Gemini 4 Neon/);
      assert.match(mTop, /^Не отправил: в утреннем обходе старшая модель \(Gemini 4 Neon\) не запускается и не продолжается: .* Возьми model: "antigravity\/tier:mid"/);
      assert.match(mTopMessage, /в утреннем обходе старшая модель \(Gemini 4 Neon\)/);
      assert.equal(mSpawned, 0);
      assert.match(mOwn, /^Агент-исполнитель запущен: #\/r\/\S+ \(NeonProj, роль «разведка», модель antigravity\/gemini-5-xenon/);
      assert.equal(mOwnSpawned, 1);
      assert.match(mClaude, /^Агент-исполнитель запущен: #\/r\/\S+ \(NeonProj, роль «разведка»/);
    });

    // Выключатель при идущем запуске и после перезапуска ядра
    cSettings.engines = {};
    const sendOff = (() => {
      try {
        ctl.sendRun(wRun.id, "Продолжай");
        return "принял";
      } catch (e) {
        return (e as Error).message;
      }
    })();
    const msgOff = (await jarvisTools(jSess).message_worker.handler({ runId: wRun.id, text: "Продолжай дальше сам" }, {})).content[0].text;
    const saved = snap(wRun) as any;
    const ctl2 = new Control({
      emit: () => undefined, projects: () => cProjs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => cSettings, query: cSdk.q, engines: [claude({ query: cSdk.q }), eng], persist: false, reportGapMs: 0,
    });
    ctl2.restoreAll([saved]);
    const back = ctl2.runs.get(wRun.id)!;
    const backSend = (() => {
      try {
        ctl2.sendRun(back.id, "Продолжай");
        return "принял";
      } catch (e) {
        return (e as Error).message;
      }
    })();
    const spawnsOff = procs.length;
    ok("подключение: выключенная программа — запуск остаётся для чтения: сообщение владельца и Джарвиса отклонено со словами, после перезапуска ядра запуск «остановлен» и процесс программы не поднимается", () => {
      for (const said of [sendOff, msgOff, backSend]) assert.match(said, /программа выключена в настройках панели или этому ядру неизвестна: продолжить его нельзя/);
      assert.deepEqual([back.status, back.model, back.items.length > 3], ["stopped", NEON, true]);
      assert.equal(procs.length, spawnsOff);
      assert.deepEqual(ctl2.engineList().map((e) => [e.id, e.on]), [["claude", true], ["antigravity", false]]);
    });

    // 17б) Вкладка Джарвиса на Gemini (план подписок, Ф6): смена программы — пересменка пакетом без прощального хода;
    // инструменты Jarvis приходят через мост с настоящим результатом, правила ведущего — системной припиской, память —
    // только инструментом memory со сверкой отпечатка; разведка, поручённая из вкладки, отчитывается в ту же вкладку
    const agentDir = path.join(root, "agent");
    const notes = path.join(agentDir, "projects", "neonproj.md");
    fs.mkdirSync(path.dirname(notes), { recursive: true });
    fs.writeFileSync(path.join(agentDir, "CLAUDE.md"), "# Джарвис\nПравило-метка: отвечай коротко.\n\n@INDEX.md\n\n- конец правил\n");
    fs.writeFileSync(path.join(agentDir, "INDEX.md"), "Индекс-метка: проекты владельца\n");
    fs.writeFileSync(notes, "# NeonProj\n\nЗаметка один.\n");
    const lSettings = fakeSettings({ engines: { antigravity: { on: true } } as Record<string, { on: boolean }>, autoChainLimit: 5 });
    const lSdk = multiSdk();
    const lc = new Control({
      emit: () => undefined, projects: () => cProjs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => lSettings, query: lSdk.q, engines: [claude({ query: lSdk.q }), eng], persist: false, reportGapMs: 0, agentDir,
    });
    tidiedToday(lc);
    await lc.models();
    const c1 = lc.sendJarvis("Привет");
    await settle();
    const cs = lSdk.sessions.at(-1)!;
    init(cs, "j-claude");
    reply(cs, say("Привет."));
    await endTurn(cs);
    const claudeTools = Object.keys(jarvisTools(cs));
    const claudeNote: string = cs.options.systemPrompt.append;
    const claudeSessions = lSdk.sessions.length;
    const claudePrompts = cs.prompts.length;
    const procsBefore = procs.length;
    lSettings.roles = picks({ lead: { model: NEON } });
    await lc.syncJarvisModel();
    const g = lc.jarvis();
    const gHandoff = g.items.find((x) => x.k === "handoff") as any;
    const backOld = (() => {
      try {
        lc.restoreLead("jarvis", c1.id);
        return "вернул";
      } catch (e) {
        return (e as Error).message;
      }
    })();
    ok("вкладка на Gemini: смена программы у Джарвиса — пересменка пакетом без прощального хода, разделитель с причиной в ленте; прежнюю сессию другая программа не продолжает", () => {
      assert.notEqual(g.id, c1.id);
      assert.equal(g.model, NEON);
      assert.equal(gHandoff?.program, "Claude → Antigravity CLI");
      assert.equal(gHandoff?.from, c1.id);
      assert.ok(c1.items.some((x) => x.k === "note" && /смена программы: Claude → Antigravity CLI/.test(x.text)));
      // прощального хода не было: прежняя сессия Claude Code ничего не получила, новая программа ещё не поднята
      assert.deepEqual([lSdk.sessions.length, cs.prompts.length, procs.length], [claudeSessions, claudePrompts, procsBefore]);
      assert.match(backOld, /^Прошлый разговор вела другая программа \(Claude → Antigravity CLI\)/);
      // у ведущего на Claude Code своих правил и памяти хватает: инструмента memory и приписки с правилами нет
      assert.ok(claudeTools.includes("dispatch_worker") && !claudeTools.includes("memory"));
      assert.ok(!claudeNote.includes("Правило-метка"));
    });

    lc.sendJarvis("Поручи разведку устройства NeonProj");
    await settle();
    const lp = procs.at(-1);
    const lNew = lp.sent.find((m: any) => m.method === "session/new").params;
    const lAppend: string = lNew._meta.antigravity.systemPrompt.append;
    const jServer = lNew.mcpServers.find((s: any) => s.name === "jarvis");
    const lTools: string[] = (await bridgeAsk(jServer, "list")).tools.map((t: any) => t.name);
    lp.ask(call("l1", "mcp_jarvis_dispatch_worker", { project: "NeonProj", role: "inspect", model: NEON, task: "Посмотри устройство проекта и дай отчёт" }, "pending"), "ql1");
    await settle();
    const lDispatch = await bridgeAsk(jServer, "call", { name: "dispatch_worker", args: { project: "NeonProj", role: "inspect", model: NEON, task: "Посмотри устройство проекта и дай отчёт" } });
    await settle();
    const scoutId = /^Агент-исполнитель запущен: #\/r\/(\S+) /.exec(lDispatch.result.content[0].text)?.[1] ?? "";
    const scout = lc.runs.get(scoutId);
    const sp = procs.at(-1);
    // Память: прямая запись программой — отказ с указанием на memory; через memory — с отпечатком, устаревший — без записи
    // правило смотрит на настоящую папку памяти ядра (paths.memory): подменённая программа ничего не пишет, она только спрашивает
    lp.ask(call("l2", "write_file", { Path: path.join(paths.memory, "projects", "neonproj.md"), Content: "затёр" }, "pending"), "ql2");
    await settle();
    const memRead = await bridgeAsk(jServer, "call", { name: "memory", args: { op: "read", page: "projects/neonproj.md" } });
    const mark1 = /отпечаток (\w+)/.exec(memRead.result.content[0].text)?.[1] ?? "";
    fs.writeFileSync(notes, "# NeonProj\n\nЗаметка один.\nДругой ведущий дописал.\n");
    const memStale = await bridgeAsk(jServer, "call", { name: "memory", args: { op: "replace", page: "projects/neonproj.md", old: "Заметка один.", new: "Заметка два.", mark: mark1 } });
    const afterStale = fs.readFileSync(notes, "utf8");
    const mark2 = /отпечаток (\w+)/.exec((await bridgeAsk(jServer, "call", { name: "memory", args: { op: "read", page: "agent/projects/neonproj.md" } })).result.content[0].text)?.[1] ?? "";
    const memOk = await bridgeAsk(jServer, "call", { name: "memory", args: { op: "replace", page: "projects/neonproj.md", old: "Заметка один.", new: "Заметка два.", mark: mark2 } });
    // Страница в CRLF (свежий клон Windows): модель шлёт \n — фрагмент находится, страница остаётся в CRLF
    const crlfPage = path.join(agentDir, "projects", "crlf.md");
    fs.writeFileSync(crlfPage, "# Crlf\r\n\r\nодин\r\nдва\r\nтри");
    const memCall = async (args: Record<string, unknown>) => (await bridgeAsk(jServer, "call", { name: "memory", args: { page: "projects/crlf.md", ...args } })).result;
    const crlfMark = /отпечаток (\w+)/.exec((await memCall({ op: "read" })).content[0].text)?.[1] ?? "";
    const crlfOk = await memCall({ op: "replace", old: "один\nдва\n", new: "раз\nещё\nдва\n", mark: crlfMark });
    const crlfMark2 = /отпечаток (\w+)/.exec(crlfOk.content[0].text)?.[1] ?? "";
    const crlfMiss = await memCall({ op: "replace", old: "один\nдва\n", new: "x", mark: crlfMark2 });
    await memCall({ op: "append", text: "четыре\nпять" });
    const memOut = await bridgeAsk(jServer, "call", { name: "memory", args: { op: "append", page: "../secret.md", text: "x" } });
    const memIndex = await bridgeAsk(jServer, "call", { name: "memory", args: { op: "append", page: "INDEX.md", text: "x" } });
    const memNew = await bridgeAsk(jServer, "call", { name: "memory", args: { op: "append", page: "threads/jarvis.md", text: "Нить: разведка NeonProj." } });
    lp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Отправил разведку." } });
    lp.endPrompt(0);
    await settle();
    const lDenied: string = lp.prompts[1]?.text ?? "";
    lp.endPrompt(1);
    await settle();
    // Разведка отчитывается — отчёт приходит в ту же вкладку, ходом той же программы
    sp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Отчёт разведки: в проекте три модуля." } });
    sp.endPrompt(0);
    await settle();
    await settle();
    const lReport: string = lp.prompts[2]?.text ?? "";
    ok("вкладка на Gemini: правила ведущего из agent/CLAUDE.md с развёрнутыми @-вставками — в системной приписке; инструменты Jarvis — через мост, с memory и без браузера", () => {
      assert.ok(lAppend.includes("Правило-метка") && lAppend.includes("Индекс-метка: проекты владельца") && lAppend.includes("- конец правил"));
      assert.ok(!/^@INDEX\.md$/m.test(lAppend));
      assert.deepEqual(lNew.mcpServers.map((s: any) => [s.name, path.basename(s.args[0])]), [["jarvis", "bridge.mjs"]]);
      assert.ok(lTools.includes("dispatch_worker") && lTools.includes("memory") && lTools.includes("self_config"));
      assert.equal(g.view().browser, false);
      assert.match(lp.prompts[0].text, /Поручи разведку устройства NeonProj/);
    });
    ok("вкладка на Gemini: разведка поручена через мост — в ответе настоящий ID запуска, разведка — исполнитель этой вкладки на Gemini, её отчёт приходит в ту же вкладку", () => {
      assert.equal(picked(lp, "ql1")?.optionId, "allow");
      assert.ok(!lDispatch.result.isError && scout, lDispatch.result.content[0].text);
      assert.deepEqual([scout!.kind, scout!.role, scout!.model, scout!.parentRunId, scout!.lead], ["worker", "inspect", NEON, g.id, "jarvis"]);
      assert.match(sp.prompts[0].text, /Посмотри устройство проекта и дай отчёт/);
      assert.equal(lc.jarvis().id, g.id);
      assert.ok(lReport.includes("Отчёт разведки: в проекте три модуля.") && lReport.includes(scoutId), lReport);
      assert.ok(g.items.some((x) => x.k === "report" && x.from === scoutId));
    });
    ok("вкладка на Gemini: прямая запись памяти программой — отказ с указанием на memory; через memory проходит, устаревший отпечаток — отказ без записи; путь вне agent/ и страницы ядра — отказ", () => {
      assert.equal(picked(lp, "ql2")?.optionId, "deny");
      assert.ok(lDenied.includes("инструментом memory ядра"), lDenied);
      assert.ok(!memRead.result.isError && /Заметка один\./.test(memRead.result.content[0].text) && mark1.length === 16);
      assert.ok(memStale.result.isError && /устарел/.test(memStale.result.content[0].text));
      assert.equal(afterStale, "# NeonProj\n\nЗаметка один.\nДругой ведущий дописал.\n");
      assert.ok(!memOk.result.isError, memOk.result.content[0].text);
      assert.equal(fs.readFileSync(notes, "utf8"), "# NeonProj\n\nЗаметка два.\nДругой ведущий дописал.\n");
      assert.ok(!crlfOk.isError, crlfOk.content[0].text);
      assert.ok(crlfMiss.isError && /Фрагмента old на странице .* нет/.test(crlfMiss.content[0].text));
      assert.equal(fs.readFileSync(crlfPage, "utf8"), "# Crlf\r\n\r\nраз\r\nещё\r\nдва\r\nтри\r\nчетыре\r\nпять\r\n");
      assert.ok(memOut.result.isError && /вне папки памяти/.test(memOut.result.content[0].text));
      assert.ok(memIndex.result.isError && /собирает ядро/.test(memIndex.result.content[0].text));
      assert.ok(!memNew.result.isError && fs.readFileSync(path.join(agentDir, "threads", "jarvis.md"), "utf8") === "Нить: разведка NeonProj.\n");
    });
    ok("правило памяти ведущего в обе стороны: запись в agent/ ведущим на программе без своих правил — отказ с указанием на memory, на Claude Code — без вопроса; вне agent/ правило не действует", () => {
      const page = { file_path: path.join(paths.memory, "projects", "x.md"), content: "x" };
      assert.deepEqual(jarvisPolicy("Write", page, { memoryTool: true }), { behavior: "deny", message: MEMORY_DIRECT });
      assert.deepEqual(jarvisPolicy("Edit", page, { memoryTool: true }), { behavior: "deny", message: MEMORY_DIRECT });
      assert.deepEqual(jarvisPolicy("Write", page), { behavior: "allow", updatedInput: page });
      assert.equal(jarvisPolicy("Write", { file_path: P("readme.md"), content: "x" }, { memoryTool: true }), null);
      assert.equal(memoryWrite(false), null);
    });
    // Перезапуск ядра: разговор Claude Code из журнала поднимается своей моделью, а не моделью вкладки на другой программе;
    // первое же сообщение переносит его пакетом, чужую сессию не продолжая
    const lc2 = new Control({
      emit: () => undefined, projects: () => cProjs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => lSettings, query: lSdk.q, engines: [claude({ query: lSdk.q }), eng], persist: false, reportGapMs: 0, agentDir,
    });
    tidiedToday(lc2);
    lc2.restoreAll([snap(c1)]);
    const fromJournal = lc2.runs.get(c1.id)!;
    const journalModel = fromJournal.model;
    lc2.leads.senior.use(c1.id);
    const sessionsBefore = lSdk.sessions.length;
    const lc2Next = lc2.sendJarvis("Продолжим");
    await settle();
    ok("вкладка на Gemini: после перезапуска ядра разговор другой программы из журнала поднимается своей моделью и не продолжается чужой программой — первое сообщение переносит его пакетом", () => {
      assert.equal(journalModel, c1.model);
      assert.notEqual(lc2Next.id, c1.id);
      assert.equal(lc2Next.model, NEON);
      assert.equal((lc2Next.items.find((x) => x.k === "handoff") as any)?.program, "Claude → Antigravity CLI");
      assert.equal(lSdk.sessions.length, sessionsBefore);
      assert.ok(!procs.at(-1).sent.some((m: any) => m.method === "session/resume"));
    });
    for (const r of [scout, g, lc2Next]) r?.stop();
    await settle();

    // 18) Лимит подписки движка: ответ /usage → замер по группам и окнам → строки панели и порог запуска от Джарвиса
    const H = 3600e3;
    const usageOf = (groups: unknown[]) => JSON.stringify({ command: { name: "usage", data: { groups } } });
    const iso = (t: number) => new Date(t).toISOString();
    const gem = (week: number | null, five: number | null, at = Date.now()) => ({
      name: "Gemini Models", description: "Models within this group: Gemini 4 Neon, Gemini 5 Xenon",
      buckets: [
        { window: "weekly", ...(week === null ? {} : { remaining_fraction: week }), reset_time: iso(at + 72 * H) },
        { window: "5h", ...(five === null ? {} : { remaining_fraction: five }), reset_time: iso(at + 2 * H) },
      ],
    });
    const limFile = path.join(root, "limits-engines.json");
    const AG = [{ id: "antigravity", title: "Antigravity CLI", account: "Google" }];
    const reg18 = new Engines([claude(), eng], (id) => cSettings.engines?.[id]?.on);
    let clock = Date.now();
    const lprobe = new EngineLimitProbe(() => clock);
    let asks = 0;
    const askReg = () => (asks++, reg18.limits("antigravity"));

    cSettings.engines = {};
    const offLimited = reg18.limited();
    const offAsk = await reg18.limits("antigravity").then(() => "спросил", (e: Error) => e.message);
    cSettings.engines = { antigravity: { on: true } };
    world.oneShot = usageOf([gem(0.6, 0.06), { name: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5", buckets: [{ window: "weekly", remaining_fraction: 0.01, reset_time: iso(Date.now() + 9 * H) }] }]);
    const firstAsk = await lprobe.refresh("antigravity", askReg, { minGapMs: 600e3, file: limFile });
    const v1 = await readLimits(limFile, reg18.limited(), lprobe);
    const offView = await readLimits(limFile, [], lprobe);
    ok("лимит движка: «agy -p /usage» по группам — строка на окно с израсходованным процентом, моделями группы полными id, сбросом и временем замера; чужая группа и выключенный движок не показываются и не спрашиваются", () => {
      assert.deepEqual(offLimited, []);
      assert.match(offAsk, /выключен или лимит не отдаёт/);
      assert.equal(firstAsk, true);
      assert.equal(v1.engines.length, 1);
      const e = v1.engines[0]!;
      assert.deepEqual([e.engine, e.title, e.account, e.name, e.guardPct, e.probe.running, e.probe.lastError], ["antigravity", "Antigravity CLI", "Google", "Gemini", null, false, null]);
      assert.deepEqual(e.groups.map((g) => [g.group, g.models]), [["Gemini Models", ["antigravity/gemini-4-neon", "antigravity/gemini-5-xenon"]]]);
      assert.deepEqual(e.groups[0]!.windows.map((w) => [w.window, w.label, w.pct, w.fresh, w.at === clock, w.resetsAt! > Date.now()]), [["5h", "5 часов", 94, true, true, true], ["weekly", "неделя", 40, true, true, true]]);
      assert.equal(e.probe.lastAt, clock);
      assert.deepEqual(offView.engines, [], "выключенного движка в строках нет");
    });

    // Не чаще раза в десять минут для фона; кнопка — без промежутка; программа не ответила — прежний замер и ошибка словами
    clock += 5 * 60e3;
    const early18 = await lprobe.refresh("antigravity", askReg, { minGapMs: 600e3, file: limFile });
    const asksEarly = asks;
    clock += 6 * 60e3;
    world.oneShot = usageOf([gem(0.6, null)]);
    const late18 = await lprobe.refresh("antigravity", askReg, { minGapMs: 600e3, file: limFile });
    const v2 = await readLimits(limFile, AG, lprobe);
    const vGuard = await readLimits(limFile, [{ ...AG[0]!, name: "Gemini", guardPct: 95 }], lprobe);
    const lateAt = clock;
    clock += 60e3;
    world.oneShot = usageOf([gem(0.5, 0.06)]);
    await lprobe.refresh("antigravity", askReg, { file: limFile });
    const vHist = await readLimits(limFile, AG, lprobe);
    world.oneShot = "что-то незнакомое";
    const forced = await lprobe.refresh("antigravity", askReg, { file: limFile });
    const v3 = await readLimits(limFile, AG, lprobe);
    world.oneShot = "error: not signed in";
    const unsigned18 = await lprobe.refresh("antigravity", askReg, { file: limFile });
    const v4 = await readLimits(limFile, AG, lprobe);
    ok("лимит движка: фоновый запрос не чаще раза в десять минут, кнопка — без промежутка; окно без остатка в ответе — прежний замер со своим временем, а не ноль; программа не ответила или не вошла — ошибка словами, прежние числа остаются", () => {
      assert.deepEqual([early18, asksEarly, late18, asks], [false, 1, true, 5]);
      const w2 = v2.engines[0]!.groups[0]!.windows;
      assert.deepEqual(w2.map((w) => [w.window, w.pct, w.at === lateAt]), [["5h", 94, false], ["weekly", 40, true]]);
      assert.equal(forced, false);
      assert.match(v3.engines[0]!.probe.lastError!, /не отдала остаток лимита/);
      assert.deepEqual([unsigned18, v4.engines[0]!.probe.lastError], [false, "Войди в Gemini: Настройки → Подписки."]);
      for (const v of [v3, v4]) assert.deepEqual(v.engines[0]!.groups[0]!.windows.map((w) => w.pct), [94, 50]);
    });
    ok("лимит движка для «Топлива»: имя подписки и порог программы — из переданного списка (без них — account и null); история окна — точка на каждое изменение процента, повтор того же процента точки не добавляет", () => {
      assert.deepEqual([v2.engines[0]!.name, v2.engines[0]!.guardPct], ["Google", null]);
      assert.deepEqual([vGuard.engines[0]!.name, vGuard.engines[0]!.guardPct], ["Gemini", 95]);
      const hist = vHist.engines[0]!.groups[0]!.windows.map((w) => [w.window, w.history.map((p) => p.pct)]);
      assert.deepEqual(hist, [["5h", [94]], ["weekly", [40, 50]]]);
    });

    // Свежесть: срок сброса прошёл, замер раньше начала нынешнего окна, окно без срока старше своей длины, незнакомое окно без срока — нынешний процент неизвестен
    const now18 = Date.now();
    ok("лимит движка: старый замер помечается и в порог не идёт — срок сброса прошёл, замер до начала нынешнего окна, окно 5 часов без срока старше пяти часов, незнакомое окно без срока", () => {
      assert.equal(readingFresh({ window: "weekly", at: now18 - 8 * 24 * H, resetsAt: now18 - H }, now18), false);
      assert.equal(readingFresh({ window: "weekly", at: now18 - 6 * 24 * H, resetsAt: now18 + H }, now18), true);
      assert.equal(readingFresh({ window: "weekly", at: now18 - 8 * 24 * H, resetsAt: now18 + H }, now18), false, "замер старше недели при сроке через час — из прошлой недели");
      assert.equal(readingFresh({ window: "monthly", at: now18 - 40 * 24 * H, resetsAt: now18 + H }, now18), true, "у незнакомого окна длины нет — смотрится только срок");
      assert.equal(readingFresh({ window: "5h", at: now18 - 4 * H, resetsAt: null }, now18), true);
      assert.equal(readingFresh({ window: "5h", at: now18 - 6 * H, resetsAt: null }, now18), false);
      assert.equal(readingFresh({ window: "monthly", at: now18 - 1000, resetsAt: null }, now18), false);
      assert.deepEqual(Object.keys(ENGINE_WINDOWS), ["5h", "weekly"]);
    });

    // Порог: dispatch_worker на модели группы при свежем замере не ниже порога — карточка «Лимит Google N %»
    const gview = (wins: { window: string; pct: number; resetsAt: number | null; at?: number }[]) => [{
      engine: "antigravity", title: "Antigravity CLI", account: "Google", name: "Gemini", guardPct: null, probe: { running: false, lastError: null, lastAt: null },
      groups: [{ group: "Gemini Models", models: ["antigravity/gemini-4-neon", "antigravity/gemini-5-xenon"], windows: wins.map((w) => ({ label: w.window, ms: null, at: Date.now(), fresh: true, history: [], ...w })) }],
    }];
    let views: ReturnType<typeof gview> = [];
    const gSettings = fakeSettings({ engines: { antigravity: { on: true } } as Record<string, { on: boolean }>, autoChainLimit: 9 });
    const gSdk = multiSdk();
    const turns: string[] = [];
    const gctl = new Control({
      emit: () => undefined, projects: () => cProjs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => gSettings, query: gSdk.q, engines: [claude({ query: gSdk.q }), eng], persist: false, reportGapMs: 0,
      engineLimits: () => views, onEngineTurn: (id) => void turns.push(id),
    });
    await gctl.models();
    const gJ = gctl.sendJarvis("Отдай правки Neon");
    await settle();
    const gs = gSdk.sessions.at(-1)!;
    init(gs, "j-glimit");
    const gsend = async (model: string, task: string) => (await jarvisTools(gs).dispatch_worker.handler({ project: "NeonProj", role: "work", model, task }, {})).content[0].text as string;
    const fut = Date.now() + 2 * H;
    views = gview([{ window: "5h", pct: 95, resetsAt: fut }, { window: "weekly", pct: 40, resetsAt: fut + 70 * H }]);
    const at95 = await gsend(NEON, "Поправь шапку сайта");
    const xenon95 = await gsend("antigravity/gemini-5-xenon", "Поправь подвал сайта");
    const opus95 = await gsend("claude-opus-5-5", "Поправь меню сайта");
    views = gview([{ window: "5h", pct: 30, resetsAt: fut }, { window: "weekly", pct: 97, resetsAt: fut + 70 * H }]);
    const weekly97 = await gsend(NEON, "Поправь форму входа");
    views = gview([{ window: "5h", pct: 99, resetsAt: Date.now() - H }, { window: "weekly", pct: 60, resetsAt: fut + 70 * H }]);
    const staleHigh = await gsend(NEON, "Поправь карточку товара");
    views = [];
    const noReading = await gsend(NEON, "Поправь страницу оплаты");
    views = gview([{ window: "5h", pct: 94, resetsAt: fut }, { window: "weekly", pct: 50, resetsAt: fut + 70 * H }]);
    const at94 = await gsend(NEON, "Поправь страницу профиля");
    gSettings.engineGuardPct = 90;
    const own90 = await gsend(NEON, "Поправь страницу поиска");
    const gProposals = gJ.items.filter((x) => x.k === "proposal") as any[];
    const byOwner18 = gctl.startWorker({ projectId: "doc:neonproj", task: "Поправь сам каталог", model: NEON, mode: "auto" });
    ok("порог лимита Google: свежий замер группы не ниже 95 % (большее из окон 5 часов и неделя) — запуск на любой модели группы от Джарвиса ложится карточкой со словами про рабочую модель; 94 %, старый замер, нет замера, модель Claude и ручной запуск владельца не задеты; порог владельца меняет границу", () => {
      for (const t of [at95, xenon95]) assert.match(t, /^Лимит Google 95 %, можно запустить на рабочей модели \([^)]+\)\. Положил карточку предложения владельцу/);
      assert.match(weekly97, /^Лимит Google 97 %, можно запустить на рабочей модели/);
      assert.match(own90, /^Лимит Google 94 %, можно запустить на рабочей модели/);
      for (const t of [opus95, staleHigh, noReading, at94]) assert.doesNotMatch(t, /Лимит Google|Положил карточку/);
      const mid = (s: string) => s.replace(/ \([^)]+\)\.$/, ".");
      assert.deepEqual(gProposals.map((p) => [p.model, mid(p.why)]), [
        [NEON, "Лимит Google 95 %, можно запустить на рабочей модели."], ["antigravity/gemini-5-xenon", "Лимит Google 95 %, можно запустить на рабочей модели."],
        [NEON, "Лимит Google 97 %, можно запустить на рабочей модели."], [NEON, "Лимит Google 94 %, можно запустить на рабочей модели."],
      ]);
      assert.equal(byOwner18.model, NEON);
      assert.equal(groupPct(gview([{ window: "5h", pct: 99, resetsAt: fut }]), "claude-opus-5-5"), null);
    });

    // Ход исполнителя этого движка зовёт уточнение лимита; ход исполнителя Claude — нет
    await settle();
    const turnsBefore = turns.length;
    const ownProc = [...procs].reverse().find((p) => p.prompts.length && !p.closed)!;
    ownProc.endPrompt(ownProc.prompts.length - 1);
    await settle();
    const turnsAfter = turns.slice(turnsBefore);
    const claudeProc = gSdk.sessions.at(-1)!;
    init(claudeProc, "w-opus18");
    reply(claudeProc, say("Готово."));
    claudeProc.push({ type: "result", subtype: "success", result: "Готово.", is_error: false });
    await settle();
    ok("лимит движка: конец хода исполнителя программы с лимитом зовёт его уточнение; ход исполнителя Claude лимит движка не трогает", () => {
      assert.deepEqual(turnsAfter, ["antigravity"]);
      assert.equal(turns.length, turnsBefore + 1);
    });

    // Один запрос и один замер с консультантом Neon той же подписки
    const shotsBefore = shots.length;
    const pushed: { id: string; list: any[] }[] = [];
    reg18.watch((id, list) => void pushed.push({ id, list }));
    const N18 = neon({ spawn: spawn as any, killTree, env: () => env });
    world.oneShot = usageOf([gem(0.5, 0.8)]);
    const [engSide, neonSide] = await Promise.all([reg18.limits("antigravity"), N18.limits!()]);
    const shotsTogether = shots.length - shotsBefore;
    world.oneShot = usageOf([gem(0.3, 0.7)]);
    const neonOnly = await N18.limits!();
    cSettings.engines = {};
    world.oneShot = usageOf([gem(0.2, 0.7)]);
    await N18.limits!();
    cSettings.engines = { antigravity: { on: true } };
    ok("лимит движка и консультант Neon: одновременные вопросы — один процесс программы и один ответ; остаток, прочитанный консультантом, приходит движку замером; выключенному движку — нет", () => {
      assert.equal(shotsTogether, 1);
      assert.deepEqual(engSide?.map((l) => [l.window, l.remainingPct]), [["weekly", 50], ["5h", 80]]);
      assert.deepEqual(neonSide?.map((l) => [l.window, l.remainingPct]), [["неделя", 50], ["5 часов", 80]]);
      assert.deepEqual(neonOnly?.map((l) => l.remainingPct), [30, 70]);
      assert.deepEqual(pushed.map((p) => [p.id, p.list.map((l: any) => l.remainingPct).join(","), p.list[0].models[0]]), [["antigravity", "50,80", NEON], ["antigravity", "30,70", NEON]]);
    });
    // 19) Исчерпанный лимит подписки держит только запуски на её моделях (решение владельца 2026-11-29): отказ лимита в событии
    // сессии Claude закрывает запуски Claude, а исполнители Gemini идут по лимиту Google. Форма общая — по id движка: подменённый
    // второй движок со своим событием отказа держит только свои запуски, и его показания в учёт лимита Claude не идут.
    {
      const bSettings = fakeSettings({ engines: { antigravity: { on: true } } as Record<string, { on: boolean }>, autoChainLimit: 9 });
      const bSdk = multiSdk();
      const bReadings: unknown[] = [];
      const bctl = new Control({
        emit: () => undefined, projects: () => cProjs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: (m) => void bReadings.push(m),
        settings: () => bSettings, query: bSdk.q, engines: [claude({ query: bSdk.q }), eng], persist: false, reportGapMs: 0,
      });
      await bctl.models();
      const bJ = bctl.sendJarvis("Веди работу по проекту");
      await settle();
      const bjs = bSdk.sessions.at(-1)!;
      init(bjs, "j-blocked");
      const start = (model: string, task: string) => bctl.startWorker({ projectId: "doc:neonproj", task, model, mode: "auto", role: "work", parentRunId: bJ.id });
      const tryStart = (model: string, task: string) => {
        try {
          start(model, task);
          return "запущен";
        } catch (e) {
          return (e as Error).message;
        }
      };
      const msg = async (runId: string) => (await jarvisTools(bjs).message_worker.handler({ runId, text: "Уточнение к задаче" }, {})).content[0].text as string;
      const cw = start("claude-opus-5-5", "Правка на Claude до отказа");
      const gw = start(NEON, "Правка на Gemini до отказа");
      start(NEON, "Вторая правка на Gemini до отказа");
      await settle();
      const cq = start("claude-opus-5-5", "Вторая правка на Claude до отказа");
      const msgClaudeOpen = await msg(cw.id);
      const blockedOpen = [bctl.limitBlocked("haiku"), bctl.limitBlocked("claude-opus-5-5"), bctl.limitBlocked(NEON)];
      const fourBefore = [cw, gw, cq].map((r) => r.status);
      bjs.push({ type: "rate_limit_event", rate_limit_info: { status: "rejected", unifiedWindows: { seven_day: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } } });
      await settle();
      const gq = start(NEON, "Правка на Gemini после отказа");
      const claudeNew = tryStart("claude-sonnet-5-5", "Новая правка на Claude после отказа");
      const geminiNew = tryStart(NEON, "Новая правка на Gemini после отказа");
      const [msgClaude, msgGemini] = [await msg(cw.id), await msg(gw.id)];
      const resumeClaude = (bctl as any).cutPlan(cw, null, 0).act === "resume";
      const resumeGemini = (bctl as any).cutPlan(gw, null, 0).act === "resume";
      // Продолжение остановленного владельцем: Claude ждёт сброса своей подписки, Gemini стартует сразу
      bctl.stopRun(cq.id);
      bctl.stopRun(gq.id);
      bctl.sendRun(cq.id, "Продолжай правку");
      bctl.sendRun(gq.id, "Продолжай правку");
      await settle();
      const atBlock = [cq.status, gq.status];
      const whyAtBlock = bctl.list().find((v) => v.id === cq.id)?.queuedWhy ?? "";
      // Конец хода — ответ на последний запрос процесса: уточнение Джарвиса ушло вторым запросом и вытеснило первый
      const endTurn = (task: string) => {
        const p = procs.find((x) => x.prompts[0]?.text.startsWith(task))!;
        p.endPrompt(p.prompts.length - 1);
      };
      endTurn("Вторая правка на Gemini до отказа");
      await settle();
      const afterOther = cq.status;
      // Лимит сброшен: тот же исполнитель Claude стартует при следующей смене состояния (или по таймеру сброса)
      bctl.quota.set("claude", 0);
      endTurn("Правка на Gemini до отказа");
      await settle();
      const claudeAfterReset = cq.status;
      ok("лимит подписки: отказ лимита Claude закрывает новый запуск, продолжение, message_worker и автопродолжение только на моделях Claude — исполнители Gemini идут, как шли; лимит снят — Claude снова стартует", () => {
        assert.deepEqual(blockedOpen, [false, false, false]);
        assert.deepEqual(fourBefore, ["working", "working", "working"], "до отказа слотов нет: все стартуют сразу");
        assert.doesNotMatch(msgClaudeOpen, /Лимит подписки/);
        assert.deepEqual([bctl.limitBlocked("haiku"), bctl.limitBlocked("claude-opus-5-5"), bctl.limitBlocked(NEON)], [false, false, false], "после сброса");
        assert.match(claudeNew, /^Лимит подписки Claude исчерпан — запуски на её моделях до сброса не стартуют/);
        assert.equal(geminiNew, "запущен");
        assert.match(msgClaude, /^Лимит подписки Claude исчерпан — продолжение этого исполнителя до сброса заблокировано/);
        assert.doesNotMatch(msgGemini, /Лимит подписки/);
        assert.deepEqual([resumeClaude, resumeGemini], [false, true]);
        assert.deepEqual(atBlock, ["queued", "working"]);
        assert.match(whyAtBlock, /^ждёт сброса лимита \(Лимит подписки Claude исчерпан\)/);
        assert.equal(afterOther, "queued", "смена состояния исполнителя другой подписки ждущего лимита не отпускает");
        assert.notEqual(claudeAfterReset, "queued");
        assert.equal(bReadings.length, 1, "событие сессии Claude — в учёт лимита Claude");
      });
      for (const r of [...bctl.runs.values()]) r.stop();

      const oSdk = multiSdk();
      const other: Engine = {
        id: "other", title: "Other CLI", account: "Other Sub", traits: { classifier: true, browser: false, subagents: false, transcript: false, plan: true, readOnly: true, lead: false, worker: true, ownerMcp: false, projectRules: false },
        resolve: (n) => (n === "m1" ? n : null), models: async () => [{ id: "m1", title: "M1", hint: "", efforts: [] }], efforts: () => [], available: async () => ({ ok: true }), query: oSdk.q,
      };
      const oReadings: unknown[] = [];
      const octl = new Control({
        emit: () => undefined, projects: () => cProjs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: (m) => void oReadings.push(m),
        settings: () => fakeSettings({ engines: { other: { on: true } } as Record<string, { on: boolean }> }), query: oSdk.q, engines: [claude({ query: oSdk.q }), other], persist: false, reportGapMs: 0,
      });
      await octl.models();
      octl.startWorker({ projectId: "doc:neonproj", task: "Работа на другой программе", model: "other/m1", mode: "auto" });
      await settle();
      const os1 = oSdk.sessions.at(-1)!;
      init(os1, "w-other");
      // Другая программа говорит сигналом квоты из контракта движка (EngineEvent), а не событием Claude Code
      os1.push({ type: "quota", signal: { rejected: true, scope: "all", untilMs: Date.now() + 86400e3, windows: [{ id: "weekly", usedPct: 100, resetsAtMs: Date.now() + 86400e3, rejected: true }] } });
      await settle();
      const tryOther = (model: string) => {
        try {
          octl.startWorker({ projectId: "doc:neonproj", task: "Ещё работа после отказа", model, mode: "auto" });
          return "запущен";
        } catch (e) {
          return (e as Error).message;
        }
      };
      const [otherAgain, claudeBeside] = [tryOther("other/m1"), tryOther("claude-opus-5-5")];
      ok("лимит подписки: форма общая для любого движка — отказ в событии запуска другой программы держит только её модели, движок по умолчанию открыт, а её показания в учёт лимита Claude не идут", () => {
        assert.match(otherAgain, /^Лимит подписки Other Sub исчерпан/);
        assert.equal(claudeBeside, "запущен");
        assert.deepEqual([octl.limitBlocked("other/m1"), octl.limitBlocked("haiku"), octl.limitBlocked("claude-opus-5-5")], [true, false, false]);
        assert.deepEqual(oReadings, []);
      });
      for (const r of [...octl.runs.values()]) r.stop();
      await settle();
    }

    gctl.list().forEach((r) => gctl.get(r.id).stop());
    wRun.stop();
    jRun.stop();
    await settle();
    await new Promise((r) => setTimeout(r, 20));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
