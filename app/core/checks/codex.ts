// Движок Codex, первая фаза — карточка подписки ChatGPT: подменённый процесс codex.exe говорит по протоколу
// app-server, настоящая программа не запускается, модель не вызывается.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { claude } from "../engines/claude.ts";
import { accountOf, codex, loginUrl } from "../engines/codex/index.ts";
import { readLimits, resetMs, windowId } from "../engines/codex/limits.ts";
import { CODEX_TIERS, familyOf, versionOf } from "../engines/codex/tiers.ts";
import type { Tier } from "../engines/tiers.ts";
import { EFFORTS } from "../effort.ts";
import { cleanEngineGuards, cleanEngineTiers } from "../schedule.ts";
import { ARGS, CONFIG, codexEnv, codexExe } from "../engines/codex/program.ts";
import { CodexRpc, METHODS } from "../engines/codex/rpc.ts";
import { Engines } from "../engines/types.ts";
import { fakeSettings, multiSdk, ok } from "./kit.ts";

const NATIVE = ["node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ответ лимита в обоих представлениях: прежний вид повторяет лимит «codex» из карты. */
const SNAP = {
  limitId: "codex",
  limitName: null,
  primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_800_000_000 },
  secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
  credits: { hasCredits: true, unlimited: false, balance: "5" },
  individualLimit: null,
  spendControlReached: null,
  planType: "plus",
  rateLimitReachedType: null,
};
const LIMITS = { rateLimits: SNAP, rateLimitsByLimitId: { codex: SNAP, extra: { ...SNAP, limitId: "extra", limitName: "Extra", secondary: null, credits: null } }, rateLimitResetCredits: null, accountId: null, rateLimitUpsell: null };

export async function codexEngine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-codex-engine-"));
  const bin = path.join(root, "bin");
  const home = path.join(root, "home", ".jarvis", "engines", "codex");
  const native = path.join(bin, ...NATIVE);
  fs.mkdirSync(path.dirname(native), { recursive: true });
  for (const f of [path.join(bin, "codex.cmd"), native]) fs.writeFileSync(f, "");
  const env = { PATH: bin, USERPROFILE: path.join(root, "home"), OPENAI_API_KEY: "sk-fake-1", OPENAI_BASE_URL: "http://fake", CODEX_HOME: "C:\\other", codex_sandbox: "x" };

  // Мир подменённой программы: что она ответит на каждый метод. "die" — процесс выходит посреди запроса, "hang" — молчит
  const world = { account: null as unknown, torn: false, die: "" as string, slow: 0, lag: 1, sandbox: "notConfigured", login: { type: "chatgpt", loginId: "L1", authUrl: "https://auth.openai.com/oauth/authorize?state=s1" } as unknown };
  const procs: { file: string; args: string[]; opts: any; sent: any[]; ended: boolean; child: any }[] = [];
  const spawn = (file: string, args: string[], opts: any) => {
    const child: any = new EventEmitter();
    child.pid = 7000 + procs.length;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const proc = { file, args, opts, sent: [] as any[], ended: false, child };
    procs.push(proc);
    const say = (o: unknown) => {
      const b = Buffer.from(`${JSON.stringify(o)}\n`);
      // Разорванная строка: куски по 7 байт, кириллица в userAgent рвётся посреди символа
      if (world.torn) for (let i = 0; i < b.length; i += 7) child.stdout.emit("data", b.subarray(i, i + 7));
      else child.stdout.emit("data", b);
    };
    const answer = (m: any): unknown => {
      if (m.method === "initialize") return { userAgent: "jarvis/0.177.3 (Windows 10; проба) unknown (jarvis; 1)", codexHome: home, platformFamily: "windows", platformOs: "windows" };
      if (m.method === "account/read") return { account: world.account, requiresOpenaiAuth: true };
      if (m.method === "windowsSandbox/readiness") return { status: world.sandbox };
      if (m.method === "account/rateLimits/read") return LIMITS;
      if (m.method === "model/list")
        return {
          data: [
            ...["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.2-luna", "gpt-6.2-terra"].map((id) => ({
              id, model: id, displayName: id.toUpperCase(), description: `Модель ${id}`, hidden: false,
              supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "high", description: "" }],
            })),
            { id: "h", model: "gpt-6.3-astra", displayName: "Hidden", hidden: true },
          ],
          nextCursor: null,
        };
      if (m.method === "account/login/start") return world.login;
      if (m.method === "account/login/cancel") return { status: "canceled" };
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
            if (m.id === undefined) return;
            if (world.die && m.method === world.die) {
              child.stderr.emit("data", Buffer.from("Error: config.toml: unknown configuration field `x`\n"));
              child.emit("close", 1);
              return;
            }
            const reply = () => say({ id: m.id, result: answer(m) });
            if (world.slow && m.method !== "initialize") setTimeout(reply, world.slow);
            else reply();
          }),
      end: () => {
        proc.ended = true;
        setTimeout(() => child.emit("close", 0), world.lag);
      },
    };
    return child;
  };
  const killed: number[] = [];
  // Назначение уровней, которое выбрал владелец (Settings.engineTiers.codex); undefined — умолчание реестра
  let picks: Partial<Record<Tier, string | null>> | undefined;
  const deps = { spawn, env: () => env, home: () => home, killTree: (pid: number) => void killed.push(pid), idleMs: 40, loginWaitMs: 5000, tiers: () => picks };
  const eng = codex(deps);
  const methodsOf = (i: number) => procs[i]!.sent.map((m) => m.method);

  ok("codex: берётся родной codex.exe рядом с обёрткой npm в PATH; без обёртки или без родного файла программы нет", () => {
    assert.equal(codexExe({ PATH: bin }), native);
    const lone = path.join(root, "lone");
    fs.mkdirSync(lone);
    fs.writeFileSync(path.join(lone, "codex.cmd"), "");
    assert.equal(codexExe({ PATH: lone }), null);
    fs.mkdirSync(path.join(root, "noshim", ...NATIVE.slice(0, -1)), { recursive: true });
    fs.writeFileSync(path.join(root, "noshim", ...NATIVE), "");
    assert.equal(codexExe({ PATH: path.join(root, "noshim") }), null);
  });

  ok("codex: окружение — белый список без OPENAI_* и CODEX_*, кроме своего CODEX_HOME", () => {
    const e = codexEnv(deps, home);
    assert.deepEqual(Object.keys(e).sort(), ["CODEX_HOME", "PATH", "USERPROFILE"]);
    assert.equal(e.CODEX_HOME, home);
  });

  // 1) Пустой профиль, ответ initialize разорван на куски посреди строки и посреди символа
  world.torn = true;
  const empty = await eng.status!();
  world.torn = false;
  ok("codex: строка JSONL, разорванная на куски (и посреди символа UTF-8), собирается; пустой профиль — «не вошёл», лимит и каталог не спрашиваются", () => {
    assert.equal(empty.version, "0.177.3");
    assert.deepEqual([empty.account, empty.problem, empty.windows, empty.models], [null, null, [], []]);
    assert.deepEqual([empty.auth, empty.installed, empty.setup], ["Войди в ChatGPT: Настройки → Подписки", true, { install: "npm install -g @openai/codex", login: null }]);
    assert.deepEqual(empty.sandbox?.ready, false);
    assert.deepEqual(methodsOf(0), ["initialize", "initialized", "account/read", "windowsSandbox/readiness"]);
    assert.ok(!("params" in procs[0]!.sent[1]!), "initialized уходит без params");
    assert.equal(procs[0]!.file, native);
    assert.deepEqual(procs[0]!.args, ARGS);
    assert.ok(ARGS.includes("--strict-config"));
    assert.equal(procs[0]!.opts.cwd, home);
    assert.ok(!Object.keys(procs[0]!.opts.env).some((k) => /^(OPENAI_|CODEX_)/i.test(k) && k !== "CODEX_HOME"));
    assert.equal(fs.readFileSync(path.join(home, "config.toml"), "utf8"), CONFIG);
    assert.match(CONFIG, /forced_login_method = "chatgpt"/);
    // 0.177: одобрения — клиенту (ядру), а не субагенту программы; субагенты — через [agents], устаревшего multi_agent нет
    assert.match(CONFIG, /^approvals_reviewer = "user"$/m);
    assert.match(CONFIG, /^\[agents\]\nenabled = false$/m);
    assert.match(CONFIG, /^multi_agent_v2 = false$/m);
    assert.doesNotMatch(CONFIG, /^multi_agent = /m);
  });

  // 2) Простой: служебный процесс закрывается концом ввода
  await wait(80);
  ok("codex: служебный процесс без дела закрывается концом ввода", () => assert.equal(procs[0]!.ended, true));

  // 2б) Вызов дольше простоя, начатый у живого процесса: таймер прошлого вызова его не снимает
  await eng.status!();
  const slowOn = procs.length;
  world.slow = 70;
  const slowOne = eng.status!();
  await wait(20);
  const slowTwo = eng.models(true);
  const slowSaid = await slowOne;
  const endedInside = procs[slowOn - 1]!.ended;
  await slowTwo;
  world.slow = 0;
  await wait(80);
  ok("codex: таймер простоя не снимает служебный процесс, пока идёт хоть один вызов; после последнего — снимает", () => {
    assert.equal(slowSaid.problem, null);
    assert.deepEqual([endedInside, procs.length, procs[slowOn - 1]!.ended], [false, slowOn, true]);
  });
  procs.length = 1;

  // 3) Процесс выходит посреди запроса
  world.die = "account/read";
  const died = await eng.status!();
  world.die = "";
  const again = await eng.status!();
  ok("codex: выход процесса посреди запроса — отказ словами с хвостом stderr, следующий вопрос поднимает процесс заново", () => {
    assert.match(died.problem ?? "", /Codex не ответил: процесс программы завершился.*unknown configuration field/);
    assert.equal(died.account, null);
    assert.equal(procs.length, 3);
    assert.equal(again.problem, null);
  });

  // 3б) Каталог не дался (в профиле нет входа): пауза, а не подъём программы на каждый вопрос о моделях
  const listed = () => procs.reduce((n, p) => n + p.sent.filter((m) => m.method === "account/read").length, 0);
  const ownProcs = procs.length;
  const paused = codex({ ...deps, idleMs: 5 });
  const asks0 = listed();
  await paused.models();
  await paused.models();
  const asks1 = listed();
  await paused.models(true);
  const asks2 = listed();
  await paused.login!();
  world.account = { type: "chatgpt", email: "owner@example.com", planType: "plus" };
  procs.at(-1)!.child.stdout.emit("data", Buffer.from(`${JSON.stringify({ method: "account/login/completed", params: { loginId: "L1", success: true, error: null } })}\n`));
  const afterLogin = await paused.models();
  world.account = null;
  await wait(40);
  ok("codex: после неудачного каталога программу не поднимают снова пять минут; force и удачный вход паузу снимают", () => {
    assert.deepEqual([asks1 - asks0, asks2 - asks1], [1, 1]);
    assert.ok(afterLogin.length > 0);
  });
  // дальше проверяется, что другому движку в этом же мире лимит и каталог не спрашивались
  procs.length = ownProcs;

  // 4) Вход ключом API — отказ; лимит и каталог программе не задаются
  world.account = { type: "apiKey" };
  const keyed = await eng.status!();
  ok("codex: аккаунт apiKey (и Bedrock) — отказ; вход через ChatGPT — без отказа", () => {
    assert.match(keyed.problem ?? "", /ключом API.*не работает/);
    assert.equal(keyed.account?.kind, "apiKey");
    assert.ok(!procs.some((p) => p.sent.some((m) => m.method === "account/rateLimits/read" || m.method === "model/list")));
    assert.match(accountOf({ account: { type: "amazonBedrock", usesCodexManagedCredentials: false } }).problem ?? "", /не через ChatGPT/);
    assert.match(accountOf({ account: { type: "gcp" } }).problem ?? "", /не через ChatGPT \(gcp\)/);
    assert.equal(accountOf({ account: { type: "chatgpt", email: "o@x", planType: "pro" } }).problem, null);
    assert.deepEqual(accountOf({ account: null, requiresOpenaiAuth: true }), { account: null, problem: null });
  });

  // 5) Вход через ChatGPT: лимит в двух представлениях, каталог, кредиты
  world.account = { type: "chatgpt", email: "owner@example.com", planType: "plus" };
  const signed = await eng.status!();
  ok("codex: два представления лимита не считаются дважды — прежний вид повторяет «codex» из карты", () => {
    assert.deepEqual(
      signed.windows.map((w) => [w.group, w.window, w.usedPct, w.resetsAt]),
      [["codex", "5h", 40, 1_800_000_000_000], ["codex", "weekly", 12, 1_800_500_000_000], ["Extra", "5h", 40, 1_800_000_000_000]],
    );
    // прежний вид без id при непустой карте — тот же повтор; без карты — единственный источник
    assert.equal(readLimits({ ...LIMITS, rateLimits: { ...SNAP, limitId: null } }).windows.length, 3);
    assert.equal(readLimits({ rateLimits: { ...SNAP, limitId: null }, rateLimitsByLimitId: null }).windows.length, 2);
    // прежний вид с id, которого в карте нет, — отдельный лимит
    assert.equal(readLimits({ rateLimits: { ...SNAP, limitId: "old" }, rateLimitsByLimitId: { codex: SNAP } }).windows.length, 4);
    assert.deepEqual([windowId(300), windowId(10080), windowId(90), windowId(2880), resetMs(1_800_000_000), resetMs(1_800_000_000_000), resetMs(0)], ["5h", "weekly", "90m", "2d", 1_800_000_000_000, 1_800_000_000_000, null]);
    assert.deepEqual(readLimits({ junk: 1 }), { windows: [], credits: null, reached: null, plan: null });
  });
  ok("codex: вошедший через ChatGPT — тариф, каталог без скрытых, предупреждение о купленных кредитах", () => {
    assert.deepEqual([signed.problem, signed.account], [null, { kind: "chatgpt", email: "owner@example.com", plan: "plus" }]);
    assert.deepEqual(signed.models, ["GPT-6.1-SOL", "GPT-6.2-SOL", "GPT-6.2-ASTRA", "GPT-6.2-LUNA", "GPT-6.2-TERRA"]);
    assert.match(signed.warning ?? "", /купленные кредиты/);
    const reached = readLimits({ rateLimits: { ...SNAP, rateLimitReachedType: "rate_limit_reached" }, rateLimitsByLimitId: null });
    assert.equal(reached.reached, "rate_limit_reached");
  });

  // 5б) Уровни моделей: умолчание реестра (решение владельца 12.12) и выбор владельца поверх
  const tiersDefault = { status: signed.tiers, of: ["gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.2-luna", "gpt-6.2-terra", "GPT-6.2 Sol"].map((m) => eng.tierOf!(m)) };
  picks = { top: "sol", low: null };
  const tiersOwner = { of: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.2-luna"].map((m) => eng.tierOf!(m)), models: (await eng.status!()).tiers?.map((t) => t.model) };
  picks = undefined;
  ok("codex: уровни по умолчанию — старшая Astra, рабочая Sol, лёгкая Luna, Terra без уровня; уровень ведёт самая свежая версия семьи из каталога", () => {
    assert.deepEqual(tiersDefault.status, [
      { tier: "top", family: "astra", model: "gpt-6.2-astra" },
      { tier: "mid", family: "sol", model: "gpt-6.2-sol" },
      { tier: "low", family: "luna", model: "gpt-6.2-luna" },
    ]);
    assert.deepEqual(tiersDefault.of, ["top", "mid", "low", null, "mid"]);
    assert.deepEqual([familyOf("gpt-6.2-sol"), familyOf("GPT-6.2 Sol"), familyOf("6.2"), versionOf("gpt-6.2-sol"), versionOf("sol")], ["sol", "sol", null, 6.2, 0]);
    assert.deepEqual(eng.tierChoice!.defaults, CODEX_TIERS);
    assert.deepEqual(eng.tierChoice!.families(), ["astra", "sol", "luna", "terra"]);
  });
  ok("codex: выбор владельца поверх реестра — семья на другом уровне, уровень без модели; одна семья на двух уровнях — верхний", () => {
    assert.deepEqual(tiersOwner.of, ["top", null, null]);
    assert.deepEqual(tiersOwner.models, ["gpt-6.2-sol", "gpt-6.2-sol", null]);
    assert.deepEqual(eng.guardPct, 90);
  });

  // 6) Вход кнопкой: ссылка, ожидание без закрытия процесса, конец входа по уведомлению программы
  world.account = null;
  // Прежний процесс снят по простою, но выходит уже после начала входа в новом
  await wait(80);
  world.lag = 100;
  await eng.status!();
  await wait(60);
  world.lag = 1;
  const link = await eng.login!();
  const during = await eng.status!();
  await wait(80);
  const p = procs.at(-1)!;
  const endedDuring = p.ended;
  p.child.stdout.emit("data", Buffer.from(`${JSON.stringify({ method: "account/login/completed", params: { loginId: "L1", success: true, error: null } })}\n`));
  world.account = { type: "chatgpt", email: "owner@example.com", planType: "plus" };
  const after = await eng.status!();
  ok("codex: вход — ссылка OpenAI для браузера владельца; пока идёт вход, процесс не закрывается; account/login/completed завершает вход", () => {
    assert.equal(link.url, "https://auth.openai.com/oauth/authorize?state=s1");
    assert.deepEqual(during.login, { pending: true, error: null });
    assert.equal(endedDuring, false);
    assert.deepEqual(after.login, { pending: false, error: null });
    assert.equal(after.account?.kind, "chatgpt");
    assert.ok(p.sent.some((m) => m.method === "account/login/start" && m.params.type === "chatgpt"));
  });
  ok("codex: ссылка входа не https или не на сайт OpenAI — отказ", () => {
    for (const bad of ["http://auth.openai.com/x", "https://auth.openai.com.evil.test/x", "https://evil.test/openai.com", "javascript:alert(1)"])
      assert.throws(() => loginUrl({ type: "chatgpt", loginId: "L", authUrl: bad }), /не на сайт OpenAI|не разобрать/, bad);
    assert.throws(() => loginUrl({ type: "apiKey" }), /не дал ссылку/);
    assert.equal(loginUrl({ type: "chatgpt", loginId: "L", authUrl: "https://chatgpt.com/auth?x=1" }).id, "L");
  });

  // 7) Отмена входа: метод cancel с id входа
  const second = await eng.login!();
  await eng.cancelLogin!();
  const cancelled = await eng.status!();
  ok("codex: отмена входа уходит программе с id входа, карточка снова «не в процессе»", () => {
    assert.equal(second.url, link.url);
    assert.ok(procs.at(-1)!.sent.some((m) => m.method === "account/login/cancel" && m.params.loginId === "L1"));
    assert.equal(cancelled.login.pending, false);
  });

  // 8) Белый список методов
  const rpcSent: string[] = [];
  const rpcChild: any = new EventEmitter();
  rpcChild.stdout = new EventEmitter();
  rpcChild.stderr = new EventEmitter();
  rpcChild.stdin = { on: () => undefined, write: (s: string) => void rpcSent.push(s), end: () => undefined };
  const rpc = new CodexRpc(rpcChild, { notify: () => undefined, exit: () => undefined });
  const forbidden = await Promise.all(
    ["account/rateLimitResetCredit/consume", "account/sendAddCreditsNudgeEmail", "thread/fork", "config/value/write"].map((m) => rpc.call(m as any, {}).then(() => "ушёл", (e: Error) => e.message)),
  );
  ok("codex: запретных методов нет в белом списке, метод вне списка в процесс не уходит; подменённые процессы получили только методы из списка", () => {
    for (const m of ["account/rateLimitResetCredit/consume", "account/sendAddCreditsNudgeEmail"]) assert.ok(!(METHODS as readonly string[]).includes(m), m);
    for (const said of forbidden) assert.match(said, /Jarvis программе Codex не шлёт/);
    assert.deepEqual(rpcSent, []);
    const used = new Set(procs.flatMap((p) => p.sent.map((m) => m.method)).filter(Boolean));
    for (const m of used) assert.ok(m === "initialized" || (METHODS as readonly string[]).includes(m), m);
  });

  // 9) Модели — каталог программы: видимые, с уровнями мышления и уровнем по семье; ссылка на уровень — свежая версия
  const reg = new Engines([claude({ query: multiSdk().q }), eng], (id) => (id === "codex" ? true : undefined));
  const own = await eng.models();
  const all = await reg.models();
  const bare = codex({ ...deps, spawn: () => assert.fail("без каталога resolve программу не спрашивает") as never });
  ok("codex: модели из каталога программы — видимые, с уровнями мышления и уровнем семьи; скрытая и чужая не разбираются; уровень ведёт свежая версия; лимит подписки в общем учёте есть", () => {
    assert.deepEqual(own.map((m) => [m.id, m.tier]), [["gpt-6.1-sol", "mid"], ["gpt-6.2-sol", "mid"], ["gpt-6.2-astra", "top"], ["gpt-6.2-luna", "low"], ["gpt-6.2-terra", null]]);
    assert.deepEqual([own[1]!.title, own[1]!.hint, own[1]!.efforts], ["GPT-6.2-SOL", "Модель gpt-6.2-sol", ["low", "high"]]);
    assert.deepEqual([eng.resolve("gpt-6.2-sol"), eng.resolve("GPT-6.2-ASTRA"), eng.resolve("gpt-6.3-astra"), eng.resolve("gpt-a")], ["gpt-6.2-sol", "gpt-6.2-astra", null, null]);
    assert.deepEqual([reg.knows("codex/gpt-6.2-sol"), reg.resolve("codex/tier:mid"), reg.resolve("codex/tier:top"), eng.efforts("gpt-6.2-sol"), eng.efforts("gpt-a")], [true, "codex/gpt-6.2-sol", "codex/gpt-6.2-astra", ["low", "high"], []]);
    assert.ok(all.some((m) => m.id === "codex/gpt-6.2-sol" && m.engine.id === "codex"));
    assert.deepEqual(reg.limited().map((e) => e.id), ["codex"]);
    // Каталога ещё нет (ядро только стартовало): имя вида gpt-<версия>-<семья реестра> узнаётся без программы
    assert.deepEqual([bare.resolve("gpt-6.2-sol"), bare.resolve("gpt-7-nova"), bare.resolve("codex-auto-review"), bare.tierModel!("mid")], ["gpt-6.2-sol", null, null, null]);
  });

  // 10) Через Control: карточка и вход — у любой программы с карточкой, работа — только у включённой
  const settings = fakeSettings({ engines: {} as Record<string, { on: boolean }> });
  const sdk = multiSdk();
  const ctl = new Control({
    emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
    settings: () => settings, query: sdk.q, engines: [claude({ query: sdk.q }), eng, { ...claude({ query: sdk.q }), id: "plain", defaultOn: false, status: undefined }], persist: false, reportGapMs: 0,
  });
  // Не вошедшую программу владелец включить может: вход и включение друг друга не ждут, поэтому вход готовность не отнимает
  world.account = null;
  await eng.status!();
  const unsigned = [await eng.available(), await ctl.engineProblem("codex")];
  world.account = { type: "chatgpt", email: "owner@example.com", planType: "plus" };
  await eng.status!();
  const signedNow = await eng.available();
  ok("codex: программа не вошла — готовность говорит это отдельной причиной, но включить программу можно; вход причину снимает", () => {
    assert.deepEqual(unsigned, [{ ok: true, auth: "Войди в ChatGPT: Настройки → Подписки" }, null]);
    assert.deepEqual(signedNow, { ok: true });
  });
  const refusal = (p: Promise<unknown>) => p.then(() => "ответил", (e: Error & { code?: number }) => `${e.code} ${e.message}`);
  const offStatus = await ctl.engineStatus("codex");
  const offLogin = await ctl.engineLogin("codex");
  await ctl.engineLogin("codex", true);
  const refused = [await refusal(ctl.engineStatus("plain")), await refusal(ctl.engineLogin("plain")), await refusal(ctl.engineStatus("чужая")), await refusal(ctl.engineLogin("чужая"))];
  const offList = ctl.engineList();
  const offModels = (await ctl.models()).filter((m) => m.value.startsWith("codex/"));
  const offProblem = ctl.namedModelProblem("codex/gpt-6.2-sol");
  settings.engines = { codex: { on: true } };
  const onStatus = await ctl.engineStatus("codex");
  ok("codex: в настройках — выключатель с карточкой; состояние и вход доступны и у выключенной программы, программе без карточки и неизвестной ядро отказывает", () => {
    assert.deepEqual(offList.map((e) => [e.id, e.card, e.on]), [["claude", true, true], ["codex", true, false], ["plain", false, false]]);
    assert.equal(offStatus.account?.kind, "chatgpt");
    assert.match(offLogin!.url, /^https:\/\/auth\.openai\.com\//);
    for (const said of refused) assert.match(said, /^400 .*нет карточки подписки/);
    assert.equal(onStatus.account?.kind, "chatgpt");
  });
  ok("codex: ответ карточки и вход выключенную программу не включают — её моделей в списке нет, запуск на них отклонён; подписку человек видит своим именем", () => {
    assert.deepEqual(offModels, []);
    assert.match(offProblem ?? "", /программа выключена/);
    assert.deepEqual(offList.map((e) => [e.id, e.title, e.name]), [["claude", "Claude", "Claude"], ["codex", eng.title, "ChatGPT"], ["plain", "Claude", "Claude"]]);
    assert.notEqual(eng.title, "ChatGPT");
  });
  // Ядро только стартовало: каталог программы ещё не пришёл. Отказ не должен говорить, что программа выключена
  const young = codex({ ...deps, spawn: () => assert.fail("программу не зовём") as never });
  const cold = new Control({
    emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
    settings: () => settings, query: sdk.q, engines: [claude({ query: sdk.q }), young], persist: false, reportGapMs: 0,
  });
  await ctl.models();
  ok("codex: до каталога допустим любой уровень мышления, а ссылка на уровень модели — «список ещё не получен»; с каталогом ссылка разбирается, выключенная программа названа выключенной", () => {
    assert.deepEqual([...young.efforts("gpt-6.2-sol")], [...EFFORTS]);
    assert.match(cold.namedModelProblem("codex/tier:mid") ?? "", /список моделей программы ChatGPT \(Codex\) ещё не получен/);
    assert.equal(ctl.namedModelProblem("codex/tier:mid"), null);
    assert.match(ctl.namedModelProblem("codex/нет-такой") ?? "", /недоступна/);
    settings.engines = {};
    assert.match(cold.namedModelProblem("codex/tier:mid") ?? "", /программа выключена/);
    settings.engines = { codex: { on: true } };
  });
  const codexInfo = () => ctl.engineList().find((e) => e.id === "codex")!;
  const guardDefault = [ctl.guardPctOf("codex"), ctl.guardPctOf("other"), codexInfo().guardPct];
  settings.engineGuards = { codex: 85 };
  settings.engineTiers = { codex: { mid: "terra" } };
  const guardOwner = [ctl.guardPctOf("codex"), codexInfo().guardPct, codexInfo().tiers?.picks];
  ok("codex: порог лимита ChatGPT по умолчанию 90 % из реестра движка, выбор владельца сильнее; у движка без своего порога — общий engineGuardPct", () => {
    assert.deepEqual(guardDefault, [90, 95, 90]);
    assert.deepEqual(guardOwner, [85, 85, { top: "astra", mid: "terra", low: "luna" }]);
  });
  ok("codex: правка уровней из панели — только уровень из списка и семья из каталога; движок без назначения уровней — отказ", () => {
    assert.equal(ctl.engineTiersProblem("codex", { top: "sol", low: null }), null);
    assert.match(ctl.engineTiersProblem("codex", { top: "gpt5" }) ?? "", /нет семьи моделей «gpt5»/);
    assert.match(ctl.engineTiersProblem("codex", { ultra: "sol" }) ?? "", /Неизвестный уровень/);
    assert.match(ctl.engineTiersProblem("codex", ["sol"]) ?? "", /объект/);
    assert.match(ctl.engineTiersProblem("claude", { top: "opus" }) ?? "", /не назначаются/);
    // движки равны: Claude Code — тоже движок реестра (его порог не действует: лимит своей программы он не отдаёт)
    assert.deepEqual([ctl.hasEngine("codex"), ctl.hasEngine("claude"), ctl.hasEngine("nope")], [true, true, false]);
  });
  await ctl.models();
  ok("codex: ведущий и исполнитель — модель ChatGPT годится Джарвису и помощнику и исполнителю в ролях work, inspect, plan и с браузером; режима plan с утверждением у работы нет; MCP владельца принимает", () => {
    assert.equal(ctl.leadProblem("codex/gpt-6.2-sol", "Джарвису"), null);
    assert.equal(ctl.isJarvisModel("codex/gpt-6.2-sol"), true);
    for (const [role, mode] of [["work", "auto"], ["inspect", "default"], ["plan", "plan"], [null, "default"]] as const) assert.equal(ctl.launchProblem("codex/gpt-6.2-sol", role, mode, false), null, `${role} ${mode}`);
    assert.equal(ctl.launchProblem("codex/gpt-6.2-sol", "work", "auto", true), null);
    assert.match(ctl.launchProblem("codex/gpt-6.2-sol", "work", "plan", false) ?? "", /нет режима плана с утверждением/);
    assert.equal(ctl.launchProblem("opus", "work", "auto", false), null);
    assert.match(ctl.otherModels.find((m) => m.model === "codex/gpt-6.2-sol")?.roles ?? "", /^work, inspect, plan, review \(план — итоговым текстом/);
    assert.ok(!/без браузера/.test(ctl.otherModels.find((m) => m.model === "codex/gpt-6.2-sol")?.roles ?? ""));
  });
  ok("настройки: назначение уровней и пороги движков из файла — чужое и битое отбрасывается, null у уровня сохраняется", () => {
    assert.deepEqual(cleanEngineTiers({ codex: { top: "sol", low: null, ultra: "x", mid: "Bad Word" }, "bad id": { top: "sol" }, empty: {}, arr: ["sol"] }), { codex: { top: "sol", low: null } });
    assert.deepEqual([cleanEngineTiers(null), cleanEngineTiers([1])], [{}, {}]);
    assert.deepEqual(cleanEngineGuards({ codex: 90.4, low: 40, high: 101, str: "90", "Bad": 90 }), { codex: 90 });
  });
  await wait(80);
  fs.rmSync(root, { recursive: true, force: true });
}
