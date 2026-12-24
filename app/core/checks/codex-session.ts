// Движок Codex, сессия разговора: подменённый процесс codex.exe говорит по протоколу app-server (сообщения записаны
// по схеме codex-cli 0.177.3 и обезличены), настоящая программа не запускается, модель не вызывается.
import assert from "node:assert/strict";
import { spawn as spawnNode } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { claude } from "../engines/claude.ts";
import { guardedMessage } from "../admission.ts";
import { declareCoreTools } from "../engines/coretools.ts";
import { codex } from "../engines/codex/index.ts";
import { bridgeProblem, hookProblem } from "../engines/codex/session.ts";
import { BRIDGE, PIPE_VAR, TOKEN_VAR, ToolPipe } from "../tools/pipe.ts";
import { readLimits } from "../engines/codex/limits.ts";
import { ARGS, hookHash, NO_SHELL } from "../engines/codex/program.ts";
import { METHODS } from "../engines/codex/rpc.ts";
import { commandAsk, failureOf, fileAsks, hookCalls, inputOf, patchCalls, permissionsAsk, quotaOf, unwrapCommand } from "../engines/codex/translate.ts";
import { Engines } from "../engines/types.ts";
import { Run } from "../runner.ts";
import { multiSdk, ok, tick } from "./kit.ts";

const NATIVE = ["node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"];
const settle = async (n = 6) => {
  for (let i = 0; i < n; i++) await tick();
};

/** Окно лимита в ответе account/rateLimits/read. */
const snap = (used: number, reached: string | null = null) => ({
  limitId: "codex",
  limitName: null,
  primary: { usedPercent: used, windowDurationMins: 300, resetsAt: 1_900_000_000 },
  secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1_900_500_000 },
  credits: null,
  individualLimit: null,
  spendControlReached: null,
  planType: "plus",
  rateLimitReachedType: reached,
});

type Proc = {
  args: string[];
  /** Окружение процесса программы: у исполнителя в нём ключ перехвата ядра. */
  env: Record<string, string>;
  sent: any[];
  child: any;
  ended: boolean;
  /** Ответы клиента на встречные запросы программы. */
  answers: Map<string, any>;
  notify(method: string, params: Record<string, unknown>): void;
  ask(id: string, method: string, params: Record<string, unknown>): void;
};

export async function codexSession() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-codex-session-"));
  const bin = path.join(root, "bin");
  const home = path.join(root, "home", ".jarvis", "engines", "codex");
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj);
  const native = path.join(bin, ...NATIVE);
  fs.mkdirSync(path.dirname(native), { recursive: true });
  for (const f of [path.join(bin, "codex.cmd"), native]) fs.writeFileSync(f, "");
  const env = { PATH: bin, USERPROFILE: path.join(root, "home") };

  // Мир подменённой программы. onTurn — что программа делает после ответа на turn/start; interruptEnds — отвечает ли
  // она на turn/interrupt итогом хода
  const world = {
    account: { type: "chatgpt", email: "owner@example.com", planType: "plus" } as unknown,
    sandbox: "notConfigured",
    limits: { rateLimits: snap(40), rateLimitsByLimitId: null } as unknown,
    turns: 0,
    /** Кто решает одобрения по ответу thread/start и thread/resume: программа 0.177 называет его сама. */
    reviewer: "user",
    onTurn: null as null | ((p: Proc, turnId: string) => void),
    interruptEnds: true,
    declineSteering: false,
    /** Программа отвечает на turn/start ошибкой протокола. */
    declineStart: false,
    /** Программа приняла turn/steer, но назвала другой ход: исход неясен. */
    strayTurn: false,
    /** Сколько ближайших вопросов о песочнице программа не переживёт: процесс выходит вместо ответа. */
    sandboxDies: 0,
    /** Метод, чей ответ проверка придерживает, и придержанные ответы. */
    hold: "",
    held: [] as (() => void)[],
    models: [{ id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", hidden: false }] as Record<string, unknown>[],
    /** Какие инструменты мост показал программе (ответ mcpServerStatus/list); null — сервера нет вовсе. */
    bridgeTools: ["ping"] as string[] | null,
    /** Программа не знает поля skills в настройке разговора и отвергает её. */
    noSkills: false,
    /** Доверие хука перехвата в ответе hooks/list. */
    hookTrust: "trusted",
  };
  const procs: Proc[] = [];
  const spawn = (_file: string, args: string[], spawnOpts: { env?: Record<string, string> } = {}) => {
    const child: any = new EventEmitter();
    child.pid = 9100 + procs.length;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const say = (o: unknown) => child.stdout.emit("data", Buffer.from(`${JSON.stringify(o)}\n`));
    const proc: Proc = {
      args,
      env: spawnOpts.env ?? {},
      sent: [],
      child,
      ended: false,
      answers: new Map(),
      notify: (method, params) => say({ method, params }),
      ask: (id, method, params) => say({ id, method, params }),
    };
    procs.push(proc);
    const answer = (m: any): unknown => {
      if (m.method === "initialize") return { userAgent: "jarvis/0.177.3 (Windows)", codexHome: home, platformFamily: "windows", platformOs: "windows" };
      if (m.method === "account/read") return { account: world.account, userId: null, requiresOpenaiAuth: true };
      if (m.method === "windowsSandbox/readiness") return { status: world.sandbox };
      if (m.method === "account/rateLimits/read") return world.limits;
      if (m.method === "model/list") return { data: world.models, nextCursor: null };
      if (m.method === "thread/start") return { thread: { id: "th-1", sessionId: "s-1" }, model: m.params.model, reasoningEffort: "medium", approvalsReviewer: world.reviewer };
      if (m.method === "thread/resume") return { thread: { id: m.params.threadId, sessionId: "s-1" }, model: m.params.model, reasoningEffort: "medium", approvalsReviewer: world.reviewer };
      if (m.method === "turn/start") {
        const id = `turn-${++world.turns}`;
        setTimeout(() => world.onTurn?.(proc, id), 1);
        return { turn: { id, items: [], status: "inProgress", error: null } };
      }
      if (m.method === "turn/steer") return { turnId: world.strayTurn ? "turn-other" : m.params.expectedTurnId };
      if (m.method === "hooks/list") {
        const st = proc.sent.find((x) => x.method === "thread/start" || x.method === "thread/resume");
        const h = st?.params?.config?.hooks?.PreToolUse?.[0]?.hooks?.[0];
        return { data: [{ cwd: proj, hooks: h ? [{ key: "k", eventName: "preToolUse", handlerType: "command", command: h.command, enabled: true, trustStatus: world.hookTrust, source: "sessionFlags" }] : [], warnings: [], errors: [] }] };
      }
      if (m.method === "mcpServerStatus/list")
        return {
          data: world.bridgeTools ? [{ name: m.params.serverName, runtimeStatus: "connected", tools: Object.fromEntries(world.bridgeTools.map((t) => [t, { name: t, inputSchema: { type: "object" } }])), toolsError: null, authStatus: "unsupported" }] : [],
          nextCursor: null,
        };
      if (m.method === "turn/interrupt") {
        if (world.interruptEnds) setTimeout(() => proc.notify("turn/completed", { threadId: m.params.threadId, turn: { id: m.params.turnId, items: [], status: "interrupted", error: null } }), 1);
        return {};
      }
      return null;
    };
    child.stdin = {
      on: () => undefined,
      write: (s: string) =>
        s
          .split("\n")
          .filter(Boolean)
          .forEach((l) => {
            const m = JSON.parse(l);
            proc.sent.push(m);
            if (m.method === "turn/steer" && world.declineSteering) say({ id: m.id, error: { code: -32600, message: "no active turn" } });
            else if (m.method === "turn/start" && world.declineStart) say({ id: m.id, error: { code: -32602, message: "invalid effort" } });
            else if (m.method === "windowsSandbox/readiness" && world.sandboxDies) world.sandboxDies--, child.emit("close", 1);
            else if (m.method && m.method === world.hold) world.held.push(() => say({ id: m.id, result: answer(m) }));
            else if (world.noSkills && m.params?.config?.skills) say({ id: m.id, error: { code: -32600, message: "unknown field `include_instructions` in config.skills" } });
            else if (m.method && m.id !== undefined) say({ id: m.id, result: answer(m) });
            else if (!m.method && m.id !== undefined) proc.answers.set(String(m.id), m.result ?? { error: m.error });
          }),
      end: () => {
        proc.ended = true;
      },
    };
    return child;
  };
  const killed: number[] = [];
  const killTree = (pid: number) => {
    killed.push(pid);
    const p = procs.find((x) => x.child.pid === pid);
    if (p) setTimeout(() => p.child.emit("close", null), 1);
  };
  const eng = codex({ spawn: spawn as any, env: () => env, home: () => home, killTree, idleMs: 30, cancelWaitMs: 40 });
  const watched: any[][] = [];
  eng.watchLimits!((list) => watched.push(list));
  const sessions = () => procs.filter((p) => p.sent.some((m) => m.method === "thread/start" || m.method === "thread/resume"));
  const sent = (p: Proc, method: string) => p.sent.filter((m) => m.method === method);

  // Записанные сообщения хода, обезличенные: id, текст, команды
  const T = (p: Proc, turnId: string) => ({
    note: (method: string, params: Record<string, unknown>) => p.notify(method, { threadId: "th-1", turnId, ...params }),
    item: (kind: "item/started" | "item/completed", item: Record<string, unknown>) => p.notify(kind, { threadId: "th-1", turnId, item, startedAtMs: 1, completedAtMs: 2 }),
    delta: (itemId: string, delta: string) => p.notify("item/agentMessage/delta", { threadId: "th-1", turnId, itemId, delta }),
    ask: (id: string, method: string, params: Record<string, unknown>) => p.ask(id, method, { threadId: "th-1", turnId, startedAtMs: 1, ...params }),
    done: (status: string, error: unknown = null) => p.notify("turn/completed", { threadId: "th-1", turn: { id: turnId, items: [], status, error } }),
  });
  const cmd = (id: string, command: string, more: Record<string, unknown> = {}) => ({ type: "commandExecution", id, command, cwd: proj, processId: null, source: "agent", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, pluginId: null, scriptPath: null, ...more });
  const said = (id: string, text: string) => ({ type: "agentMessage", id, text, phase: null, memoryCitation: null, delivery: null, questions: null });

  // ---------- 1) Ручная сессия через Run: два хода, сообщение посреди хода, прерывание, продолжение в новом процессе ----------
  const quotas: any[] = [];
  const res = { spawned: [] as number[], exited: [] as number[] };
  const run = new Run(
    { kind: "worker", title: "Ручная сессия на Codex", cwd: proj, projectId: "doc:x", parentRunId: null, role: null, model: "gpt-6.2-sol", effort: null, mode: "auto", maxTurns: 150, options: {} } as any,
    {
      query: eng.query,
      emit: () => undefined,
      onQuota: (s: any) => quotas.push(s),
      res: { spawned: (_r: string, pid: number) => res.spawned.push(pid), exited: (_r: string, pid: number) => res.exited.push(pid), isBraked: () => false, isPaused: () => false, brakeWait: async () => "go", brakeFree: () => true, brakeWords: () => "" },
    } as any,
  );
  // Ход 1: текст кусками и целиком, безопасная команда, команда из жёсткого списка, неполный запрос прав
  world.onTurn = (p, id) => {
    const t = T(p, id);
    t.item("item/started", said("m1", ""));
    t.delta("m1", "Смотрю ");
    t.delta("m1", "статус.");
    t.item("item/completed", said("m1", "Смотрю статус."));
    t.item("item/completed", said("m1", "Смотрю статус."));
    t.item("item/started", cmd("c1", "git status"));
    t.ask("q1", "item/commandExecution/requestApproval", { itemId: "c1", kind: "command", command: "git status", cwd: proj, environmentId: null });
  };
  run.send("owner", "Проверь статус репозитория");
  await settle(10);
  const p1 = sessions()[0]!;
  const t1 = T(p1, "turn-1");
  for (const n of [100, 150, 150]) t1.note("thread/tokenUsage/updated", {
    tokenUsage: { last: { inputTokens: 12 }, total: { inputTokens: n, cachedInputTokens: n / 2, outputTokens: n / 5, reasoningOutputTokens: n / 10 } },
  });
  t1.item("item/completed", cmd("c1", "git status", { status: "completed", aggregatedOutput: "On branch main", exitCode: 0 }));
  t1.item("item/started", cmd("c2", "git push origin main"));
  t1.ask("q2", "item/commandExecution/requestApproval", { itemId: "c2", kind: "command", command: "git push origin main", cwd: proj, environmentId: null });
  await settle();
  const card = run.items.findLast((x) => x.k === "permission") as any;
  const waiting = run.status;
  run.decide(card.id, { kind: "permission", allow: false });
  await settle();
  t1.item("item/completed", cmd("c2", "git push origin main", { status: "declined" }));
  t1.ask("q3", "item/permissions/requestApproval", { itemId: "c3", cwd: proj, environmentId: null, reason: "сеть" });
  t1.delta("m2", "Готово: ветка main.");
  t1.item("item/completed", said("m2", "Готово: ветка main."));
  t1.done("completed");
  await settle();
  const afterFirst = { status: run.status, cut: run.turnCut, reply: run.lastReplyText(1000), session: run.sessionId };
  ok("Codex. В задачу идут накопительные токены без повторов, а в индикатор контекста последний вход", () => {
    assert.deepEqual(run.view().workStats?.tokens, { input: 150, cached: 75, output: 30, reasoning: 15 });
    assert.equal(run.ctx, 12);
  });
  ok("codex через Run: ручная сессия — init с id разговора, вход проверен до хода, перехват ядра сверен до хода, лимит прочитан перед ходом; исполнитель без готовой песочницы — danger-full-access с оболочкой, on-request, свои субагенты, веб-поиск", () => {
    assert.deepEqual(p1.args, [...ARGS]);
    const order = p1.sent.filter((m) => m.method).map((m) => m.method);
    assert.deepEqual(order.slice(0, 7), ["initialize", "initialized", "account/read", "thread/start", "hooks/list", "model/list", "account/rateLimits/read"]);
    assert.equal(order[7], "turn/start");
    const start = sent(p1, "thread/start")[0].params;
    assert.deepEqual([start.model, start.cwd, start.approvalPolicy, start.approvalsReviewer, start.sandbox], ["gpt-6.2-sol", proj, "on-request", "user", "danger-full-access"]);
    assert.deepEqual([start.config.web_search, start.config.agents], ["live", { enabled: true }]);
    assert.deepEqual(start.config.skills, { include_instructions: false, bundled: { enabled: false } });
    // хук ядра на все инструменты: мост в режиме gate через PowerShell, с записью доверия; ключ — в окружении процесса
    const h = start.config.hooks.PreToolUse[0];
    assert.equal(h.matcher, "*");
    assert.equal(h.hooks[0].command, `& '${process.execPath}' '${BRIDGE}' gate`);
    assert.deepEqual(Object.values(start.config.hooks.state), [{ trusted_hash: hookHash(h.hooks[0]) }]);
    assert.match(Object.keys(start.config.hooks.state)[0]!, /^[A-Z]:\\<session-flags>\\config\.toml:pre_tool_use:0:0$/);
    assert.ok(p1.env[TOKEN_VAR] && p1.env[PIPE_VAR]);
    assert.ok(!p1.args.join(" ").includes(p1.env[TOKEN_VAR]!), "ключа нет в командной строке");
    assert.equal(afterFirst.session, "th-1");
    assert.deepEqual(sent(p1, "turn/start")[0].params.input, [{ type: "text", text: "Проверь статус репозитория", text_elements: [] }]);
    assert.ok(quotas.some((q) => q.rejected === false && q.windows.some((w: any) => w.id === "5h" && w.usedPct === 40)));
  });
  ok("codex через Run: безопасная команда — accept без карточки; жёсткий список — карточка, отказ владельца — decline и причина моделью в тот же ход (turn/steer); неполный запрос прав — отказ без карточки", () => {
    assert.equal(waiting, "waiting");
    assert.match(card.title, /Выполнить команду · .*git push/);
    assert.deepEqual([p1.answers.get("q1"), p1.answers.get("q2"), p1.answers.get("q3")], [{ decision: "accept" }, { decision: "decline" }, { permissions: {}, scope: "turn" }]);
    assert.equal(run.items.filter((x) => x.k === "permission").length, 1);
    const steer = sent(p1, "turn/steer")[0].params;
    assert.equal(steer.expectedTurnId, "turn-1");
    assert.match(steer.input[0].text, /Действие отклонено и не выполнено/);
    assert.deepEqual(run.items.filter((x) => x.k === "tool").map((x: any) => [x.name, x.status]), [["PowerShell", "ok"], ["PowerShell", "err"]]);
  });
  ok("codex через Run: текст кусками и item/completed того же элемента — одна реплика без дубля; итог хода обычный", () => {
    const texts = run.items.filter((x) => x.k === "text").map((x: any) => x.text);
    assert.deepEqual(texts, ["Смотрю статус.", "Готово: ветка main."]);
    assert.deepEqual([afterFirst.status, afterFirst.cut, afterFirst.reply], ["idle", null, "Смотрю статус.\n\nГотово: ветка main."]);
  });

  // Ход 1б: перехват ядра (хук preToolUse) — вызов идёт так, как его шлёт мост в режиме gate: строка в канал с ключом из
  // окружения процесса программы
  const viaGate = (env: Record<string, string>, event: Record<string, unknown>) =>
    new Promise<any>((resolve, reject) => {
      const sock = net.connect(env[PIPE_VAR]!);
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (s: string) => {
        buf += s;
        if (buf.includes("\n")) {
          sock.destroy();
          resolve(JSON.parse(buf.slice(0, buf.indexOf("\n"))));
        }
      });
      sock.on("error", reject);
      sock.write(`${JSON.stringify({ id: 1, token: env[TOKEN_VAR], op: "gate", event })}\n`);
    });
  const ev = (tool_name: string, tool_input: Record<string, unknown>, tool_use_id: string, session_id = "th-1") => ({ session_id, turn_id: "turn-g", cwd: proj, hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id });
  world.onTurn = (p, id) => T(p, id).delta("mg", "Проверяю");
  run.send("owner", "Проверь перехват");
  await settle(10);
  const cardsBefore = run.items.filter((x) => x.k === "permission").length;
  const gPass = await viaGate(p1.env, ev("Bash", { command: "git status" }, "g1"));
  const gPatch = await viaGate(p1.env, ev("apply_patch", { command: "*** Begin Patch\n*** Add File: made.txt\n+hi\n*** End Patch" }, "g2"));
  const gPush = viaGate(p1.env, ev("Bash", { command: "git push origin main" }, "g3"));
  await settle(8);
  const pushCard = run.items.findLast((x) => x.k === "permission") as any;
  run.decide(pushCard.id, { kind: "permission", allow: true });
  const gPushSaid = await gPush;
  // Тот же вызов приходит запросом одобрения (песочница спросила бы): без второй карточки
  const t1b = T(p1, "turn-2");
  t1b.ask("q-g3", "item/commandExecution/requestApproval", { itemId: "g3", kind: "command", command: "git push origin main", cwd: proj, environmentId: null });
  // Вызов, который перехват пропустил, программа спрашивает сама («опасная команда», живой ход 12.12): accept без карточки,
  // хотя сам запрос (другая папка) ядро иначе отдало бы карточкой как незнакомый CodexCommand
  t1b.ask("q-g1", "item/commandExecution/requestApproval", { itemId: "g1", kind: "command", command: "git status", cwd: os.tmpdir(), environmentId: null });
  await settle();
  const gForce = viaGate(p1.env, ev("Bash", { command: "git push --force origin x" }, "g4"));
  await settle(8);
  const forceCard = run.items.findLast((x) => x.k === "permission") as any;
  run.decide(forceCard.id, { kind: "permission", allow: false });
  const gForceSaid = await gForce;
  const gLoop = await viaGate(p1.env, ev("Bash", { command: "Remove-Item -Recurse -Force $(Get-Location)" }, "g5"));
  const gSub = await viaGate(p1.env, ev("Bash", { command: "git push origin main" }, "g6", "sub-thread"));
  const gBad = await viaGate(p1.env, ev("apply_patch", { command: "просто текст" }, "g7"));
  const cardsAfter = run.items.filter((x) => x.k === "permission").length;
  t1b.done("completed");
  await settle();
  ok("codex перехват: обычная команда и правка в проекте — проходят без карточки; жёсткий список — карточка, разрешение владельца пропускает вызов, и одобрение того же вызова потом — accept без второй карточки", () => {
    assert.deepEqual([gPass, gPatch], [{ id: 1 }, { id: 1 }]);
    assert.match(pushCard.title, /публикация наружу \(git push\)/);
    assert.deepEqual(gPushSaid, { id: 1 });
    assert.deepEqual(p1.answers.get("q-g3"), { decision: "accept" });
    assert.deepEqual(p1.answers.get("q-g1"), { decision: "accept" });
    assert.equal(cardsAfter - cardsBefore, 2, "карточки — только на push и push --force");
  });
  ok("codex перехват: отказ владельца — отказ хука с причиной; удаление с нераскрытой целью — отказ без карточки; вызов из субагента программы — отказ без карточки; неразобранный патч — отказ", () => {
    assert.match(gForceSaid.deny ?? "", /.+/);
    assert.match(gLoop.deny ?? "", /разобрать не удалось/);
    assert.match(gSub.deny ?? "", /Внутри субагента это действие закрыто/);
    assert.match(gBad.deny ?? "", /не разобрало этот вызов/);
  });

  // Ход 2: сообщение посреди хода уходит turn/steer, прерывание кончает ход, поздние события этого хода — не итог
  world.onTurn = (p, id) => T(p, id).delta("m3", "Думаю");
  run.send("owner", "Теперь коротко итог");
  await settle(10);
  run.send("owner", "И добавь число файлов");
  await settle();
  const steered = sent(p1, "turn/steer").at(-1).params;
  const resultsBefore = run.items.filter((x) => x.k === "result").length;
  await run.interrupt();
  await settle();
  const cutAfterInterrupt = run.turnCut;
  const resultsAfterInterrupt = run.items.filter((x) => x.k === "result").length;
  const t2 = T(p1, "turn-3");
  t2.delta("m3", " поздно");
  t2.done("completed");
  await settle();
  ok("codex через Run: сообщение посреди хода — turn/steer с expectedTurnId; прерывание — turn/interrupt и итог «прерван»; поздний итог прерванного хода не считается", () => {
    assert.deepEqual([steered.expectedTurnId, steered.input[0].text], ["turn-3", "И добавь число файлов"]);
    assert.equal(sent(p1, "turn/start").length, 3);
    assert.deepEqual(sent(p1, "turn/interrupt")[0].params, { threadId: "th-1", turnId: "turn-3" });
    assert.equal(resultsAfterInterrupt, resultsBefore + 1);
    assert.equal(cutAfterInterrupt?.why, "ход прерван");
    assert.equal(run.items.filter((x) => x.k === "result").length, resultsAfterInterrupt);
    assert.ok(!run.items.some((x: any) => x.k === "text" && /поздно/.test(x.text)));
  });

  // Остановка снимает процесс; следующее сообщение поднимает новый процесс и продолжает тот же разговор
  run.stop();
  await settle();
  const pid1 = p1.child.pid;
  const gRevoked = await viaGate(p1.env, ev("Bash", { command: "git status" }, "g8"));
  ok("codex перехват: остановка отзывает ключ перехвата — хук старого процесса получает отказ, мост печатает его отказом", () => {
    assert.match(gRevoked.error ?? "", /Ключ запуска не действует/);
  });
  world.onTurn = (p, id) => {
    const t = T(p, id);
    t.delta("m4", "Продолжаю тот же разговор.");
    t.item("item/completed", said("m4", "Продолжаю тот же разговор."));
    t.done("completed");
  };
  run.send("owner", "Продолжай");
  await settle(12);
  const p2 = sessions()[1]!;
  ok("codex через Run: остановка снимает дерево процесса один раз и сообщает учёту ресурсов; новое сообщение — новый процесс и thread/resume того же разговора", () => {
    assert.deepEqual(killed.filter((k) => k === pid1), [pid1]);
    assert.deepEqual([res.spawned[0], res.exited[0]], [pid1, pid1]);
    assert.ok(p2 && p2 !== p1);
    assert.deepEqual(sent(p2, "thread/start"), []);
    assert.deepEqual([sent(p2, "thread/resume")[0].params.threadId, sent(p2, "thread/resume")[0].params.approvalsReviewer], ["th-1", "user"]);
    assert.equal(run.sessionId, "th-1");
    assert.equal(run.lastReplyText(1000), "Продолжаю тот же разговор.");
    assert.equal(run.status, "idle");
    assert.ok(res.spawned.includes(p2.child.pid));
  });
  run.stop();
  await settle();

  // ---------- 2) Сессия напрямую: сырые события ----------
  const open = (over: Record<string, unknown> = {}, engine = eng, run?: { kind: "jarvis" | "worker"; role: "inspect" | "plan" | "work" | null }) => {
    const queue: any[] = [];
    let wake: (() => void) | null = null;
    let done = false;
    const inbox = {
      push: (content: unknown, uuid?: string, guard?: (pct?: number) => string | null) =>
        (queue.push(guardedMessage({ type: "user", message: { role: "user", content }, uuid } as Parameters<typeof guardedMessage>[0], guard)), wake?.()),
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
    const got: any[] = [];
    const s = engine.query({ prompt: inbox.it as any, options: { cwd: proj, model: "gpt-6.2-sol", maxTurns: 150, canUseTool: async () => ({ behavior: "allow", updatedInput: {} }), ...over } as any, ...(run ? { run } : {}) });
    void (async () => {
      try {
        for await (const m of s) got.push(m);
        got.push({ type: "closed" });
      } catch (e) {
        got.push({ type: "thrown", message: (e as Error).message });
      }
    })();
    return { s, inbox, got, of: (type: string) => got.filter((m) => m.type === type) };
  };

  // Ссылка на уровень, а каталога у движка нет (ядро только стартовало): сессия берёт модель из model/list аккаунта
  // (живой стенд 12.12: «tier:mid» ушёл программе сырым, и она отклонила ход как неизвестную модель)
  const fresh = () => codex({ spawn: spawn as any, env: () => env, home: () => home, killTree, idleMs: 30, cancelWaitMs: 40 });
  world.onTurn = null;
  const byTier = open({ model: "tier:mid" }, fresh());
  byTier.inbox.push("Привет");
  await settle(12);
  const tierStart = sessions().at(-1)!;
  const noTier = open({ model: "tier:top" }, fresh());
  noTier.inbox.push("Привет");
  await settle(12);
  ok("codex: ссылка на уровень без каталога — model/list до thread/start и модель уровня из каталога аккаунта; уровня у аккаунта нет — отказ словами, разговор не начат", () => {
    const order = tierStart.sent.filter((m) => m.method).map((m) => m.method);
    assert.ok(order.indexOf("model/list") > -1 && order.indexOf("model/list") < order.indexOf("thread/start"), order.join(" "));
    assert.equal(sent(tierStart, "thread/start")[0].params.model, "gpt-6.2-sol");
    assert.match(JSON.stringify(noTier.got), /нет модели для уровня top: запуск не начат/);
    assert.ok(!sessions().some((p) => sent(p, "thread/start").some((m) => m.params.model === "tier:top" || m.params.model === null)));
  });
  byTier.inbox.close();
  noTier.inbox.close();
  await settle();

  world.noSkills = true;
  const older = open({}, fresh());
  older.inbox.push("Привет");
  await settle(12);
  world.noSkills = false;
  const tries = sent(sessions().at(-1)!, "thread/start").map((m) => m.params.config);
  ok("codex: программа, которая не знает настройки скиллов, начинает разговор без неё — остальная настройка та же", () => {
    assert.deepEqual(tries.map((c) => !!c.skills), [true, false]);
    assert.deepEqual(Object.keys(tries[1]).sort(), Object.keys(tries[0]).filter((k) => k !== "skills").sort());
    assert.ok(older.got.some((m: any) => m.subtype === "init" && m.session_id === "th-1"));
  });
  older.inbox.close();
  await settle();

  // Ход упал по лимиту: failure quota, отказ квоты, прежняя форма сбоя для Run
  world.onTurn = (p, id) => T(p, id).done("failed", { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null, misalignment: null });
  const a = open();
  a.inbox.push("Сделай");
  await settle(12);
  ok("codex: turn/completed failed с usageLimitExceeded — событие failure вида quota, отказ квоты и реплика API Error с итогом-ошибкой", () => {
    assert.deepEqual(a.of("failure").map((f) => f.kind), ["quota"]);
    assert.match(a.of("failure")[0].text, /usage limit.*usageLimitExceeded/);
    assert.ok(a.of("quota").some((q) => q.signal.rejected === true && q.signal.scope === "all"));
    assert.equal(a.of("assistant").at(-1).isApiErrorMessage, true);
    assert.deepEqual([a.of("result")[0].subtype, a.of("result")[0].is_error], ["success", true]);
  });

  // Прерывание без ответа программы: ход закрывает движок, поздний итог этого хода — не итог следующего
  world.interruptEnds = false;
  world.onTurn = (p, id) => T(p, id).delta("m5", "Работаю");
  a.inbox.push("Долгая работа");
  await settle(12);
  await a.s.interrupt();
  await new Promise((r) => setTimeout(r, 60));
  const pa = sessions().at(-1)!;
  const lateId = `turn-${world.turns}`;
  world.interruptEnds = true;
  world.onTurn = null;
  a.inbox.push("Следующее", "start-id");
  await settle(10);
  const nextId = `turn-${world.turns}`;
  a.inbox.push("Уточнение", "steer-id");
  await settle();
  ok("codex: turn/start и turn/steer подтвердили разные UUID, итог чужого хода их не закрывает", () => {
    assert.deepEqual(a.of("delivery").map((m) => [m.state, ...m.attempts]), [["accepted", "start-id"], ["accepted", "steer-id"]]);
    assert.ok(!JSON.stringify(sent(pa, "turn/start")).includes("start-id"));
    assert.ok(!JSON.stringify(sent(pa, "turn/steer")).includes("steer-id"));
  });
  T(pa, lateId).delta("m5", " поздний хвост");
  T(pa, lateId).done("completed");
  await settle();
  const resultsMid = a.of("result").length;
  T(pa, nextId).delta("m6", "Новый ход.");
  T(pa, nextId).done("completed");
  await settle();
  ok("codex: прерывание без ответа программы — ход закрывает движок; запоздалый итог и текст отменённого хода не считаются итогом и не попадают в следующий ход", () => {
    assert.deepEqual(a.of("result").map((r) => r.subtype), ["success", "error_during_execution", "success"]);
    assert.equal(resultsMid, 2);
    assert.deepEqual(a.of("result").at(-1).user_message_uuids, ["start-id", "steer-id"]);
    const text = a.of("assistant").filter((m) => !m.isApiErrorMessage).map((m) => m.message.content[0].text);
    assert.deepEqual(text, ["Работаю", "Новый ход."]);
  });

  // Лимит исчерпан до хода: ход не начат
  const atStart = sent(pa, "turn/start").length;
  a.inbox.push("Исходный ход");
  await settle(10);
  const steeringId = `turn-${world.turns}`;
  const atSteer = sent(pa, "turn/steer").length;
  world.declineSteering = true;
  let seenPct: number | undefined;
  a.inbox.push("Уточнение до завершения", undefined, (pct) => {
    seenPct = pct;
    return pct !== undefined && pct >= 90 ? "Сначала решение владельца" : null;
  });
  await settle();
  world.declineSteering = false;
  world.limits = { rateLimits: snap(92) };
  T(pa, steeringId).done("completed");
  await settle(12);
  ok("codex: отклонённое уточнение не зацикливается, при переходе в новый ход снова проверяется свежий порог", () => {
    assert.equal(sent(pa, "turn/steer").length, atSteer + 1);
    assert.equal(sent(pa, "turn/start").length, atStart + 1);
    assert.equal(seenPct, 92);
    assert.match(a.of("failure").at(-1).text, /Сначала решение владельца/);
  });
  const startsNormal = sent(pa, "turn/start").length;
  const byGroup = { codex: snap(40), extra: { ...snap(100, "full"), limitId: "extra" } };
  world.limits = { ordinaryUsageAllowed: true, rateLimits: snap(40), rateLimitsByLimitId: byGroup };
  a.inbox.push("У обычной модели есть квота");
  await settle(10);
  assert.equal(sent(pa, "turn/start").length, startsNormal + 1);
  T(pa, `turn-${world.turns}`).done("completed");
  await settle(10);
  world.limits = { ordinaryUsageAllowed: false, rateLimits: snap(40), rateLimitsByLimitId: byGroup };
  a.inbox.push("Действует общий запрет");
  await settle(10);
  ok("codex: 100 % в неизвестной группе не закрывают основную, общий запрет останавливает turn/start", () => {
    assert.equal(sent(pa, "turn/start").length, startsNormal + 1);
    assert.equal(a.of("failure").at(-1).kind, "quota");
  });
  world.limits = { rateLimits: snap(100), rateLimitsByLimitId: null };
  const startsBefore = sent(pa, "turn/start").length;
  a.inbox.push("Ещё", "preflight");
  await settle(10);
  ok("codex: лимит на 100 % перед ходом — turn/start не уходит; отказ квоты со сроком сброса окна, failure quota, замер — в общий учёт", () => {
    assert.equal(sent(pa, "turn/start").length, startsBefore);
    assert.deepEqual(a.of("delivery").at(-1), { type: "delivery", state: "rejected", attempts: ["preflight"] });
    const q = a.of("quota").at(-1).signal;
    assert.deepEqual([q.rejected, q.untilMs], [true, 1_900_000_000_000]);
    assert.equal(a.of("failure").at(-1).kind, "quota");
    assert.ok(watched.some((l) => l.some((r: any) => r.window === "5h" && r.remainingPct === 0)));
  });
  world.limits = { rateLimits: snap(40), rateLimitsByLimitId: null };

  // Явный отказ программы на вход — вход не принят; ответ о другом ходе — исход неясен
  world.onTurn = null;
  const b = open();
  b.inbox.push("Первое");
  await settle(12);
  const pb = sessions().at(-1)!;
  world.declineSteering = true;
  b.inbox.push("Слова владельца и отчёт", "rep-1");
  await settle();
  const declinedNow = b.of("delivery").map((m) => [m.state, ...m.attempts]);
  world.declineSteering = false;
  T(pb, `turn-${world.turns}`).done("completed");
  await settle(10);
  ok("codex: turn/steer с отчётом получил явный отказ (ход кончился) — вся пачка уходит следующим ходом, неясной доставки нет", () => {
    assert.deepEqual(declinedNow, []);
    assert.equal(sent(pb, "turn/steer").length, 1);
    assert.deepEqual(sent(pb, "turn/start").at(-1).params.input.map((x: any) => x.text), ["Слова владельца и отчёт"]);
    assert.deepEqual(b.of("delivery").map((m) => [m.state, ...m.attempts]), [["accepted", "rep-1"]]);
  });
  world.strayTurn = true;
  b.inbox.push("Отчёт с неясным исходом", "rep-2");
  await settle();
  world.strayTurn = false;
  T(pb, `turn-${world.turns}`).done("completed");
  await settle(10);
  const startsAfterStray = sent(pb, "turn/start").length;
  world.declineStart = true;
  b.inbox.push("Ход, который программа не взяла", "rep-3");
  await settle(10);
  world.declineStart = false;
  ok("codex: неясный исход turn/steer остаётся на сверку и вслепую не повторяется; явный отказ turn/start — вход не принят, ход кончается сбоем", () => {
    assert.equal(startsAfterStray, 2);
    assert.deepEqual(b.of("delivery").slice(1).map((m) => [m.state, ...m.attempts]), [["uncertain", "rep-2"], ["rejected", "rep-3"]]);
    assert.match(b.of("failure").at(-1).text, /invalid effort/);
    assert.equal(b.of("result").at(-1).user_message_uuids, undefined);
  });
  b.s.close();
  await settle();

  // «Прервать», пока программа поднимается
  world.hold = "account/read";
  const early = open();
  early.inbox.push("Опечатка", "typo");
  await settle();
  await early.s.interrupt();
  early.inbox.push("Верный текст");
  await settle();
  const beforeReady = early.of("result").length;
  world.hold = "";
  world.held.splice(0).forEach((go) => go());
  await settle(12);
  const pe = sessions().at(-1)!;
  ok("codex: «Прервать» до готовности разговора — прерванное сообщение модели не уходит, ход кончается прерванным; написанное после прерывания идёт обычным ходом", () => {
    assert.equal(beforeReady, 0);
    assert.deepEqual(early.of("delivery"), [{ type: "delivery", attempts: ["typo"], state: "rejected" }]);
    assert.deepEqual(early.of("result").map((r) => r.subtype), ["error_during_execution"]);
    assert.deepEqual(sent(pe, "turn/start").map((m) => m.params.input[0].text), ["Верный текст"]);
  });
  early.s.close();
  world.hold = "account/read";
  const gone = open();
  gone.inbox.push("Опечатка", "typo-2");
  await settle();
  await gone.s.interrupt();
  gone.s.close();
  world.hold = "";
  world.held = [];
  await settle();
  ok("codex: прерванное до готовности и снятая сессия — вход не потерян: доставка отклонена", () => {
    assert.deepEqual(gone.of("delivery"), [{ type: "delivery", attempts: ["typo-2"], state: "rejected" }]);
  });

  // Уровень мышления: сброс к «по умолчанию» и смена модели
  const model = (id: string, effort: string) => ({ id, model: id, displayName: id, hidden: false, defaultReasoningEffort: effort, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "ultra", "persistent"].map((reasoningEffort) => ({ reasoningEffort, description: "" })) });
  const plainModels = world.models;
  world.models = [model("gpt-6.2-sol", "medium"), model("gpt-6.2-astra", "high")];
  const levels = fresh();
  const known = await levels.models(true);
  world.onTurn = (p, id) => T(p, id).done("completed");
  const e = open({ effort: "xhigh" }, levels);
  const turnsOf = async (text: string) => {
    e.inbox.push(text);
    await settle(12);
    return sent(sessions().at(-1)!, "turn/start").at(-1).params.effort;
  };
  const chosen = await turnsOf("раз");
  await e.s.setEffort!(null);
  const reset = await turnsOf("два");
  const shown = e.of("system").at(-1).effort;
  await e.s.setModel!("gpt-6.2-astra");
  const otherModel = await turnsOf("три");
  const shownOther = e.of("system").at(-1).effort;
  await e.s.setEffort!("low");
  await e.s.setModel!("gpt-6.2-sol");
  const kept = await turnsOf("четыре");
  ok("codex: «по умолчанию» после своего уровня уходит программе явно — уровнем модели из каталога, и панель показывает его же; смена модели берёт уровень новой модели, а выбор владельца её переживает", () => {
    assert.deepEqual([chosen, reset, shown, otherModel, shownOther, kept], ["xhigh", "medium", "medium", "high", "high", "low"]);
  });
  ok("codex: в меню уровней — только те, что принимает ядро: ultra и persistent программы туда не попадают", () => {
    assert.deepEqual(known.map((m) => m.efforts), [["low", "medium", "high", "xhigh"], ["low", "medium", "high", "xhigh"]]);
  });
  e.s.close();
  world.models = plainModels;

  // Вывод модели за ход: повтор уведомления не прибавляется, прежние ходы продолженного разговора не считаются
  world.onTurn = (p, id) => {
    const t = T(p, id);
    const spent = (total: number, last: number) => t.note("thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 5, outputTokens: last }, total: { inputTokens: 900, cachedInputTokens: 0, outputTokens: total, reasoningOutputTokens: 0 } } });
    const base = id === `turn-${firstSpent}` ? 1000 : 1070;
    spent(base + 30, 30);
    spent(base + 30, 30);
    t.item("item/completed", said(`o-${id}`, "Ответ."));
    spent(base + 70, 40);
    t.done("completed");
  };
  const firstSpent = world.turns + 1;
  const o = open({ resume: "th-1" });
  o.inbox.push("раз");
  await settle(12);
  o.inbox.push("два");
  await settle(12);
  world.onTurn = null;
  ok("codex: вывод модели — итогом хода и репликами: 70 токенов за ход, повтор уведомления и прежние ходы разговора не прибавляются", () => {
    assert.deepEqual(o.of("result").map((r) => r.usage.output_tokens), [70, 70]);
    assert.deepEqual(o.of("assistant").map((m) => m.message.usage.output_tokens), [30, 70]);
  });
  o.s.close();
  await settle();

  // Снятие дерева: закрытие дважды и выход процесса — дерево снимается один раз
  const pidA = pa.child.pid;
  a.s.close();
  a.s.close();
  await settle();
  a.s.close();
  ok("codex: дерево процесса сессии снимается ровно один раз — повторное закрытие и выход процесса не снимают его снова; поток кончается штатно", () => {
    assert.deepEqual(killed.filter((k) => k === pidA), [pidA]);
    assert.equal(a.got.at(-1).type, "closed");
  });

  // Вход не через ChatGPT и без входа
  world.account = { type: "apiKey" };
  const keyed = open();
  await settle(10);
  world.account = null;
  const none = open();
  await settle(10);
  world.account = { type: "chatgpt", email: "owner@example.com", planType: "plus" };
  world.sandbox = "ready";
  const ready = open();
  ready.inbox.close();
  await settle(10);
  ok("codex: вход ключом API — init с apiKeySource не none до разговора (Run остановит запуск); без входа — отказ словами; разговор не начат", () => {
    assert.notEqual(keyed.of("system")[0].apiKeySource, "none");
    assert.equal(keyed.got.at(-1).type, "closed");
    assert.match(none.got.at(-1).message ?? "", /^Войди в ChatGPT: Настройки → Подписки\. .*не вошёл в ChatGPT/);
    assert.deepEqual(none.of("failure").map((f: any) => f.kind), ["auth"]);
    const last3 = sessions().slice(-1)[0]!;
    assert.equal(last3.args.length, ARGS.length, "песочница готова — процесс с оболочкой");
    assert.ok(!procs.slice(-3).some((p) => p !== last3 && p.sent.some((m) => m.method === "thread/start" || m.method === "turn/start")));
  });

  // Программа назвала проверяющим одобрений своего субагента (умолчание 0.177 у сессий OpenAI): разговор не начинается
  world.reviewer = "auto_review";
  const reviewed = open();
  reviewed.inbox.push("Сделай", "before-start");
  await settle(10);
  world.reviewer = "user";
  const reviewedProc = sessions().at(-1)!;
  ok("codex: одобрения решает ядро — thread/start с approvalsReviewer user; программа ответила auto_review — отказ словами, ход не начат, процесс снят", () => {
    assert.equal(sent(reviewedProc, "thread/start")[0].params.approvalsReviewer, "user");
    assert.match(reviewed.got.at(-1).message ?? "", /своему проверяющему \(auto_review\).*запуск не начат/);
    assert.deepEqual(sent(reviewedProc, "turn/start"), []);
    assert.deepEqual(reviewed.of("delivery"), [{ type: "delivery", attempts: ["before-start"], state: "rejected" }]);
    assert.ok(killed.includes(reviewedProc.child.pid));
  });

  // Роли исполнителя и ведущий: песочница, одобрения, оболочка, субагенты, серверы владельца; перехват не доверен или упал
  world.sandbox = "notConfigured";
  const gateOpts = (more: Record<string, unknown> = {}) => ({ hooks: { PreToolUse: [{ hooks: [async () => ({})] }] }, ...more });
  const startOf = async (over: Record<string, unknown>, run?: { kind: "jarvis" | "worker"; role: "inspect" | "plan" | "work" | null }, readyBox = "notConfigured") => {
    world.sandbox = readyBox;
    const x = open(over, fresh(), run);
    x.inbox.push("Привет");
    await settle(14);
    const pr = sessions().at(-1)!;
    x.s.close();
    await settle();
    return { x, pr, start: sent(pr, "thread/start")[0]?.params ?? {} };
  };
  const insp = await startOf(gateOpts(), { kind: "worker", role: "inspect" });
  const work = await startOf(
    gateOpts({ mcpServers: { "chrome-devtools": { command: "node", args: ["devtools.js"], env: { A: "1" } }, ctx: { type: "http", url: "https://example.invalid/mcp", headers: { H: "v" } }, old: { type: "sse", url: "https://x" } } }),
    { kind: "worker", role: "work" },
    "ready",
  );
  const leadNo = await startOf({}, { kind: "jarvis", role: null });
  ok("codex роли: разведка — read-only, on-request, оболочка есть (без песочницы программа спросит ядро о каждой команде), без субагентов; работа с готовой песочницей — workspace-write с сетью и свои субагенты", () => {
    assert.deepEqual([insp.start.sandbox, insp.start.approvalPolicy, insp.start.config.agents, insp.pr.args], ["read-only", "on-request", undefined, [...ARGS]]);
    assert.deepEqual([work.start.sandbox, work.start.config.sandbox_workspace_write, work.start.config.agents], ["workspace-write", { network_access: true }, { enabled: true }]);
    assert.ok(insp.start.config.hooks && work.start.config.hooks);
  });
  ok("codex роли: серверы владельца — только под перехватом: stdio и http уходят программе без её одобрения, sse — нет; ведущий без браузера — без перехвата и серверов владельца, read-only, untrusted, без оболочки на неготовой песочнице, веб-поиск есть", () => {
    const ms = work.start.config.mcp_servers;
    assert.deepEqual(ms["chrome-devtools"], { command: "node", args: ["devtools.js"], env: { A: "1" }, default_tools_approval_mode: "approve", tool_timeout_sec: 600 });
    assert.deepEqual(ms.ctx, { url: "https://example.invalid/mcp", http_headers: { H: "v" }, default_tools_approval_mode: "approve", tool_timeout_sec: 600 });
    assert.equal(ms.old, undefined);
    assert.deepEqual([leadNo.start.sandbox, leadNo.start.approvalPolicy, leadNo.start.config.web_search, leadNo.start.config.hooks, leadNo.start.config.mcp_servers, leadNo.pr.args], ["read-only", "untrusted", "live", undefined, undefined, [...ARGS, ...NO_SHELL]]);
    assert.ok(!sent(leadNo.pr, "hooks/list").length);
  });
  // Песочница готова, но программа не ответила: один повтор новым процессом, после второго сбоя запуска нет
  const boxed = async (dies: number) => {
    world.sandboxDies = dies;
    return startOf(gateOpts(), { kind: "worker", role: "work" }, "ready");
  };
  const startsBeforeBox = sessions().length;
  const retried = await boxed(1);
  const startsRetried = sessions().length;
  const silent = await boxed(2);
  ok("codex: вопрос о песочнице сорвался — повтор через новый служебный процесс и обычная песочница; сорвался дважды — запуск не начат с причиной, полного доступа по молчанию нет; «не настроена» по-прежнему даёт полный доступ", () => {
    assert.equal(retried.start.sandbox, "workspace-write");
    assert.equal(startsRetried, startsBeforeBox + 1);
    assert.equal(sessions().length, startsRetried);
    assert.match(silent.x.got.at(-1).message ?? "", /не удалось узнать, готова ли песочница Windows .*запуск не начат/);
  });
  const bare = await startOf(gateOpts(), { kind: "worker", role: "work" }, "notConfigured");
  const strange = await startOf(gateOpts(), { kind: "worker", role: "work" }, "somethingNew");
  ok("codex: незнакомое состояние песочницы — тоже «не удалось узнать», а не «не готова»", () => {
    assert.equal(bare.start.sandbox, "danger-full-access");
    assert.match(strange.x.got.at(-1).message ?? "", /«somethingNew».*запуск не начат/);
  });
  world.hookTrust = "untrusted";
  const untrusted = await startOf(gateOpts(), { kind: "worker", role: "work" });
  world.hookTrust = "trusted";
  ok("codex перехват: программа не доверила хук — отказ «перехват ядра не принят программой» до первого хода", () => {
    assert.match(untrusted.x.got.at(-1).message ?? "", /перехват ядра Jarvis не принят программой: хук без доверия \(untrusted\).*Запуск не начат/);
    assert.deepEqual(sent(untrusted.pr, "turn/start"), []);
  });
  world.sandbox = "notConfigured";
  world.onTurn = (p, id) => p.notify("hook/completed", { threadId: "th-1", turnId: id, run: { id: "h1", eventName: "preToolUse", status: "failed", entries: [] } });
  const failedHook = open(gateOpts(), fresh(), { kind: "worker", role: "work" });
  failedHook.inbox.push("Работай");
  await settle(14);
  const failedProc = sessions().at(-1)!;
  world.onTurn = null;
  ok("codex перехват: упавший хук программа пропускает дальше — сессия снимает запуск с причиной и дерево процесса", () => {
    assert.match(failedHook.got.at(-1).message ?? "", /Перехват ядра Jarvis у Codex не сработал \(хук: failed\)/);
    assert.ok(killed.includes(failedProc.child.pid));
  });
  ok("codex перехват: вход хука — команда в PowerShell без обёртки, apply_patch по файлам (новый, правка, перенос, удаление — от папки вызова), MCP — под именем сервера запуска; записи хука — проверка доверия и отпечаток, сверенный с живой программой", () => {
    assert.deepEqual(hookCalls({ tool_name: "Bash", tool_input: { command: "git status" } }, proj, []), [{ name: "PowerShell", input: { command: "git status" } }]);
    assert.deepEqual(hookCalls({ tool_name: "Bash", tool_input: { command: `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'git push'` } }, proj, []), [{ name: "PowerShell", input: { command: "git push" } }]);
    // вход массивом argv — без склейки через пробел: тело с пробелами остаётся одним словом
    const argv = ["C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\pwsh.exe", "-NoProfile", "-Command", "Get-Content 'a b.md'"];
    assert.deepEqual(hookCalls({ tool_name: "Bash", tool_input: { command: argv } }, proj, []), [{ name: "PowerShell", input: { command: "Get-Content 'a b.md'" } }]);
    assert.equal(hookCalls({ tool_name: "Bash", tool_input: {} }, proj, []), null);
    const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** Update File: b.txt\n*** Move to: c.txt\n@@\n-old\n+new\n*** Delete File: d.txt\n*** End Patch";
    assert.deepEqual(patchCalls(patch, proj)!.map((c) => [c.name, path.relative(proj, String(c.input.file_path)), c.input.content ?? c.input.old_string]), [["Write", "a.txt", "hi"], ["Edit", "b.txt", "old"], ["Write", "c.txt", "new"], ["Edit", "d.txt", ""]]);
    assert.equal(patchCalls("без заголовков", proj), null);
    assert.deepEqual(hookCalls({ tool_name: "mcp__chrome_devtools__navigate_page", tool_input: { url: "x" } }, proj, ["chrome-devtools"]), [{ name: "mcp__chrome-devtools__navigate_page", input: { url: "x" } }]);
    assert.deepEqual(hookCalls({ tool_name: "update_plan", tool_input: { plan: [] } }, proj, []), [{ name: "update_plan", input: { plan: [] } }]);
    // Отпечаток из живой пробы 12.12 (hooks/list codex-cli 0.177.3 для этой записи): программа доверяет только такому
    assert.equal(hookHash({ type: "command", command: "node C:/x/bridge.mjs gate", timeout: 600 }), "sha256:d5459659ff39b52b4b182c57b88606d42d03d3dd839718add9ff293c6d4fba9c");
    const list = (h: Record<string, unknown>) => ({ data: [{ hooks: [{ eventName: "preToolUse", command: "cmd", enabled: true, trustStatus: "trusted", ...h }] }] });
    assert.deepEqual([hookProblem("cmd", list({})), hookProblem("cmd", list({ trustStatus: "managed" }))], [null, null]);
    assert.match(hookProblem("cmd", list({ enabled: false })) ?? "", /выключен/);
    assert.match(hookProblem("cmd", list({ command: "other" })) ?? "", /не показала/);
    assert.match(hookProblem("cmd", list({ trustStatus: "modified" })) ?? "", /без доверия/);
  });

  // ---------- 3) Перевод: причины сбоя, одобрения, вход ----------
  ok("codex: причина сбоя из codexErrorInfo — usageLimitExceeded → quota, unauthorized → auth, serverOverloaded → network с «overloaded» (Run повторит ход), объектная причина и незнакомая", () => {
    const k = (info: unknown) => failureOf({ message: "x", codexErrorInfo: info }).kind;
    assert.deepEqual([k("usageLimitExceeded"), k("unauthorized"), k("serverOverloaded"), k({ httpConnectionFailed: { httpStatusCode: 502 } }), k("contextWindowExceeded"), k("somethingNew"), k(null)], ["quota", "auth", "network", "network", "model", "other", "other"]);
    // причины, добавленные в 0.177
    assert.deepEqual([k("modelNotFound"), k("policyCapacityUnavailable"), k("flexUnavailable"), k("bioPolicy"), k("tooManyDenials")], ["model", "network", "network", "model", "other"]);
    assert.equal(k("gatewaySpendLimitExceeded"), "quota");
    assert.match(failureOf({ message: "busy", codexErrorInfo: "serverOverloaded" }).text, /overloaded/);
  });
  ok("codex: запрос команды — в папке проекта PowerShell; другая папка или сеть — под своим именем (карточка); ввод в идущую команду и пустая команда — отказ", () => {
    assert.deepEqual(commandAsk({ command: "git status", cwd: proj, kind: "command" }, proj), { name: "PowerShell", input: { command: "git status" } });
    assert.equal(commandAsk({ command: "dir", cwd: "C:\\Windows" }, proj)?.name, "CodexCommand");
    assert.equal(commandAsk({ command: "curl x", cwd: proj, networkApprovalContext: { host: "x" } }, proj)?.name, "CodexCommand");
    assert.equal(commandAsk({ kind: "writeStdin", command: "y" }, proj), null);
    assert.equal(commandAsk({ kind: "humanCommand", command: "git status", cwd: proj }, proj), null);
    // Обёртка Windows (живой ход 12.12): политика судит тело; '' в теле — кавычка; обёртка с лишними флагами остаётся целиком
    const wrapped = `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'git push origin main'`;
    assert.deepEqual(commandAsk({ command: wrapped, cwd: proj }, proj), { name: "PowerShell", input: { command: "git push origin main" } });
    // Папка проекта с прямыми слешами, программа шлёт обратные (живой ход 12.12) — та же папка
    assert.equal(commandAsk({ command: "git status", cwd: "C:\\P\\x\\" }, "c:/p/x")?.name, "PowerShell");
    // Строка — POSIX-склейка argv (сверено 18.12 с commandActions программы на 2976 командах): '' внутри '…' — стык двух
    // кусков, не кавычка; "…" с \" — кавычка, \ перед другим знаком остаётся; '"'!…'"' — переход между видами кавычек
    const sys = `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"`;
    const cx = `"C:\\Program Files\\WindowsApps\\OpenAI.CodexPrimaryRuntime.v26-1214-713-0_26.1214.713.0_x64__3k8sg7r9htsxt\\dependencies\\native\\powershell\\pwsh.exe"`;
    assert.equal(unwrapCommand(`${sys} -Command 'rg -n "a|''^v:" x'`), `rg -n "a|^v:" x`);
    assert.equal(unwrapCommand(`${sys} -Command "Remove-Item -Recurse -Force \\"C:\\t\\d\\""`), `Remove-Item -Recurse -Force "C:\\t\\d"`);
    assert.equal(unwrapCommand(`${sys} -Command "Get-ChildItem Env: | Where-Object Name -Match '"'^(A|B)$'"'"`), `Get-ChildItem Env: | Where-Object Name -Match '^(A|B)$'`);
    // Рантайм Codex с 14.12 (живые отказы 18.12): pwsh из пакета программы, -NoProfile при login: false
    assert.equal(unwrapCommand(`${cx} -NoProfile -Command 'Get-Content PROJECT.md -Encoding UTF8'`), "Get-Content PROJECT.md -Encoding UTF8");
    assert.equal(unwrapCommand(`${cx} -Command "rg --files -g '"'!data/**'"' "`), "rg --files -g '!data/**' ");
    assert.equal(unwrapCommand(["C:/Program Files/PowerShell/7/pwsh.exe", "-NoLogo", "-NonInteractive", "-Command", "git status"]), "git status");
    // Остаётся целиком (политика судит запуск программы): свои флаги, -File, -EncodedCommand, слова после тела, pwsh не
    // из установленных мест (папка проекта, голое имя), незакрытая кавычка
    for (const keep of [
      `${cx} -ExecutionPolicy Bypass -Command 'git status'`,
      `${cx} -NoProfile -File run.ps1`,
      `${cx} -EncodedCommand ZwBpAHQA`,
      `${cx} -Command 'git status' extra`,
      `${cx} -Command`,
      `"C:\\Users\\me\\Documents\\Jarvis\\pwsh.exe" -Command 'git status'`,
      `"C:\\Program Files\\WindowsApps\\Evil\\pwsh.exe" -Command 'git status'`,
      `pwsh.exe -Command 'git status'`,
      `${cx} -Command 'git status`,
    ])
      assert.equal(unwrapCommand(keep), keep, keep);
    assert.equal(commandAsk({ cwd: proj }, proj), null);
  });
  ok("codex: запрос правки — правки из элемента fileChange: новый файл Write, изменение Edit, удаление под своим именем; без элемента или с grantRoot — отказ; запрос прав без permissions — отказ", () => {
    const item = { changes: [{ path: `${proj}\\a.txt`, kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new" }, { path: `${proj}\\b.txt`, kind: { type: "add" }, diff: "+hello" }, { path: `${proj}\\c.txt`, kind: { type: "delete" }, diff: "" }] };
    assert.deepEqual(fileAsks(item, {})!.map((x) => [x.name, x.input.old_string ?? x.input.content ?? null]), [["Edit", "old"], ["Write", "hello"], ["CodexDeleteFile", null]]);
    assert.equal(fileAsks(null, {}), null);
    assert.equal(fileAsks(item, { grantRoot: proj }), null);
    assert.equal(permissionsAsk({ cwd: proj }), null);
    assert.equal(permissionsAsk({ cwd: proj, permissions: { network: { enabled: true }, fileSystem: null } })?.name, "CodexPermissions");
  });
  ok("codex: вход хода — текст и картинка data-URL; квота — окно на 100 % или «достигнут» закрывает подписку до сброса", () => {
    assert.deepEqual(inputOf([{ type: "text", text: "a" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }]), [{ type: "text", text: "a", text_elements: [] }, { type: "image", url: "data:image/png;base64,AAA" }]);
    assert.deepEqual([quotaOf(readLimits({ rateLimits: snap(99) })).rejected, quotaOf(readLimits({ rateLimits: snap(50, "rate_limit_reached") })).untilMs], [false, 1_900_500_000_000]);
    // ordinaryUsageAllowed (0.177): false закрывает подписку и при низких процентах; true и null — решают окна
    const blocked = readLimits({ ordinaryUsageAllowed: false, rateLimits: snap(30) });
    assert.deepEqual([blocked.reached, quotaOf(blocked).rejected, quotaOf(blocked).untilMs], ["ordinary_usage_blocked", true, 1_900_500_000_000]);
    assert.deepEqual([true, null].map((v) => quotaOf(readLimits({ ordinaryUsageAllowed: v, rateLimits: snap(30) })).rejected), [false, false]);
  });
  ok("codex: методы разговора — в белом списке; запретные по-прежнему нет", () => {
    for (const m of ["thread/start", "thread/resume", "turn/start", "turn/steer", "turn/interrupt"]) assert.ok((METHODS as readonly string[]).includes(m), m);
    const used = new Set(procs.flatMap((p) => p.sent.map((m) => m.method)).filter(Boolean));
    for (const m of used) assert.ok(m === "initialized" || (METHODS as readonly string[]).includes(m), m);
  });

  // ---------- 5) Ведущий: мост инструментов ядра в разговоре ----------
  // Канал — настоящий (свой на эту проверку), программа — подменённая: вызов моста шлёт проверка тем же протоколом
  const pipe = new ToolPipe(`check-codex-${process.pid}`);
  const leadEng = codex({ spawn: spawn as any, env: () => env, home: () => home, killTree, idleMs: 30, cancelWaitMs: 40, pipe });
  const ran: string[] = [];
  const server = declareCoreTools({ type: "sdk", name: "jarvis" }, [
    { name: "ping", description: "Проба", schema: z.object({ say: z.string().optional() }) as any, run: (a) => (ran.push(String(a.say ?? "")), { ok: true, content: [{ type: "text", text: "pong" }] }) },
  ]);
  const asked: { name: string; input: unknown }[] = [];
  const leadOpts = (more: Record<string, unknown> = {}) => ({
    mcpServers: { jarvis: server },
    systemPrompt: { type: "preset", preset: "claude_code", append: "Правила ведущего." },
    canUseTool: async (name: string, input: Record<string, unknown>) => (asked.push({ name, input }), input.say === "нельзя" ? { behavior: "deny", message: "нельзя по политике" } : { behavior: "allow", updatedInput: input }),
    ...more,
  });
  /** Вызов инструмента так, как его шлёт мост: строка JSON в канал с ключом запуска. */
  const viaBridge = (token: string, args: Record<string, unknown>) =>
    new Promise<any>((resolve, reject) => {
      const sock = net.connect(pipe.path);
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (s: string) => {
        buf += s;
        if (buf.includes("\n")) {
          sock.destroy();
          resolve(JSON.parse(buf.slice(0, buf.indexOf("\n"))));
        }
      });
      sock.on("error", reject);
      sock.write(`${JSON.stringify({ id: 1, token, op: "call", name: "ping", args })}\n`);
    });
  world.onTurn = null;
  const lead = open(leadOpts(), leadEng);
  lead.inbox.push("Привет");
  await settle(12);
  const leadProc = sessions().at(-1)!;
  const start = sent(leadProc, "thread/start")[0]?.params ?? {};
  const bridge = start.config?.mcp_servers?.jarvis ?? {};
  const token = String(bridge.env?.[TOKEN_VAR] ?? "");
  const allowed = await viaBridge(token, { say: "можно" });
  const denied = await viaBridge(token, { say: "нельзя" });
  ok("codex ведущий: мост в thread/start.config — node с bridge.mjs, ключ только в окружении моста, required и approve; приписка — developerInstructions; мост проверен до первого хода", () => {
    assert.deepEqual([bridge.command, bridge.args], [process.execPath, [BRIDGE]]);
    assert.deepEqual([bridge.required, bridge.default_tools_approval_mode, bridge.tool_timeout_sec > 3600], [true, "approve", true]);
    assert.ok(token.length > 20 && bridge.env?.[PIPE_VAR] === pipe.path);
    assert.ok(!leadProc.args.join(" ").includes(token), "ключа нет в командной строке программы");
    assert.equal(start.developerInstructions, "Правила ведущего.");
    const order = leadProc.sent.filter((m) => m.method).map((m) => m.method);
    assert.ok(order.indexOf("mcpServerStatus/list") > order.indexOf("thread/start") && order.indexOf("mcpServerStatus/list") < order.indexOf("turn/start"), order.join(","));
    assert.deepEqual(sent(leadProc, "mcpServerStatus/list")[0].params, { threadId: "th-1", serverName: "jarvis", detail: "toolsAndAuthOnly" });
  });
  ok("codex ведущий: вызов моста решает ядро (canUseTool запуска под именем mcp__jarvis__ping) и отдаёт настоящий результат; отказ ядра — результат с ошибкой, обработчик не вызван", () => {
    assert.deepEqual(asked.map((a) => a.name), ["mcp__jarvis__ping", "mcp__jarvis__ping"]);
    assert.deepEqual(allowed.result, { content: [{ type: "text", text: "pong" }] });
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /нельзя по политике/);
    assert.deepEqual(ran, ["можно"]);
  });
  lead.s.close();
  await settle();
  const afterClose = await viaBridge(token, { say: "можно" });
  ok("codex ведущий: конец запуска отзывает ключ — вызов моста получает отказ без вызова ядра", () => {
    assert.match(afterClose.error ?? "", /Ключ запуска не действует/);
    assert.equal(asked.length, 2);
    assert.equal(pipe.size, 0);
  });

  // Мост поднялся без части инструментов или программа его не показала — запуск не начат, причина словами
  world.bridgeTools = [];
  const partial = open(leadOpts(), leadEng);
  partial.inbox.push("Привет");
  await settle(12);
  const partialProc = sessions().at(-1)!;
  world.bridgeTools = null;
  const missing = open(leadOpts(), leadEng);
  missing.inbox.push("Привет");
  await settle(12);
  const missingProc = sessions().at(-1)!;
  world.bridgeTools = ["ping"];
  ok("codex ведущий: мост без инструмента ядра или не показан программой — отказ «мост не поднялся» с причиной, turn/start не уходит, ключ отозван", () => {
    assert.match(partial.got.at(-1).message ?? "", /мост инструментов ядра Jarvis не поднялся: у сервера jarvis нет инструментов ping\. Запуск не начат/);
    assert.match(missing.got.at(-1).message ?? "", /мост инструментов ядра Jarvis не поднялся: программа не показала сервер jarvis/);
    assert.deepEqual([sent(partialProc, "turn/start"), sent(missingProc, "turn/start")], [[], []]);
    assert.equal(pipe.size, 0);
    assert.deepEqual([bridgeProblem("jarvis", ["a"], { data: [{ name: "jarvis", runtimeStatus: "failed", tools: {}, toolsError: null }] }), bridgeProblem("jarvis", ["a"], { data: [{ name: "jarvis", runtimeStatus: "connected", tools: { a: {} }, toolsError: null }] })], ["сервер jarvis в состоянии failed", null]);
  });

  // Без серверов ядра (сессия не ведущего) конфига моста нет и статус не спрашивается
  world.onTurn = (p, id) => {
    const t = T(p, id);
    t.item("item/completed", cmd("c9", "git log", { status: "completed", aggregatedOutput: "abc", exitCode: 0 }));
    t.done("completed");
  };
  const hinted = open({ hooks: { PostToolUse: [{ hooks: [async () => ({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Осталось мало шагов: доведи до отчёта." } })] }] } });
  hinted.inbox.push("Работай");
  await settle(14);
  const hintedProc = sessions().at(-1)!;
  world.onTurn = null;
  ok("codex: подсказка у лимита ходов (перехват PostToolUse) после шага уходит программе сообщением; без серверов ядра — без моста и без опроса статуса", () => {
    const said = [...sent(hintedProc, "turn/steer"), ...sent(hintedProc, "turn/start").slice(1)].map((m) => m.params.input?.[0]?.text);
    assert.ok(said.includes("Осталось мало шагов: доведи до отчёта."), JSON.stringify(said));
    assert.equal(sent(hintedProc, "thread/start")[0].params.config.mcp_servers, undefined);
    assert.deepEqual(sent(hintedProc, "mcpServerStatus/list"), []);
  });
  hinted.s.close();

  // Мост в режиме хука — настоящий процесс node, как его запускает программа: ответ ядра — вывод хука
  const gk = await pipe.open({ server: "gate", tools: [], decide: async () => ({ behavior: "deny", message: "" }), gate: async (e) => (String((e.tool_input as any)?.command ?? "").includes("нельзя") ? { deny: "нельзя по ядру" } : {}) });
  const runHook = (stdin: string, env: Record<string, string>) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const c = spawnNode(process.execPath, [BRIDGE, "gate"], { env: { SystemRoot: process.env.SystemRoot ?? "", ...env }, windowsHide: true });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.on("close", (code) => resolve({ code, out }));
      c.stdin.end(stdin);
    });
  const hookOk = await runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }), gk.env);
  const hookNo = await runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "нельзя" } }), gk.env);
  const hookJunk = await runHook("не json", gk.env);
  const hookBare = await runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }), {});
  gk.revoke();
  const hookRevoked = await runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }), gk.env);
  ok("codex перехват: мост в режиме gate — разрешение ядра: код 0 и пустой вывод; отказ ядра, мусор на входе, нет канала и отозванный ключ — ответ хука deny с причиной", () => {
    assert.deepEqual(hookOk, { code: 0, out: "" });
    const deny = (r: { out: string }) => JSON.parse(r.out).hookSpecificOutput;
    assert.deepEqual(deny(hookNo), { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "нельзя по ядру" });
    assert.match(deny(hookJunk).permissionDecisionReason, /не разобрал вызов/);
    assert.match(deny(hookBare).permissionDecisionReason, /не передали канал/);
    assert.match(deny(hookRevoked).permissionDecisionReason, /Ключ запуска не действует/);
    assert.ok([hookNo, hookJunk, hookBare, hookRevoked].every((r) => r.code === 0 && deny(r).permissionDecision === "deny"));
  });
  pipe.close();

  // ---------- 4) Лимит в общем учёте ----------
  const reg = new Engines([claude({ query: multiSdk().q }), eng], (id) => id === "codex");
  const rows = await reg.limits("codex");
  world.account = null;
  const noLogin = await reg.limits("codex").then(() => "ответил", (e: Error) => e.message);
  world.account = { type: "chatgpt", email: "owner@example.com", planType: "plus" };
  ok("codex: лимит ChatGPT — в общем учёте: движок в списке лимитов («Топливо», live_state), окна с остатком и сбросом; без входа — отказ словами", () => {
    assert.deepEqual(reg.limited(), [{ id: "codex", title: "ChatGPT (Codex)", account: "ChatGPT", name: "ChatGPT" }]);
    assert.deepEqual(rows?.map((r) => [r.group, r.window, r.remainingPct, r.resetsAt]), [["codex", "5h", 60, 1_900_000_000_000], ["codex", "weekly", 90, 1_900_500_000_000]]);
    assert.equal(noLogin, "Войди в ChatGPT: Настройки → Подписки.");
  });

  await new Promise((r) => setTimeout(r, 80));
  fs.rmSync(root, { recursive: true, force: true });
}
