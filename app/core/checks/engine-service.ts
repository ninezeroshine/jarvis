// Любая из трёх программ может быть единственной: советы уровня мышления, карточка подписки, сбой входа, служебный вызов
// (Engine.ask), окно контекста, список моделей Gemini на диске. Все программы подменены: процесс — объект в памяти.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { antigravity } from "../engines/antigravity/index.ts";
import { jsonObject } from "../engines/answer.ts";
import { claude, serviceProcess } from "../engines/claude.ts";
import { codex } from "../engines/codex/index.ts";
import { NO_SHELL } from "../engines/codex/program.ts";
import { engineList } from "../engines/index.ts";
import { Engines, type Engine, type EngineAsk } from "../engines/types.ts";
import { Control } from "../control.ts";
import { ROLES } from "../roles.ts";
import { DEFAULT_SETTINGS } from "../schedule.ts";
import { applySettings } from "../settings-patch.ts";
import { fakeSettings, init, multiSdk, ok, tick, until } from "./kit.ts";

const settle = async (n = 6) => {
  for (let i = 0; i < n; i++) await tick();
};
/** Чем кончился вызов: ответ или ошибка с её видом. */
const outcome = (p: Promise<unknown>) => p.then((value) => ({ value, error: "", kind: "" }), (e: Error & { kind?: string }) => ({ value: undefined, error: e.message, kind: e.kind ?? "" }));
const SCHEMA = { type: "object", properties: { now: { type: "string" } }, required: ["now"], additionalProperties: false };
const askOf = (cwd: string, model: string, over: Partial<EngineAsk> = {}): EngineAsk => ({ system: "Ты пишешь сводку.", prompt: "Проект «Пример»", schema: SCHEMA, model, effort: "low", signal: new AbortController().signal, cwd, ...over });
/** Один ход движка: все события до конца потока. */
async function turn(e: Engine, options: Record<string, unknown>): Promise<any[]> {
  async function* once() {
    yield { type: "user", message: { role: "user", content: "Привет" }, parent_tool_use_id: null } as any;
  }
  const got: any[] = [];
  try {
    for await (const m of e.query({ prompt: once(), options: options as any })) got.push(m);
  } catch (err) {
    got.push({ type: "thrown", message: (err as Error).message });
  }
  return got;
}

export async function engineService() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-engine-service-"));
  const bin = path.join(root, "bin");
  const empty = path.join(root, "empty");
  const proj = path.join(root, "proj");
  const tmp = path.join(root, "tmp");
  const userHome = path.join(root, "home");
  for (const d of [bin, empty, proj, tmp, userHome]) fs.mkdirSync(d);
  for (const f of ["agy", "agy.cmd", "claude", "claude.cmd"]) fs.writeFileSync(path.join(bin, f), "");
  const env = { PATH: bin, PATHEXT: ".EXE;.CMD", USERPROFILE: userHome, TEMP: tmp };

  // ---------- Разбор ответа и советы ----------
  ok("служебный вызов: объект находится в ограждении кода и среди фраз, скобки в строках не мешают; массив, мусор и оборванный ответ — ошибка, а не объект из середины", () => {
    assert.deepEqual(jsonObject('```json\n{"now":"а"}\n```'), { now: "а" });
    assert.deepEqual(jsonObject('Вот ответ [1] по {полям}: {"now":"скобка } и \\" кавычка","in":{"x":[1]}} — готово'), { now: 'скобка } и " кавычка', in: { x: [1] } });
    for (const bad of ["", "нет ответа", '[{"now":"а"}]', '{"now":"а","in":{"now":"б"}', '{"now":"а",,"in":{"now":"б"}}']) assert.throws(() => jsonObject(bad), /не JSON-объектом/, bad);
  });
  const three = engineList({ claude: { query: () => assert.fail("совет программу не спрашивает") as never } });
  ok("движки: совет уровня мышления есть у каждой программы для каждой роли, которую она ведёт, с причиной словами; PDF как есть принимает только Claude", () => {
    const table = Object.fromEntries(three.map((e) => [e.id, Object.entries(e.advice ?? {}).map(([role, a]) => `${role} ${a.effort}`).join(", ")]));
    assert.deepEqual(table, {
      claude: "lead medium, work medium, plan high, inspect medium, review high, consult high, service low, morning medium",
      antigravity: "lead high, work high, plan high, inspect low, review high, service low, morning medium",
      codex: "lead medium, work medium, plan high, inspect medium, review medium, consult medium, service low, morning medium",
    });
    for (const e of three) for (const [role, a] of Object.entries(e.advice!)) {
      assert.ok((ROLES as readonly string[]).includes(role), role);
      assert.ok(/[а-я]/.test(a.why) && a.why.length <= 70, `${e.id} ${role}: ${a.why}`);
    }
    assert.deepEqual(three.map((e) => [e.id, e.traits.nativePdf === true]), [["claude", true], ["antigravity", false], ["codex", false]]);
  });

  // ---------- Claude Code: подменённый Agent SDK ----------
  {
    const world = { account: {} as Record<string, unknown> | Error, models: [] as unknown[], script: [] as unknown[], hang: false };
    const calls: { options: any; prompt: unknown; closed: number }[] = [];
    const query = ((p: { prompt: unknown; options: any }) => {
      const call = { options: p.options, prompt: p.prompt, closed: 0 };
      calls.push(call);
      const it = (async function* () {
        yield* world.script;
        if (world.hang) await new Promise((_, rej) => p.options.abortController.signal.addEventListener("abort", () => rej(new Error("Claude Code process aborted by user"))));
      })();
      return Object.assign(it, {
        interrupt: async () => undefined,
        close: () => void call.closed++,
        accountInfo: async () => {
          if (world.account instanceof Error) throw world.account;
          return world.account;
        },
        supportedModels: async () => world.models,
      });
    }) as any;
    const eng = claude({ query, env: () => env });
    const bare = claude({ query, env: () => ({ ...env, PATH: empty }) });
    const status = async (account: Record<string, unknown> | Error, e = eng) => ((world.account = account), e.status!());

    const out = await status({ apiProvider: "firstParty" });
    const outReady = await eng.available();
    const outBare = await status({}, bare);
    const inside = await status({ email: "owner@example.com", subscriptionType: "Claude Ultra", apiProvider: "firstParty" });
    const insideReady = await eng.available();
    const insideBare = await status({ email: "owner@example.com", subscriptionType: "Claude Pro" }, bare);
    const others = [
      await status({ apiKeySource: "ANTHROPIC_API_KEY", subscriptionType: "Claude Pro", email: "owner@example.com" }),
      await status({ apiProvider: "bedrock" }),
      await status({ email: "owner@example.com" }),
      await status(new Error("spawn ENOENT")),
    ];
    // Старшая модель на Pro идёт за отдельные кредиты: тариф приходит и с карточкой, и вместе со списком моделей
    const money = (e = eng) => ["fable", "fable[1m]", "claude-fable-5-2", "opus", "gpt-6-astra"].map((m) => e.paid!(m));
    const plans: unknown[] = [];
    for (const plan of ["Claude Pro", "pro", "Claude Max", "Claude Ultra"]) plans.push(await status({ email: "owner@example.com", subscriptionType: plan }).then(() => money()));
    const fresh = claude({ query, env: () => env });
    const unknown = money(fresh);
    world.account = { email: "owner@example.com", subscriptionType: "Claude Pro" };
    world.models = [{ value: "opus", displayName: "Opus" }];
    await fresh.models();
    const listed = money(fresh);
    world.models = [];
    ok("Claude, тариф: на Pro старшая модель названа платной словами, на Max и Ultra — нет; рабочая не платная нигде, неизвестный тариф никого не пугает; список моделей узнаёт тариф сам", () => {
      const words = "Fable не входит в тариф Claude Pro: расход списал бы отдельные деньги";
      const paid = [words, words, words, null, null];
      const free = [null, null, null, null, null];
      assert.deepEqual(plans, [paid, paid.map((x) => x && x.replace("Claude Pro", "Claude pro")), free, free]);
      assert.deepEqual([unknown, listed], [free, paid]);
    });
    const before = calls.length;
    await Promise.all([eng.status!(), eng.status!()]);
    ok("Claude, карточка: вход и тариф говорит сам Claude Code без сообщения модели, процесс закрыт всегда; не вошёл — просьба войти, а не «проблема»; ключ API, чужой поставщик и вход без подписки — и проблема словами, и просьба войти", () => {
      assert.deepEqual([out.account, out.problem, out.auth, out.installed], [null, null, "Войди в Claude: Настройки → Подписки", true]);
      assert.deepEqual(out.setup, { install: "npm install -g @anthropic-ai/claude-code", login: "claude auth login" });
      assert.match(out.version ?? "", /^\d+\.\d+\.\d+/);
      assert.deepEqual([inside.account, inside.problem, inside.auth], [{ kind: "claude.ai", email: "owner@example.com", plan: "Claude Ultra" }, null, null]);
      for (const [st, re] of [[others[0], /ключом API \(ANTHROPIC_API_KEY\)/], [others[1], /bedrock/], [others[2], /без подписки/], [others[3], /не ответил: spawn ENOENT/]] as const) {
        assert.match(st!.problem ?? "", re);
        // Ответила, но вошла не подпиской — поможет вход; не ответила — о входе не известно ничего
        assert.deepEqual([st!.account, st!.auth], [null, st === others[3] ? null : "Войди в Claude: Настройки → Подписки"]);
        assert.ok(!JSON.stringify(st).includes("owner@example.com"), "почта — только у вошедшей подписки");
      }
      assert.ok(calls.every((c) => c.closed === 1 && typeof c.prompt !== "string" && c.options.persistSession === false && c.options.tools.length === 0));
      assert.equal(calls.length - before, 1, "два вопроса рядом — один процесс");
    });
    ok("Claude, карточка: команда claude в терминале нужна только для входа — вход уже есть, значит программа на месте", () => {
      assert.deepEqual([outBare.installed, insideBare.installed], [false, true]);
      assert.deepEqual([outReady, insideReady], [{ ok: true, auth: "Войди в Claude: Настройки → Подписки" }, { ok: true }]);
    });
    calls.length = 0;
    const hung = await outcome(serviceProcess(query, () => new Promise<never>(() => undefined), 15, "нет ответа"));
    ok("Claude: служебный процесс, который молчит дольше срока, закрывается", () => assert.deepEqual([hung.error, calls[0]!.closed], ["нет ответа", 1]));

    // Ход: сбой входа и окно контекста
    const said = (model: string, more = {}) => ({ type: "assistant", parent_tool_use_id: null, message: { id: "m", model, content: [{ type: "text", text: "Ответ" }] }, ...more });
    const result = (modelUsage: Record<string, unknown>) => ({ type: "result", subtype: "success", is_error: false, modelUsage });
    const usage = (contextWindow: number) => ({ inputTokens: 1, outputTokens: 1, contextWindow });
    world.script = [said("<synthetic>", { error: "authentication_failed" }), result({})];
    const refused = await turn(eng, {});
    const refusedReady = await eng.available();
    world.models = [{ value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus", description: "" }, { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "" }];
    const noWindow = (await eng.models(true)).map((m) => [m.id, m.window]);
    world.script = [said("claude-opus-5-6"), said("claude-haiku-5-5", { parent_tool_use_id: "t1" }), result({ "claude-haiku-5-5": usage(200_000), "claude-opus-5-6[1m]": usage(1_000_000) }), result({ "claude-opus-5-6[1m]": usage(1_000_000) }), result({ "claude-opus-5-6": usage(400_000) })];
    const talked = await turn(eng, {});
    const windowed = (await eng.models()).map((m) => [m.id, m.window]);
    ok("Claude, ход: «не вошёл» — причина auth перед репликой программы, и готовность её помнит до первого ответа модели", () => {
      assert.deepEqual(refused.map((m) => m.type), ["failure", "assistant", "result"]);
      assert.deepEqual(refused[0], { type: "failure", kind: "auth", text: "Войди в Claude: Настройки → Подписки" });
      assert.deepEqual(refusedReady, { ok: true, auth: "Войди в Claude: Настройки → Подписки" });
    });
    ok("Claude, окно контекста: из расхода итога, по модели разговора, а не субагента; повтор того же окна молчит; список моделей называет окно после хода, до него — null", () => {
      assert.deepEqual(talked.map((m) => (m.type === "window" ? m.window : m.type)), ["assistant", "assistant", 1_000_000, "result", "result", 400_000, "result"]);
      assert.deepEqual(noWindow, [["opus", null], ["haiku", null]]);
      assert.deepEqual(windowed, [["opus", 400_000], ["haiku", 200_000]]);
    });

    // Служебный вызов
    calls.length = 0;
    const init = { type: "system", subtype: "init", apiKeySource: "none" };
    const answer = { type: "result", subtype: "success", is_error: false, structured_output: { now: "ок" } };
    const tool = (name: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name, input: {} }] } });
    const run = (script: unknown[], over: Partial<EngineAsk> = {}) => ((world.script = script), outcome(eng.ask!(askOf(proj, "haiku", over))));
    const good = await run([init, tool("StructuredOutput"), answer]);
    const bad = [
      await run([init, tool("Bash"), answer]),
      await run([{ ...init, apiKeySource: "ANTHROPIC_API_KEY" }, answer]),
      await run([init, { type: "assistant", error: "authentication_failed", message: { content: [] } }, answer]),
      await run([init, { type: "assistant", error: "server_error", message: { content: [{ type: "text", text: "API Error: 500" }] } }, answer]),
      await run([init, { type: "result", subtype: "error_max_structured_output_retries", is_error: true }]),
      await run([init]),
    ];
    // Что служебный вызов сказал о входе, то и отвечает готовность
    const replied = { type: "assistant", message: { model: "claude-haiku-5-5", content: [{ type: "text", text: "Думаю" }] } };
    const ready: unknown[] = [];
    for (const script of [
      [init, { type: "assistant", error: "authentication_failed", message: { model: "<synthetic>", content: [] } }, answer],
      [init, { type: "assistant", error: "server_error", message: { model: "<synthetic>", content: [] } }, answer],
      [init, replied, answer],
    ]) {
      await run(script);
      ready.push(await eng.available());
    }
    const asleep = claude({ query, env: () => env });
    const beforeWarm = calls.length;
    await new Engines([asleep], () => true).warm("claude");
    const warmed = calls.length - beforeWarm;
    const abort = new AbortController();
    world.hang = true;
    const mid = run([init], { signal: abort.signal });
    await settle(2);
    abort.abort(new Error("срок вышел"));
    const aborted = await mid;
    const started = calls.length;
    const never = await run([init, answer], { signal: abort.signal });
    world.hang = false;
    ok("Claude, служебный вызов: ответ по схеме от самого Claude Code, без инструментов, MCP, скиллов и записи сессии; уровень мышления передан", () => {
      assert.deepEqual(good.value, { now: "ок" });
      const o = calls[0]!.options;
      assert.deepEqual([o.tools, o.skills, o.mcpServers, o.settingSources, o.persistSession, o.strictMcpConfig], [[], [], {}, [], false, true]);
      assert.deepEqual([o.model, o.effort, o.cwd, o.systemPrompt, o.outputFormat], ["haiku", "low", proj, "Ты пишешь сводку.", { type: "json_schema", schema: SCHEMA }]);
      assert.equal(calls[0]!.prompt, "Проект «Пример»");
    });
    ok("Claude, служебный вызов: инструмент, ключ API, сбой входа и запроса, ответ мимо схемы, обрыв и отмена — отказ, процесс закрыт в каждом случае; отменённый заранее вызов процесса не поднимает", () => {
      const re = [/вызвать инструмент Bash/, /ключ API/, /^Войди в Claude/, /API Error: 500/, /error_max_structured_output_retries/, /ответ оборвался/];
      bad.forEach((b, i) => assert.match(b.error, re[i]!));
      assert.deepEqual(bad.map((b) => b.kind), ["", "", "auth", "", "", ""]);
      assert.equal(aborted.error, "срок вышел");
      assert.ok(calls.every((c) => c.closed === 1), "закрыт каждый процесс");
      assert.deepEqual([never.error, calls.length], ["срок вышел", started]);
    });
    ok("Claude: готовность помнит слова служебного вызова о входе — «не вошёл» держится при сбое сервера и снимается ответом модели; включение без списка поднимает один процесс", () => {
      const auth = { ok: true, auth: "Войди в Claude: Настройки → Подписки" };
      assert.deepEqual(ready, [auth, auth, { ok: true }]);
      assert.equal(warmed, 1);
    });
  }

  // ---------- Новые события движка в настоящем запуске ядра ----------
  {
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined, projects: () => [{ id: "doc:demo", name: "Demo", path: proj, kind: "documents", status: "active" }] as any[], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings(), query: q, persist: false, reportGapMs: 0,
    });
    await c.models();
    /** Запуск разведки с одним ходом: состояние, лента без id и времени, расход. */
    const oneTurn = async (id: string, said: object, result: object) => {
      const run = c.startWorker({ projectId: "doc:demo", task: "Посмотри проект", model: "opus", mode: "default", role: "inspect" });
      await tick();
      const s = sessions.at(-1)!;
      init(s, id);
      s.push({ type: "assistant", parent_tool_use_id: null, message: { id: `${id}-m`, model: "claude-opus-5-6", content: [{ type: "text", text: "Ответ" }] }, ...said });
      s.push({ type: "result", subtype: "success", is_error: false, duration_ms: 10, num_turns: 1, usage: { output_tokens: 5 }, ...result });
      await settle();
      const got = { status: run.status, output: run.output, items: run.items.map((i: any) => [i.k, i.text ?? ""]) };
      run.stop();
      await settle();
      return got;
    };
    const spent = { inputTokens: 10, outputTokens: 5 };
    const plain = await oneTurn("w-1", {}, { modelUsage: { "claude-opus-5-6": spent } });
    const windowed = await oneTurn("w-2", {}, { modelUsage: { "claude-opus-5-6": { ...spent, contextWindow: 1_000_000 } } });
    const text = "Not logged in · Please run /login";
    const unsigned = await oneTurn("w-3", { error: "authentication_failed", isApiErrorMessage: true, message: { id: "x", model: "<synthetic>", content: [{ type: "text", text }] } }, { is_error: true, result: text });
    ok("запуск ядра: событие окна состояние, ленту и расход запуска не меняет; событие «не вошёл» ход не роняет — он кончается словами программы, а не зависает", () => {
      assert.equal(plain.status, "idle");
      assert.deepEqual(windowed, plain);
      assert.notEqual(unsigned.status, "working");
      assert.ok(unsigned.items.some(([, t]) => t.includes(text)), JSON.stringify(unsigned));
    });
  }

  // ---------- Codex: подменённый сервер протокола ----------
  {
    const native = path.join(bin, "node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
    fs.mkdirSync(path.dirname(native), { recursive: true });
    for (const f of [path.join(bin, "codex.cmd"), native]) fs.writeFileSync(f, "");
    const signed = { type: "chatgpt", email: "owner@example.com", planType: "plus" };
    const world = { account: signed as unknown, onTurn: (_p: any) => {} };
    const procs: any[] = [];
    const killed: number[] = [];
    const spawn = (_file: string, args: string[]) => {
      const child: any = Object.assign(new EventEmitter(), { pid: 8000 + procs.length, stdout: new EventEmitter(), stderr: new EventEmitter() });
      const say = (o: unknown) => child.stdout.emit("data", Buffer.from(`${JSON.stringify(o)}\n`));
      const p = { args, child, sent: [] as any[], say, note: (method: string, params: object) => say({ method, params: { threadId: "th", turnId: "tu", ...params } }) };
      procs.push(p);
      const answers: Record<string, () => unknown> = {
        initialize: () => ({ userAgent: "jarvis/0.180.0 (Windows)" }),
        "account/read": () => ({ account: world.account }),
        "windowsSandbox/readiness": () => ({ status: "ready" }),
        "model/list": () => ({ data: [{ model: "gpt-6-luna", displayName: "Luna", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] }),
        "account/rateLimits/read": () => ({ rateLimits: null }),
        "thread/start": () => ({ thread: { id: "th" }, approvalsReviewer: "user" }),
        "turn/start": () => (setTimeout(() => world.onTurn(p), 1), { turn: { id: "tu" } }),
      };
      child.stdin = {
        on: () => undefined,
        end: () => undefined,
        write: (s: string) => {
          const m = JSON.parse(s);
          p.sent.push(m);
          if (m.method && m.id !== undefined) say({ id: m.id, result: answers[m.method]?.() ?? null });
        },
      };
      return child;
    };
    const killTree = (pid: number) => {
      killed.push(pid);
      const p = procs.find((x) => x.child.pid === pid);
      setTimeout(() => p.child.emit("close", null), 0);
    };
    const eng = codex({ spawn: spawn as any, killTree, env: () => env, home: () => path.join(userHome, ".jarvis", "codex"), idleMs: 5, cancelWaitMs: 20 });
    const message = (text: string) => (p: any) => {
      p.note("item/completed", { item: { type: "reasoning", id: "r" } });
      p.note("item/completed", { item: { type: "agentMessage", id: "a", text } });
      p.note("turn/completed", { turn: { id: "tu", status: "completed" } });
    };
    const item = (type: string) => (p: any) => (p.note("item/started", { item: { type, id: "c", command: "dir" } }), message('{"now":"мимо"}')(p));
    const run = (onTurn: (p: any) => void, over: Partial<EngineAsk> = {}) => ((world.onTurn = onTurn), outcome(eng.ask!(askOf(proj, "gpt-6-luna", over))));
    const expired = (p: any) => p.note("turn/completed", { turn: { id: "tu", status: "failed", error: { message: "token expired", codexErrorInfo: "unauthorized" } } });
    const sentBy = (p: any, method: string) => p.sent.find((m: any) => m.method === method)?.params;

    const good = await run(message('{"now":"ок"}'));
    const bad = [
      await run(item("commandExecution")),
      await run(item("webSearch")),
      await run((p) => (p.say({ id: "q1", method: "item/fileChange/requestApproval", params: { threadId: "th", turnId: "tu", itemId: "x" } }), message('{"now":"мимо"}')(p))),
      await run(expired),
      await run((p) => p.note("turn/completed", { turn: { id: "tu", status: "failed", error: { message: "busy", codexErrorInfo: "serverOverloaded" } } })),
      await run((p) => p.child.emit("close", 1)),
      await run(message("не знаю")),
    ];
    // Следующие вызовы дошли до программы, и вход она подтвердила: «не вошёл» от четвёртого вызова снято
    const readyAfterMore = await eng.available();
    await run(expired);
    const readyAfterAuth = await eng.available();
    await run(message('{"now":"ок"}'));
    const readyAfterAnswer = await eng.available();
    const abort = new AbortController();
    const mid = run(() => abort.abort(new Error("срок вышел")), { signal: abort.signal });
    const aborted = await mid;
    const started = procs.length;
    const never = await run(message("{}"), { signal: abort.signal });
    const spawnedByNever = procs.length - started;
    world.account = null;
    const unsigned = await run(message('{"now":"мимо"}'));
    const unsignedProc = procs.at(-1);
    world.account = { type: "apiKey" };
    const keyed = await run(message('{"now":"мимо"}'));
    world.account = signed;
    const asked = procs.slice();
    ok("Codex, служебный вызов: свой процесс без оболочки, разговор без записи на диск, без поиска в сети и скиллов, песочница только на чтение, схема ответа — самой программе", () => {
      assert.deepEqual(good.value, { now: "ок" });
      const p = procs[0]!;
      assert.deepEqual(p.args.slice(-NO_SHELL.length), [...NO_SHELL]);
      const start = sentBy(p, "thread/start");
      assert.deepEqual([start.ephemeral, start.sandbox, start.approvalPolicy, start.approvalsReviewer, start.model, start.cwd, start.developerInstructions], [true, "read-only", "untrusted", "user", "gpt-6-luna", proj, "Ты пишешь сводку."]);
      assert.deepEqual([start.config.web_search, start.config.skills.include_instructions, start.config.mcp_servers], ["disabled", false, undefined]);
      const t = sentBy(p, "turn/start");
      assert.deepEqual([t.outputSchema, t.effort, t.input[0].text], [SCHEMA, "low", "Проект «Пример»"]);
    });
    ok("Codex, служебный вызов: любой шаг модели и встречный запрос обрывают весь вызов; сбой входа — отдельный вид; без входа и с ключом API разговор не начинается", () => {
      const re = [/вызвать инструмент \(PowerShell\)/, /вызвать инструмент \(WebSearch\)/, /вызвать инструмент \(item\/fileChange/, /^Войди в ChatGPT.*token expired/, /busy/, /завершилась до ответа \(код выхода 1\)/, /не JSON-объектом/];
      bad.forEach((b, i) => assert.match(b.error, re[i]!));
      assert.deepEqual(bad.map((b) => b.kind), ["", "", "", "auth", "", "", ""]);
      assert.deepEqual([readyAfterMore, readyAfterAuth, readyAfterAnswer], [{ ok: true }, { ok: true, auth: "Войди в ChatGPT: Настройки → Подписки" }, { ok: true }]);
      assert.deepEqual([unsigned.kind, sentBy(unsignedProc, "thread/start")], ["auth", undefined]);
      assert.match(keyed.error, /не через ChatGPT/);
      assert.equal(asked[3]!.sent.find((m: any) => m.id === "q1")?.result, undefined, "на встречный запрос — ошибка протокола, а не согласие");
    });
    ok("Codex, служебный вызов: процесс снят при каждом исходе, в том числе при отмене посреди хода; отменённый заранее вызов процесса не поднимает", () => {
      assert.equal(aborted.error, "срок вышел");
      assert.deepEqual([never.error, spawnedByNever], ["срок вышел", 0]);
      assert.deepEqual(asked.filter((p) => !killed.includes(p.child.pid)), []);
    });

    // Ход разговора: окно контекста и сбой входа
    const usage = (modelContextWindow: number | null) => (p: any) => p.note("thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 5 }, total: { inputTokens: 5 }, modelContextWindow } });
    const before = (await eng.models(true)).map((m) => m.window);
    world.onTurn = (p) => (usage(null)(p), usage(272_000)(p), usage(272_000)(p), p.note("turn/completed", { turn: { id: "tu", status: "completed" } }));
    const talked = await turn(eng, { cwd: proj, model: "gpt-6-luna" });
    const after = (await eng.models()).map((m) => m.window);
    world.onTurn = expired;
    const refused = await turn(eng, { cwd: proj, model: "gpt-6-luna" });
    ok("Codex, ход: окно контекста из расхода хода — событием один раз и в списке моделей; «не вошёл» — причина auth и просьба войти в тексте сбоя", () => {
      assert.deepEqual([before, after], [[null], [272_000]]);
      assert.deepEqual(talked.filter((m) => m.type === "window"), [{ type: "window", window: 272_000 }]);
      const f = refused.find((m) => m.type === "failure");
      assert.equal(f.kind, "auth");
      assert.match(f.text, /^Войди в ChatGPT: Настройки → Подписки\. Codex: token expired/);
    });
    // Включение без каталога: сколько раз программу спросили о входе — столько раз её спросили о списке
    const asleep = codex({ spawn: spawn as any, killTree, env: () => env, home: () => path.join(userHome, ".jarvis", "codex"), idleMs: 5 });
    const reg = new Engines([asleep], () => true);
    const accountReads = async () => {
      const from = procs.length;
      await reg.warm("codex");
      return procs.slice(from).flatMap((p) => p.sent).filter((m: any) => m.method === "account/read").length;
    };
    world.account = null;
    const warmOut = [await accountReads(), (await asleep.available()) as unknown];
    await settle(8);
    world.account = signed;
    const warmIn = [await accountReads(), reg.cold("codex")];
    ok("Codex, включение: без каталога программу спрашивают один раз, а не дважды подряд; владелец вошёл и включил снова — пауза после неудачи не мешает", () => {
      assert.deepEqual(warmOut, [1, { ok: true, auth: "Войди в ChatGPT: Настройки → Подписки" }]);
      assert.deepEqual(warmIn, [1, false]);
    });
    const missing = codex({ spawn: () => assert.fail("программы нет — запускать нечего") as never, env: () => ({ ...env, PATH: empty }), home: () => path.join(root, "nohome") });
    const absent = await missing.status!();
    const absentAsk = await outcome(missing.ask!(askOf(proj, "gpt-6-luna")));
    ok("Codex, карточка: программы нет — так и сказано, процесс и папка профиля не заводятся", () => {
      assert.deepEqual([absent.installed, absent.version, absent.auth], [false, null, null]);
      assert.match(absent.problem ?? "", /Codex CLI не найден/);
      assert.match(absentAsk.error, /Codex CLI не найден/);
      assert.equal(fs.existsSync(path.join(root, "nohome")), false);
    });
    await settle(8);
  }

  // ---------- Antigravity: подменённая программа отвечает на каждую команду своё ----------
  {
    const LIST = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-helium-low\tGemini Helium (Low)\n";
    const USAGE = JSON.stringify({ command: { data: { groups: [{ name: "Gemini Models", description: "Gemini 4 Neon, Gemini Helium", buckets: [{ window: "5h", remaining_fraction: 0.75, reset_time: "1970-01-01T00:00:00Z" }] }] } } });
    /** Программа со своим миром: null — молчит, пока её не отпустят. */
    const program = () => {
      const world = { models: LIST as string | null, usage: USAGE as string | null, version: "1.6.1\n", err: "", refuse: "", tier: "Google AI Pro" as string | null, onPrompt: (_p: any) => {} };
      const shots: string[] = [];
      const held: any[] = [];
      const acps: any[] = [];
      const killed: number[] = [];
      const children: any[] = [];
      const spawn = (line: string) => {
        const child: any = Object.assign(new EventEmitter(), { pid: 9000 + children.length, stdout: new EventEmitter(), stderr: new EventEmitter() });
        children.push(child);
        const say = (o: object) => child.stdout.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`));
        if (line.includes(" acp ")) {
          // так программа отмечает, что загрузила файл хуков движка: без отметки сессию снимает другая растяжка
          fs.writeFileSync(path.join(userHome, ".jarvis", "agy", "session.mark"), "x");
          const p: any = { child, sent: [], answers: new Map(), prompt: "" };
          p.update = (update: object) => say({ method: "session/update", params: { sessionId: "s", update } });
          p.ask = (toolCall: object) => say({ id: "q", method: "session/request_permission", params: { sessionId: "s", toolCall, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
          p.say = (text: string) => p.update({ sessionUpdate: "agent_message_chunk", content: { text } });
          p.end = () => say({ id: p.promptId, result: { stopReason: "end_turn" } });
          p.fail = (message: string) => say({ id: p.promptId, error: { code: -32000, message } });
          acps.push(p);
          child.stdin = {
            on: () => undefined,
            end: () => undefined,
            write: (s: string) => {
              const m = JSON.parse(s);
              p.sent.push(m);
              if (!m.method) return void p.answers.set(m.id, m.result);
              if (m.method === "session/new" && world.refuse) return say({ id: m.id, error: { code: -32000, message: world.refuse } });
              if (m.method === "session/new") return say({ id: m.id, result: { sessionId: "s", ...(world.tier ? { _meta: { antigravity: { tier: { name: world.tier } } } } : {}) } });
              if (m.method !== "session/prompt") return m.id !== undefined && say({ id: m.id, result: {} });
              p.promptId = m.id;
              p.prompt = m.params.prompt[0].text;
              setTimeout(() => world.onPrompt(p), 1);
            },
          };
          return child;
        }
        shots.push(line);
        const text = line === "agy models" ? world.models : line.includes("/usage") ? world.usage : line === "agy --version" ? world.version : assert.fail(line);
        const finish = (out: string) => {
          if (world.err) child.stderr.emit("data", Buffer.from(world.err));
          child.stdout.emit("data", Buffer.from(out));
          child.emit("close", 0);
        };
        child.stdin = { on: () => undefined, end: () => (text === null ? held.push(finish) : setTimeout(() => finish(text), 1)) };
        return child;
      };
      const killTree = (pid: number) => {
        killed.push(pid);
        setTimeout(() => children.find((c) => c.pid === pid)?.emit("close", null), 0);
      };
      const release = (out = "") => {
        for (const f of held.splice(0)) f(out);
      };
      const engine = (modelsFile?: string, e = env) => antigravity({ spawn: spawn as any, killTree, env: () => e, dir: () => path.join(userHome, ".jarvis", "agy"), home: () => userHome, tmp: () => tmp, cancelWaitMs: 20, modelsFile });
      return { world, shots, held, acps, killed, children, release, engine, asked: () => shots.filter((s) => s === "agy models").length };
    };
    const ids = async (list: Promise<{ id: string }[]>) => (await list).map((m) => m.id);

    // Список моделей на диске
    const file = path.join(root, "data", "gemini-models.json");
    const first = program();
    const a = first.engine(file);
    const [one, two] = await Promise.all([ids(a.models()), ids(a.models())]);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    const second = program();
    second.world.models = null;
    const b = second.engine(file);
    const fromDisk = [await ids(b.models()), await ids(b.models())];
    const known = [b.resolve("gemini-4-neon"), b.tierModel!("low"), b.efforts("gemini-4-neon").join()];
    const diskLimits = await b.limits!();
    // Включение программы владельцем ждёт список: с диска он есть, и молчащую программу ждать незачем
    const reg = new Engines([b], () => true);
    const coldBefore = reg.cold("antigravity");
    await reg.warm("antigravity");
    const coldAfter = reg.cold("antigravity");
    const askedSilent = second.asked();
    second.release();
    await settle();
    const afterSilence = await ids(b.models());
    const askedPaused = second.asked();
    const mute = program();
    mute.world.models = "";
    const muteReg = new Engines([mute.engine()], () => true);
    await muteReg.warm("antigravity");
    const askedMute = mute.asked();
    mute.world.models = LIST;
    await muteReg.warm("antigravity");
    ok("Gemini, включение без списка: программа не ответила — её спросили один раз, а не дважды подряд; владелец включил снова — спрашивают сразу, без пятиминутной паузы", () => {
      assert.deepEqual([askedMute, mute.asked(), muteReg.cold("antigravity")], [1, 2, false]);
    });
    ok("Gemini, список моделей: ответ программы ложится на диск; одновременные вопросы ждут один запуск программы", () => {
      assert.deepEqual([one, two], [["gemini-4-neon", "gemini-helium"], ["gemini-4-neon", "gemini-helium"]]);
      assert.equal(first.asked(), 1);
      assert.deepEqual(saved, { families: [{ id: "gemini-4-neon", title: "Gemini 4 Neon", levels: ["low", "high"] }, { id: "gemini-helium", title: "Gemini Helium", levels: ["low"] }] });
    });
    ok("Gemini, список моделей: ядро перезапустилось, а программа молчит — список с диска сразу, ссылки на уровни и лимит работают; после молчания пять минут программу не спрашивают", () => {
      assert.deepEqual(fromDisk, [["gemini-4-neon", "gemini-helium"], ["gemini-4-neon", "gemini-helium"]]);
      assert.deepEqual(known, ["gemini-4-neon", "gemini-helium", "low,high"]);
      assert.deepEqual(diskLimits, [{ group: "Gemini Models", models: ["gemini-4-neon", "gemini-helium"], window: "5h", remainingPct: 75, resetsAt: null }]);
      assert.deepEqual([coldBefore, coldAfter], [true, false]);
      assert.deepEqual([askedSilent, askedPaused, afterSilence], [1, 1, ["gemini-4-neon", "gemini-helium"]]);
    });
    const third = program();
    third.world.models = `${LIST}gemini-5-neon-high\tGemini 5 Neon (High)\n`;
    const c = third.engine(file);
    let told = 0;
    c.watchModels!(() => told++);
    const stale = await ids(c.models());
    const toldEarly = told;
    await settle();
    const toldFresh = told;
    const fresh = await ids(c.models());
    const savedFresh = JSON.parse(fs.readFileSync(file, "utf8")).families.length;
    third.world.models = null;
    const forced = c.models(true);
    const early = await Promise.race([forced.then(() => "ответил"), settle().then(() => "ждёт")]);
    third.release("gemini-4-neon-high\tGemini 4 Neon (High)\n");
    const forcedList = await ids(forced);
    // Тот же список ещё раз — говорить не о чем
    const toldForced = told;
    const again = c.models(true);
    await settle();
    third.release("gemini-4-neon-high\tGemini 4 Neon (High)\n");
    await again;
    ok("Gemini, список моделей: с диска список отдаётся сразу, новый приходит в фоне, обновляет файл и объявляет о себе, а прежний — нет; по кнопке (force) ответа программы ждут", () => {
      assert.deepEqual([toldEarly, toldFresh, toldForced, told], [0, 1, 2, 2]);
      assert.deepEqual([stale.length, fresh, savedFresh], [2, ["gemini-4-neon", "gemini-helium", "gemini-5-neon"], 3]);
      assert.deepEqual([early, forcedList, third.asked()], ["ждёт", ["gemini-4-neon"], 3]);
    });
    // Сроки вопросов о списке: таймер вопроса ставится сразу, до ответа программы
    const waits: number[] = [];
    const timer = globalThis.setTimeout;
    globalThis.setTimeout = ((f: () => void, ms?: number) => (waits.push(ms ?? 0), timer(f, ms))) as typeof setTimeout;
    const newcomer = program().engine();
    try {
      await newcomer.models();
      await newcomer.models(true);
    } finally {
      globalThis.setTimeout = timer;
    }
    ok("Gemini, список моделей: первого ответа программы ждут до двух минут, а когда список уже есть — обычный срок", () =>
      assert.deepEqual(waits.filter((ms) => ms > 1000), [120e3, 45e3]));
    // Включение из панели при молчащей программе. Сроки сжаты в тысячу раз; вопрос программе — только там, где ответа не
    // будет: иначе на занятой машине он кончился бы раньше, чем проверка отпустит программу
    const turnOn = async (answer: string | null) => {
      const slow = program();
      slow.world.models = null;
      const live = { ...structuredClone(DEFAULT_SETTINGS) };
      const c = new Control({
        emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
        settings: () => live, engines: [slow.engine()], persist: false, reportGapMs: 0,
      });
      const none = async () => undefined;
      let told = 0;
      globalThis.setTimeout = ((f: () => void, ms = 0) => timer(f, ms > 1000 && !(answer && ms === 120e3) ? ms / 1000 : ms)) as typeof setTimeout;
      try {
        const saved = applySettings({
          settings: live, control: c, consultants: { has: () => false, hasEffort: () => false, canDraft: () => false }, limits: none, arsenal: none, folders: none,
          changed: () => void told++, save: () => undefined,
        }, { engines: { antigravity: { on: true } } });
        await until(() => told > 0);
        const answered = { told, stopped: slow.killed.length, models: (await c.models()).length };
        if (answer) slow.release(answer);
        else await until(() => slow.killed.length > 0);
        await saved;
        await until(() => told > 1, answer ? 3000 : 60);
        return { answered, told, listed: (await c.models()).some((m) => m.value === "antigravity/gemini-4-neon"), asked: slow.asked() };
      } finally {
        globalThis.setTimeout = timer;
      }
    };
    const lateList = await turnOn(LIST);
    const noList = await turnOn(null);
    ok("Gemini, включение из панели: программа молчит — настройки отвечают через прежние 45 с, а вопрос идёт дальше; список пришёл позже — панель узнаёт об этом событием, не пришёл — второго события нет", () => {
      const answered = { told: 1, stopped: 0, models: 0 };
      assert.deepEqual(lateList, { answered, told: 2, listed: true, asked: 1 });
      assert.deepEqual(noList, { answered, told: 1, listed: false, asked: 1 });
    });
    const broken: string[][] = [];
    for (const text of ["{", "[]", '{"families":[]}', '{"families":[{"id":"gemini-4-neon"}]}']) {
      fs.writeFileSync(file, text);
      broken.push([String(program().engine(file).efforts("gemini-4-neon").length), ...(await ids(program().engine(file).models()))]);
    }
    const blocked = path.join(root, "blocked");
    fs.writeFileSync(blocked, "файл на месте папки");
    const noDisk = await ids(program().engine(path.join(blocked, "models.json")).models());
    const memory = await ids(program().engine().models());
    ok("Gemini, список моделей: битый файл — как без файла, следующий ответ его переписывает; диск не принял запись или путь не назван — список в памяти", () => {
      assert.deepEqual(broken, Array(4).fill(["5", "gemini-4-neon", "gemini-helium"]));
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).families.length, 2);
      assert.deepEqual([noDisk, memory], [["gemini-4-neon", "gemini-helium"], ["gemini-4-neon", "gemini-helium"]]);
    });

    // Карточка подписки
    const card = program();
    const e = card.engine(file);
    const inside = await e.status!();
    const lines = card.shots.slice();
    card.world.usage = "";
    const quiet = await e.status!();
    card.world.err = "Error: you are not signed in";
    const out = await e.status!();
    const outReady = await e.available();
    card.world.err = "";
    const quietOut = await e.status!();
    card.world.usage = USAGE;
    await e.status!();
    const backReady = await e.available();
    const cold = program();
    cold.world.usage = "";
    const unknown = await cold.engine().status!();
    const nowhere = program();
    const absent = await nowhere.engine(undefined, { ...env, PATH: empty }).status!();
    ok("Gemini, карточка: версия и вход — служебными командами без модели и без вопроса о списке; «не вошла» — только по словам программы, молчание Google вход не отнимает", () => {
      assert.deepEqual(lines.sort(), ["agy --version", "agy -p /usage --output-format json --print-timeout 30s"]);
      assert.deepEqual([inside.installed, inside.version, inside.account, inside.problem, inside.auth], [true, "1.6.1", { kind: "google", email: null, plan: null }, null, null]);
      assert.deepEqual(inside.setup, { install: "https://antigravity.google/docs/cli/install", login: "agy login" });
      assert.deepEqual([inside.windows, inside.models], [[{ group: "Gemini Models", window: "5h", usedPct: 25, resetsAt: null }], ["Gemini 4 Neon", "Gemini Helium"]]);
      assert.ok(quiet.account && !quiet.problem && !quiet.auth && /не прочитан/.test(quiet.warning ?? ""));
      assert.deepEqual([out.account, out.problem, out.auth], [null, null, "Войди в Gemini: Настройки → Подписки"]);
      assert.deepEqual([outReady, backReady], [{ ok: true, auth: "Войди в Gemini: Настройки → Подписки" }, { ok: true }]);
      assert.ok(!quietOut.account && /вход не проверен/.test(quietOut.problem ?? ""), "после «не вошла» молчание вход не возвращает");
      assert.ok(!unknown.account && /вход не проверен/.test(unknown.problem ?? ""));
      assert.deepEqual([absent.installed, absent.auth, nowhere.children.length], [false, null, 0]);
      assert.match(absent.problem ?? "", /не найдена в PATH/);
    });

    // Служебный вызов и ход
    const live = program();
    const g = live.engine(file);
    const run = (onPrompt: (p: any) => void, over: Partial<EngineAsk> = {}) => ((live.world.onPrompt = onPrompt), outcome(g.ask!(askOf(proj, "gemini-helium", over))));
    const reply = (text: string) => (p: any) => (p.say(text.slice(0, 5)), p.say(text.slice(5)), p.end());
    const good = await run(reply('```json\n{"now":"ок"}\n```'));
    const goodProc = live.acps[0];
    const bad = [
      // после вызова программа молчит: ход сам не кончится, процесс снимает только отказ
      await run((p) => p.update({ sessionUpdate: "tool_call_update", toolCallId: "t", name: "search_web", status: "completed", rawInput: { query: "x" } })),
      await run((p) => (p.ask({ toolCallId: "t", name: "run_command", rawInput: { CommandLine: "dir" } }), setTimeout(() => reply('{"now":"мимо"}')(p), 5))),
      await run((p) => p.fail("authentication required: run agy to sign in")),
      await run((p) => p.fail("quota exceeded")),
      await run(reply("не знаю")),
    ];
    const asker = live.acps[2];
    const readyAfterAuth = await g.available();
    live.world.refuse = "authentication required";
    const refusedStart = await run(reply("{}"));
    live.world.refuse = "";
    const died = await run((p) => (p.child.stderr.emit("data", Buffer.from("Error: you are not signed in")), p.child.emit("close", 1)));
    live.world.tier = null;
    const noTier = await run(reply("{}"));
    live.world.tier = "Google AI Pro";
    const abort = new AbortController();
    const aborted = await run(() => abort.abort(new Error("срок вышел")), { signal: abort.signal });
    const started = live.children.length;
    const never = await run(reply("{}"), { signal: abort.signal });
    ok("Gemini, служебный вызов: схема — просьбой в тексте, ответ разбирается и в ограждении; семья, уровень и приписка дошли, инструментов ядра и MCP нет", () => {
      assert.deepEqual(good.value, { now: "ок" });
      assert.match(goodProc.prompt, /^Проект «Пример»\n\nОтветь одним JSON-объектом по этой схеме.*\n\{"type":"object"/);
      const sent = (method: string) => goodProc.sent.filter((m: any) => m.method === method).map((m: any) => m.params);
      assert.deepEqual([sent("session/new")[0].mcpServers, sent("session/new")[0]._meta.antigravity.systemPrompt.append], [[], "Ты пишешь сводку."]);
      assert.deepEqual(sent("session/set_config_option").map((x: any) => `${x.configId}=${x.value}`), ["model=gemini-helium", "thought_level=low", "mode=default"]);
    });
    ok("Gemini, служебный вызов: инструмент — хоть с запросом, хоть без него — обрывает весь вызов и согласия не получает; сбой входа — отдельный вид; процесс снят при каждом исходе", () => {
      const re = [/вызвать инструмент WebSearch/, /вызвать инструмент PowerShell/, /^Войди в Gemini.*authentication required/, /quota exceeded/, /не JSON-объектом/];
      bad.forEach((b, i) => assert.match(b.error, re[i]!));
      assert.deepEqual(bad.map((b) => b.kind), ["", "", "auth", "", ""]);
      assert.notEqual(asker.answers.get("q")?.outcome?.optionId, "yes");
      assert.deepEqual(readyAfterAuth, { ok: true }, "следующий удачный старт сессии снимает «не вошла»");
      // Сбой входа на ходе, при старте разговора и вместе с выходом программы: просьба войти одна, слова программы рядом
      for (const [got, words] of [[bad[2]!, "authentication required: run agy to sign in"], [refusedStart, "authentication required"], [died, "you are not signed in"]] as const) {
        assert.equal(got.kind, "auth");
        assert.ok(got.error.startsWith("Войди в Gemini: Настройки → Подписки. ") && got.error.endsWith(words), got.error);
        assert.equal(got.error.split("Войди в Gemini").length, 2, got.error);
        assert.ok(!got.error.includes("API Error"), got.error);
      }
      assert.match(noTier.error, /без тарифа подписки/);
      assert.equal(aborted.error, "срок вышел");
      assert.deepEqual([never.error, live.children.length], ["срок вышел", started]);
      assert.deepEqual(live.acps.filter((p) => !live.killed.includes(p.child.pid)), []);
    });
    live.world.onPrompt = (p) => (p.update({ sessionUpdate: "usage_update", used: 5, size: 1_048_576 }), p.update({ sessionUpdate: "usage_update", used: 9, size: 1_048_576 }), reply("Привет")(p));
    const beforeTalk = (await g.models()).map((m) => m.window);
    const talked = await turn(g, { cwd: proj, model: "gemini-helium" });
    const afterTalk = (await g.models()).map((m) => [m.id, m.window]);
    live.world.onPrompt = (p) => p.fail("authentication required");
    const refused = await turn(g, { cwd: proj, model: "gemini-helium" });
    const refusedReady = await g.available();
    ok("Gemini, ход: окно контекста из события расхода — один раз и в списке моделей; «не вошла» — причина auth перед сбоем", () => {
      assert.deepEqual(beforeTalk, [null, null]);
      assert.deepEqual(talked.filter((m) => m.type === "window"), [{ type: "window", window: 1_048_576 }]);
      assert.deepEqual(afterTalk, [["gemini-4-neon", null], ["gemini-helium", 1_048_576]]);
      const order = refused.map((m) => m.type).filter((t) => t !== "system" && t !== "delivery");
      assert.deepEqual(order, ["failure", "assistant", "result"]);
      assert.equal(refused.find((m) => m.type === "failure").kind, "auth");
      assert.deepEqual(refusedReady, { ok: true, auth: "Войди в Gemini: Настройки → Подписки" });
    });
    await settle(8);
  }
  fs.rmSync(root, { recursive: true, force: true });
}
