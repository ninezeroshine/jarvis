// Исполнитель и ведущий на Codex: подменённый процесс codex.exe говорит по протоколу app-server, настоящая программа не
// запускается, модель не вызывается. Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import { spawn as spawnNode } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { declareCoreTools } from "../engines/coretools.ts";
import { codex } from "../engines/codex/index.ts";
import { codexEnv } from "../engines/codex/program.ts";
import { remaining, stopTree } from "../engines/codex/stop.ts";
import { CodexRpc } from "../engines/codex/rpc.ts";
import { failureOf } from "../engines/codex/translate.ts";
import type { EngineRunInfo } from "../engines/types.ts";
import { cliEnv } from "../env.ts";
import { Machine } from "../machine.ts";
import { Run } from "../runner.ts";
import { PIPE_VAR, TOKEN_VAR, ToolPipe } from "../tools/pipe.ts";
import { engineInbox, ok, pipeAsk, tick, until, watchEngine } from "./kit.ts";

const NATIVE = ["node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"];
const snap = (used: number) => ({
  limitId: "codex", limitName: null, credits: null, individualLimit: null, spendControlReached: null, planType: "plus", rateLimitReachedType: null,
  primary: { usedPercent: used, windowDurationMins: 300, resetsAt: 1_900_000_000 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1_900_500_000 },
});
type Proc = { env: Record<string, string>; sent: any[]; child: any; answers: Map<string, any>; notify(method: string, params: object): void; ask(id: string, method: string, params: object): void; release?: () => void };

/**
 * Подменённая программа Codex и движок поверх неё. world — что она ответит: hold — методы, на которые
 * молчит до release процесса, refuse — отказ протокола словами. killTree только закрывает подменённый процесс.
 */
export function fakeCodex(root: string) {
  const bin = path.join(root, "bin"), home = path.join(root, "home", ".jarvis", "engines", "codex"), proj = path.join(root, "proj");
  fs.mkdirSync(proj);
  fs.mkdirSync(path.dirname(path.join(bin, ...NATIVE)), { recursive: true });
  for (const f of [path.join(bin, "codex.cmd"), path.join(bin, ...NATIVE)]) fs.writeFileSync(f, "");
  const env = cliEnv({ PATH: bin, USERPROFILE: path.join(root, "home"), OPENAI_API_KEY: "sk-fake-1", JARVIS_PORT: "1", GEMINI_API_KEY: "sk-fake-2" });
  const world = {
    account: { type: "chatgpt", email: "x@example.com", planType: "plus" } as unknown,
    sandbox: "notConfigured", limits: { rateLimits: snap(40), rateLimitsByLimitId: null } as unknown, turns: 0, hookTrust: "trusted", reviewer: "user",
    onTurn: null as null | ((p: Proc, turnId: string) => void), hold: new Set<string>(), refuse: {} as Record<string, string>,
  };
  const procs: Proc[] = [];
  const spawn = (_file: string, _args: string[], opts: { env?: Record<string, string> } = {}) => {
    const child: any = new EventEmitter();
    Object.assign(child, { pid: 9100 + procs.length, stdout: new EventEmitter(), stderr: new EventEmitter() });
    const say = (o: unknown) => child.stdout.emit("data", Buffer.from(`${JSON.stringify(o)}\n`));
    const proc: Proc = { env: opts.env ?? {}, sent: [], child, answers: new Map(), notify: (method, params) => say({ method, params }), ask: (id, method, params) => say({ id, method, params }) };
    procs.push(proc);
    const answer = (m: any): unknown => {
      const thread = (id: string) => ({ thread: { id, sessionId: "s-1" }, model: m.params.model, reasoningEffort: "medium", approvalsReviewer: world.reviewer });
      if (m.method === "initialize") return { userAgent: "jarvis/0.177.3 (Windows)", codexHome: home, platformFamily: "windows", platformOs: "windows" };
      if (m.method === "account/read") return { account: world.account, userId: null, requiresOpenaiAuth: true };
      if (m.method === "windowsSandbox/readiness") return { status: world.sandbox };
      if (m.method === "account/rateLimits/read") return world.limits;
      if (m.method === "model/list") return { data: [{ id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "Sol", hidden: false }], nextCursor: null };
      if (m.method === "thread/start") return thread("th-1");
      if (m.method === "thread/resume") return thread(m.params.threadId);
      if (m.method === "turn/start") {
        const id = `turn-${++world.turns}`;
        setTimeout(() => world.onTurn?.(proc, id), 1);
        return { turn: { id, items: [], status: "inProgress", error: null } };
      }
      if (m.method === "turn/steer") return { turnId: m.params.expectedTurnId };
      if (m.method === "hooks/list") {
        const h = proc.sent.find((x) => x.method === "thread/start" || x.method === "thread/resume")?.params?.config?.hooks?.PreToolUse?.[0]?.hooks?.[0];
        return { data: [{ cwd: proj, hooks: h ? [{ key: "k", eventName: "preToolUse", handlerType: "command", command: h.command, enabled: true, trustStatus: world.hookTrust, source: "sessionFlags" }] : [], warnings: [], errors: [] }] };
      }
      if (m.method === "mcpServerStatus/list") return { data: [{ name: m.params.serverName, runtimeStatus: "connected", tools: { ping: { name: "ping", inputSchema: { type: "object" } } } }], nextCursor: null };
      return m.method === "turn/interrupt" ? {} : null;
    };
    child.stdin = {
      on: () => undefined,
      end: () => setTimeout(() => child.emit("close", 0), 1),
      write: (s: string) => {
        for (const l of s.split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          proc.sent.push(m);
          const reply = () => say(world.refuse[m.method] ? { id: m.id, error: { code: -32600, message: world.refuse[m.method] } } : { id: m.id, result: answer(m) });
          if (world.hold.has(m.method)) proc.release = reply;
          else if (m.method && m.id !== undefined) reply();
          else if (!m.method && m.id !== undefined) proc.answers.set(String(m.id), m.result ?? { error: m.error });
        }
      },
    };
    return child;
  };
  const killed: number[] = [];
  const killTree = (pid: number) => {
    killed.push(pid);
    setTimeout(() => procs.find((x) => x.child.pid === pid)?.child.emit("close", null), 1);
  };
  const deps = { spawn: spawn as any, env: () => env, home: () => home, killTree, idleMs: 30, cancelWaitMs: 40 };
  const eng = codex(deps);
  const sent = (p: Proc, method: string) => p.sent.filter((m) => m.method === method);
  const sessions = () => procs.filter((p) => p.sent.some((m) => m.method === "thread/start" || m.method === "thread/resume"));
  const T = (p: Proc, turnId: string) => ({
    item: (item: object) => p.notify("item/completed", { threadId: "th-1", turnId, item, startedAtMs: 1, completedAtMs: 2 }),
    done: (status: string, error: unknown = null) => p.notify("turn/completed", { threadId: "th-1", turn: { id: turnId, items: [], status, error } }),
  });
  const said = (id: string, text: string) => ({ type: "agentMessage", id, text, phase: null, memoryCitation: null, delivery: null, questions: null });
  /** Вызов хука preToolUse так, как его шлёт мост: строка в канал с ключом из окружения процесса. */
  const gate = (e: Record<string, string>, tool_name: string, tool_input: object, id: string, turn_id = `turn-${world.turns}`) =>
    pipeAsk(e[PIPE_VAR]!, e[TOKEN_VAR]!, { op: "gate", event: { session_id: "th-1", turn_id, cwd: proj, hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: id } });
  const open = (over: Record<string, unknown> = {}, engine = eng, run?: EngineRunInfo) => {
    const inbox = engineInbox();
    const s = engine.query({ prompt: inbox.it as any, options: { cwd: proj, model: "gpt-6.2-sol", maxTurns: 150, canUseTool: async () => ({ behavior: "allow", updatedInput: {} }), ...over } as any, ...(run ? { run } : {}) });
    return { s, inbox, ...watchEngine(s) };
  };
  return { proj, home, world, procs, killed, deps, eng, sent, sessions, T, said, gate, open };
}

export async function codexRun() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-codex-run-"));
  const { proj, home, world, killed, deps, eng, sent, sessions, T, said, gate, open } = fakeCodex(root);
  const hooked = { hooks: { PreToolUse: [{ hooks: [async () => ({})] }] } };
  const worker = (role: "work" | "inspect" = "work"): EngineRunInfo => ({ kind: "worker", role });
  try {
    ok("окружение Codex — белый список: ни ключей OpenAI, ни JARVIS_*", () => assert.deepEqual(Object.keys(codexEnv(deps, home)).sort(), ["CODEX_HOME", "PATH", "USERPROFILE"]));

    // ---------- исполнитель: ход, карточка, перехват, остановка, продолжение ----------
    const run = new Run(
      { kind: "worker", title: "Задача на Codex", cwd: proj, projectId: "doc:x", parentRunId: null, role: null, model: "gpt-6.2-sol", effort: null, mode: "auto", maxTurns: 150, options: {} } as any,
      { query: eng.query, emit: () => undefined, onQuota: () => undefined } as any,
    );
    const cards = () => run.items.filter((x) => x.k === "permission") as any[];
    const click = async (n: number, allow: boolean) => {
      await until(() => cards().length > n);
      run.decide(cards()[n].id, { kind: "permission", allow });
    };
    run.send("owner", "Проверь статус репозитория");
    await until(() => world.turns === 1);
    const p1 = sessions()[0]!;
    for (const reasoning_effort of ["low", "medium", "ultra", "persistent"]) {
      const r = await gate(p1.env, "collaborationspawn_agent", { reasoning_effort }, "spawn-" + reasoning_effort);
      assert.match(String(r.deny), /reasoning_effort/);
    }
    const pass = await gate(p1.env, "Bash", { command: "git status" }, "g1");
    const refusing = gate(p1.env, "Bash", { command: "git push origin main" }, "g2");
    await click(0, false);
    const refused = await refusing;
    const allowing = gate(p1.env, "Bash", { command: "git push origin main" }, "g3");
    await click(1, true);
    const allowed = await allowing;
    const cmd = { kind: "command", cwd: proj, environmentId: null, threadId: "th-1", turnId: "turn-1", startedAtMs: 1 };
    p1.ask("q1", "item/commandExecution/requestApproval", { ...cmd, itemId: "c1", command: "git push --force origin main" });
    await click(2, false);
    await until(() => p1.answers.has("q1"));
    const working = run.status;
    T(p1, "turn-1").item(said("m1", "Готово: ветка main."));
    T(p1, "turn-1").done("completed");
    await until(() => run.status === "idle");
    ok("Codex: ход доходит до итога — папка проекта, одобрения решает ядро, ответ в ленте, запуск свободен", () => {
      const start = sent(p1, "thread/start")[0].params;
      assert.equal(start.config.agents.default_subagent_reasoning_effort, "high");
      assert.equal(sent(p1, "turn/start")[0].params.effort, "high");
      assert.deepEqual([start.cwd, start.approvalPolicy, start.approvalsReviewer], [proj, "on-request", "user"]);
      assert.deepEqual([working, run.status, run.lastReplyText(100)], ["working", "idle", "Готово: ветка main."]);
    });
    ok("Codex: безопасная команда без клика; git push — карточка, отказ владельца доходит до программы и перехватом, и ответом на её вопрос", () => {
      assert.deepEqual([pass, allowed], [{ id: 1 }, { id: 1 }]);
      assert.match(cards()[0].title, /git push/);
      assert.ok(refused.deny);
      assert.deepEqual(p1.answers.get("q1"), { decision: "decline" });
    });
    run.stop();
    await until(() => killed.length > 0);
    const revoked = await gate(p1.env, "Bash", { command: "git status" }, "g4");
    world.onTurn = (p, id) => (T(p, id).item(said("m2", "Продолжаю.")), T(p, id).done("completed"));
    run.send("owner", "Продолжай");
    await until(() => run.lastReplyText(100) === "Продолжаю.");
    ok("Codex: «Остановить» снимает процесс и отзывает его ключ; новое сообщение продолжает тот же разговор", () => {
      assert.deepEqual(killed, [p1.child.pid]);
      assert.match(revoked.error ?? "", /Ключ запуска не действует/);
      assert.deepEqual([sessions().length, sent(sessions()[1]!, "thread/resume")[0].params.threadId], [2, "th-1"]);
    });
    run.stop();

    // ---------- до первого хода: вход, проверяющий, перехват, песочница, лимит ----------
    const refusal = async (change: Partial<typeof world>, over = hooked as Record<string, unknown>) => {
      const was = { ...world };
      Object.assign(world, change);
      const x = open(over, codex(deps), worker());
      x.inbox.push("Сделай");
      const turns = world.turns;
      await until(() => x.got.some((m) => m.type === "thrown" || m.type === "closed" || m.type === "result" || m.apiKeySource === "ANTHROPIC_API_KEY"));
      Object.assign(world, { ...was, turns: world.turns });
      x.s.close();
      x.inbox.close();
      return { x, why: x.of("thrown")[0]?.message ?? "", started: world.turns - turns };
    };
    const keyed = await refusal({ account: { type: "apiKey" } });
    const reviewer = await refusal({ reviewer: "auto_review" });
    const untrusted = await refusal({ hookTrust: "untrusted" });
    const strange = await refusal({ sandbox: "somethingNew" });
    const full = await refusal({ limits: { rateLimits: snap(100), rateLimitsByLimitId: null } });
    ok("Codex с входом по ключу API: запуск помечен платным и не начат", () => {
      assert.ok(keyed.x.of("system")[0].apiKeySource !== "none");
      assert.equal(keyed.started, 0);
    });
    ok("Codex не начинает ход, если одобрения решает не ядро, перехват не доверен или состояние песочницы неизвестно", () => {
      assert.match(reviewer.why, /своему проверяющему.*запуск не начат/);
      assert.match(untrusted.why, /перехват ядра Jarvis не принят программой/);
      assert.match(strange.why, /запуск не начат/);
      assert.deepEqual([reviewer.started, untrusted.started, strange.started], [0, 0, 0]);
    });
    ok("лимит ChatGPT исчерпан — ход не уходит, причина названа лимитом", () => {
      assert.equal(full.started, 0);
      assert.equal(full.x.of("failure").at(-1).kind, "quota");
      assert.deepEqual(["usageLimitExceeded", "unauthorized"].map((c) => failureOf({ message: "m", codexErrorInfo: c } as any).kind), ["quota", "auth"]);
    });

    // ---------- посреди хода: упавший перехват и порог ----------
    world.onTurn = (p, id) => p.notify("hook/completed", { threadId: "th-1", turnId: id, run: { id: "h1", eventName: "preToolUse", status: "failed", entries: [] } });
    const broken = open(hooked, codex(deps), worker());
    broken.inbox.push("Работай");
    await until(() => broken.of("thrown").length > 0);
    const brokenPid = sessions().at(-1)!.child.pid;
    world.onTurn = null;
    const guarded = open({}, codex(deps), { kind: "worker", role: null, guardPct: () => 85, note: () => undefined });
    guarded.inbox.push("Проверка", undefined, (used) => ((used ?? 0) >= 85 ? "порог" : null));
    const n = world.turns;
    await until(() => world.turns > n);
    const pr = sessions().at(-1)!;
    pr.notify("account/rateLimits/updated", { rateLimits: snap(84) });
    const before = sent(pr, "turn/interrupt").length;
    pr.notify("account/rateLimits/updated", { rateLimits: snap(86) });
    await until(() => guarded.of("closed").length > 0);
    guarded.inbox.close();
    ok("Codex: перехват ядра упал — запуск снят с причиной, а не идёт дальше без проверки", () => {
      assert.match(broken.of("thrown")[0].message, /Перехват ядра Jarvis у Codex не сработал/);
      assert.ok(killed.includes(brokenPid));
    });
    ok("Codex: расход дошёл до порога владельца посреди хода — ход прерван", () => {
      assert.deepEqual([before, sent(pr, "turn/interrupt").length], [0, 1]);
      assert.match(guarded.of("result")[0].limitReason, /порога.*85/);
    });

    // ---------- разведка и ведущий ----------
    const scout = open(hooked, codex(deps), worker("inspect"));
    scout.inbox.push("Посмотри");
    const at = sessions().length;
    await until(() => sessions().length > at);
    const box = sent(sessions().at(-1)!, "thread/start")[0].params;
    scout.s.close();
    scout.inbox.close();
    ok("разведка на Codex запускается в песочнице только на чтение и без субагентов", () => assert.deepEqual([box.sandbox, box.config.agents], ["read-only", undefined]));

    const pipe = new ToolPipe(`check-codex-${process.pid}`);
    const ran: string[] = [];
    const server = declareCoreTools({ type: "sdk", name: "jarvis" }, [
      { name: "ping", description: "Проба", schema: z.object({ say: z.string().optional() }) as any, run: (a) => (ran.push(String(a.say ?? "")), { ok: true, content: [{ type: "text", text: "pong" }] }) },
    ]);
    const lead = open(
      { mcpServers: { jarvis: server }, canUseTool: async (_n: string, input: any) => (input.say === "нельзя" ? { behavior: "deny", message: "нельзя по политике" } : { behavior: "allow", updatedInput: input }) },
      codex({ ...deps, pipe }),
    );
    lead.inbox.push("Привет");
    const m = world.turns;
    await until(() => world.turns > m);
    const token = String(sent(sessions().at(-1)!, "thread/start")[0].params.config.mcp_servers.jarvis.env[TOKEN_VAR]);
    const ping = (args: object, key = token) => pipeAsk(pipe.path, key, { op: "call", name: "ping", args });
    const [yes, no, alien] = [await ping({ say: "можно" }), await ping({ say: "нельзя" }), await ping({ say: "чужой" }, "0".repeat(43))];
    lead.s.close();
    lead.inbox.close();
    await until(() => pipe.size === 0);
    const late = await ping({ say: "поздно" });
    ok("инструменты ядра у Codex: каждый вызов решает ядро; чужой ключ и ключ законченного запуска — отказ, инструмент не выполнен", () => {
      assert.equal(yes.result.content[0].text, "pong");
      assert.equal(no.result.isError, true);
      for (const r of [alien, late]) assert.match(r.error ?? "", /Ключ запуска не действует/);
      assert.deepEqual(ran, ["можно"]);
    });

    const written: string[] = [];
    const pipeOnly: any = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { on: () => undefined, write: (s: string) => void written.push(s), end: () => undefined } });
    const rpc = new CodexRpc(pipeOnly, { notify: () => undefined, exit: () => undefined });
    const refusals = Promise.all(["account/rateLimitResetCredit/consume", "account/sendAddCreditsNudgeEmail"].map((m) => rpc.call(m as any, {}).then(() => "ушёл", (e: Error) => e.message)));
    const leaked = [...written];
    pipeOnly.emit("close", 0);
    const words = await refusals;
    ok("запрос к Codex, который тратит кредит сброса или просит купить кредиты, в программу не уходит", () => {
      assert.deepEqual(leaked, []);
      for (const w of words) assert.match(w, /Jarvis программе Codex не шлёт/);
    });

    // ---------- настоящее дерево процессов ----------
    ok("номер процесса выдан другому после остановки — чужой процесс не трогаем", () => {
      const row = (pid: number, born: number, ppid: number) => ({ pid, ppid, born, bytes: 0, name: "test", cmd: "" });
      assert.deepEqual(remaining(new Map([[101, 1000], [102, 1100]]), [row(101, 1300, 0), row(102, 1100, 101), row(103, 1400, 101)], 1500), [102]);
    });
    if (process.platform === "win32") {
      const proc = spawnNode(process.execPath, ["-e", "const c = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},60000) // шаг → шаг'], {windowsHide:true}); console.log(c.pid)"], { windowsHide: true });
      const childPid = await new Promise<number>((resolve, reject) => {
        proc.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
        proc.once("error", reject);
      });
      const seen = (await new Machine().snapshot()).list?.find((x) => x.pid === childPid)?.cmd;
      const problem = await stopTree({}, proc.pid!, () => proc.exitCode !== null || proc.signalCode !== null);
      ok("остановка снимает настоящий процесс вместе с его потомком; русские буквы и стрелка в командной строке снимку процессов не мешают", () => {
        assert.match(seen ?? "снимка нет", /шаг → шаг/);
        assert.equal(problem, null);
        for (const pid of [childPid, proc.pid!]) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      });
    }
    await tick();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
