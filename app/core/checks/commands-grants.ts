// Карточки команд и разрешение «до конца запуска».
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { Control } from "../control.ts";
import { cleanEnv } from "../env.ts";
import { UPLOAD_RULE } from "../browser.ts";
import { loadRows, ruleFromTitle, RULES, summarize } from "../cardstats.ts";
import { coreOnly, DEPLOY_RULE, ownerReasons } from "../commands.ts";
import { CARD_RULE, GUARD_RULE, inspectPolicy, UNRESOLVED_DELETE } from "../policy.ts";
import { paths } from "../paths.ts";
import path from "node:path";
import { emptyServices, endTurn, type FakeSession, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, snap, tick } from "./kit.ts";

export async function commandsGrants() {
  // ---------- Границы доверия: жёсткий список у исполнителей, повышение автономности, новые сайты ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-trust-"));
    const projs = [{ id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned" }] as any[];
    let cur = fakeSettings({ webDomains: ["docs.claude.com"] });
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined,
      projects: () => projs,
      ...emptyServices,
      settings: () => cur,
      allowDomain: (host) => void (cur = { ...cur, webDomains: [...cur.webDomains, host] }),
      query: q,
      persist: false, reportGapMs: 0,
    });
    const opts = () => ({ signal: new AbortController().signal });
    const lastCard = (r: { items: any[] }) => r.items.findLast((x) => x.k === "permission") as any;
    const j = c.sendJarvis("Поправь заголовок в Орионе");
    await tick();
    const js = sessions[0]!;
    init(js, "j-1");
    await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role: "work", task: "Поправь заголовок на главной странице" }, {});
    reply(js, say("Отправил исполнителя."));
    await endTurn(js);
    const w = [...c.runs.values()].find((r) => r.kind === "worker")!;
    const ws = sessions[1]!;

    // Исполнитель в auto: жёсткий список держит код ядра, а не режим
    const gate = ws.options.hooks.PreToolUse[0];
    const hook = (command: string) => gate.hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "t" }, "t", opts());
    const pushOut = await hook("cd app && git push origin main");
    const statusOut = await hook("git status");
    const fileHook = (tool_name: string, tool_input: Record<string, unknown>) => gate.hooks[0]({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "t" }, "t", opts());
    const readVault = await fileHook("Read", { file_path: path.join(paths.data, "vault.json") });
    const readRuns = await fileHook("Read", { file_path: path.join(paths.data, "runs", "x.json") });
    const readCopy = await fileHook("Read", { file_path: "C:\\Users\\me\\Downloads\\jarvis-keys-2026-11-21.json" });
    const globCopy = await fileHook("Glob", { pattern: "**/jarvis-keys-*.json" });
    const readCode = await fileHook("Read", { file_path: path.join(dir, "src", "vault.ts") });
    ok("исполнитель: перехват шлёт команду из жёсткого списка на запрос разрешения, обычную не трогает", () => {
      assert.equal(w.mode, "auto");
      assert.deepEqual([gate.matcher, gate.onFailure], [undefined, "block"]); // без matcher — все инструменты, включая MCP
      assert.equal(pushOut.hookSpecificOutput.permissionDecision, "ask");
      assert.deepEqual(statusOut, {});
    });
    ok("исполнитель с правками: файловые инструменты по хранилищу, копиям и папке данных Jarvis — на клик, обычный код — нет", () => {
      for (const o of [readVault, readRuns, readCopy, globCopy]) assert.equal(o.hookSpecificOutput?.permissionDecision, "ask");
      assert.deepEqual(readCode, {});
    });
    // MCP владельца и WebFetch — по правилам ядра во всех строках входа; содержимое Write/Edit не сканируется
    const mcpPanel = await fileHook("mcp__browser__navigate", { url: "http://127.0.0.1:4780/#/r/abc" });
    const mcpNested = await fileHook("mcp__http__request", { req: { headers: [{ name: "x-jarvis", value: "1" }], url: "http://example.com" } });
    const webCore = await fileHook("WebFetch", { url: "http://localhost:4781/api/keys", prompt: "p" });
    const mcpOther = await fileHook("mcp__browser__navigate", { url: "https://example.com:4780/" });
    const writeCode = await fileHook("Write", { file_path: path.join(dir, "src", "api.ts"), content: 'fetch("/api/keys", { headers: { "x-jarvis": "1" } }) // 127.0.0.1:4780' });
    const editCode = await fileHook("Edit", { file_path: path.join(dir, "src", "api.ts"), old_string: "a", new_string: "JARVIS_PORT" });
    ok("перехват: MCP и WebFetch к ядру Jarvis — на клик (и во вложенных строках), чужой адрес — нет; содержимое Write/Edit не сканируется", () => {
      for (const o of [mcpPanel, mcpNested, webCore]) assert.equal(o.hookSpecificOutput?.permissionDecision, "ask");
      assert.deepEqual([mcpOther, writeCode, editCode], [{}, {}, {}]);
    });
    // Текст — не обращение: вопрос к странице, запрос поисковику, план и вопрос владельцу правилами ядра не проверяются
    const webDocs = await fileHook("WebFetch", { url: "https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.protecteddata", prompt: "What does ProtectedData do? Is 127.0.0.1:4780 involved?" });
    const webSearch = await fileHook("WebSearch", { query: "DPAPI ProtectedData CurrentUser scope x-jarvis" });
    const planText = await fileHook("ExitPlanMode", { plan: "1. Маршрут /api/keys требует x-jarvis\n2. vault.json в %LOCALAPPDATA%\\Jarvis" });
    const askText = await fileHook("AskUserQuestion", { questions: [{ question: "Закрыть 127.0.0.1:4780 заголовком x-jarvis?" }] });
    const mcpStand = await fileHook("mcp__http__request", { url: "http://127.0.0.1:4795/api/keys", headers: { "x-jarvis": "1" } });
    const webVault = await fileHook("WebFetch", { url: "file:///C:/Users/me/AppData/Local/Jarvis/vault.json", prompt: "p" });
    ok("перехват: текст вопроса, поиска и плана — не обращение к ядру; адрес страницы и MCP к ядру по-прежнему на клик", () => {
      assert.deepEqual([webDocs, webSearch, planText, askText], [{}, {}, {}, {}]);
      assert.equal(webVault.hookSpecificOutput?.permissionDecision, "ask");
      // запрос MCP к стенду на своём порту — не обращение к ядру; тот же маршрут на порту ядра ловит mcpPanel выше
      assert.deepEqual(mcpStand, {});
    });
    // «ask» перехвата доходит до карточки владельца: у исполнителя с правками Read по хранилищу — карточка
    const readAsk = ws.options.canUseTool("Read", { file_path: path.join(paths.data, "vault.json") }, opts());
    await tick();
    const readCard = lastCard(w);
    ok("Read исполнителя по хранилищу доходит до карточки владельца, разведка получает отказ", () => {
      // причина стоит в заголовке карточки у любого инструмента, не только у команды
      assert.deepEqual([readCard.title, readCard.state], [`Инструмент Read · файлы хранилища ключей Jarvis`, "open"]);
      assert.equal(inspectPolicy("Read", { file_path: path.join(paths.data, "runs", "x.json") }).behavior, "deny");
      assert.equal(inspectPolicy("Read", { file_path: path.join(dir, "src", "app.ts") }).behavior, "allow");
    });
    c.decide(w.id, readCard.id, { kind: "permission", allow: false });
    await readAsk;
    ok("окружение исполнителя скрывает порт ядра и ключи входа", () => {
      const prev = process.env;
      try {
        process.env = { JARVIS_PORT: "4780", ANTHROPIC_API_KEY: "fake", ANTHROPIC_AUTH_TOKEN: "fake", PATH: "bin" };
        const env = cleanEnv();
        assert.equal(env.PATH, "bin");
        assert.deepEqual(Object.keys(env).filter(k => /^(JARVIS_|ANTHROPIC_)/.test(k)), []);
      } finally { process.env = prev; }
    });
    const relative = await ws.options.canUseTool("Bash", { command: "rm -rf dist" }, opts());
    const rm = ws.options.canUseTool("Bash", { command: 'rm -rf "C:/jarvis-check-nowhere/dist"' }, opts());
    await tick();
    const rmCard = lastCard(w);
    ok("исполнитель: карточка жёсткого списка называет причину; удаление с нераскрытой целью — отказ с подсказкой без карточки", () => {
      assert.deepEqual([rmCard.title, rmCard.detail, rmCard.state], ["Выполнить команду · рекурсивное удаление", 'rm -rf "C:/jarvis-check-nowhere/dist"', "open"]);
      assert.deepEqual([relative.behavior, relative.message], ["deny", UNRESOLVED_DELETE]);
    });
    c.decide(w.id, rmCard.id, { kind: "permission", allow: true, always: true });
    await rm;
    await tick();
    ok("«разрешать до конца» не переводит исполнителя из auto в acceptEdits", () => assert.equal(w.mode, "auto"));

    // «Ждёт владельца»: Джарвис узнаёт о карточке в момент своего сообщения и только пока она открыта.
    // 21.11 строка клалась заранее и доезжала с отчётом уже после клика: 13 ложных «остановился и ждёт владельца».
    const pushWait = ws.options.canUseTool("Bash", { command: "git push origin main" }, opts());
    await tick();
    const waitDel = j.items.find((x) => x.k === "delegation" && x.runId === w.id) as any;
    const waitLine = "разрешение: Выполнить команду · публикация наружу (git push) — git push origin main";
    c.sendJarvis("Что с исполнителем?");
    await tick();
    const askedOpen = js.prompts.at(-1)!;
    reply(js, say("Ждёт твоего клика."));
    await endTurn(js);
    c.decide(w.id, lastCard(w).id, { kind: "permission", allow: false });
    await pushWait;
    c.sendJarvis("А теперь?");
    await tick();
    const askedClosed = js.prompts.at(-1)!;
    reply(js, say("Работает."));
    await endTurn(js);
    ok("«ждёт владельца»: пока карточка открыта, Джарвис и карточка делегирования видят сработавшее правило", () => {
      assert.deepEqual([waitDel.state, waitDel.summary], ["waiting", waitLine]);
      assert.ok(askedOpen.includes(`(Исполнитель #/r/${w.id} (Orion, «${w.title}») сейчас ждёт клика владельца: ${waitLine})`), askedOpen);
    });
    ok("«ждёт владельца»: после клика следующее сообщение Джарвису этой строки не несёт", () => {
      assert.equal(askedClosed, "А теперь?");
      assert.equal(w.status, "working");
    });

    // Ход, оборванный лимитом ходов, — не итог: 21.11 промежуточная реплика #/r/8333ec14 ушла Джарвису со статусом done.
    // Лимит подписки исполнителя здесь исчерпан: ядро не продолжает и отчёта не просит (новый вызов модели не прошёл бы),
    // обрыв сразу уходит отчётом.
    c.quota.set("claude", Date.now() + 60e3);
    reply(ws, say("Пишу интерфейс: библиотека загрузки готова, дальше типы."));
    ws.push({ type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 150 });
    await tick();
    // Квота закрыла и Джарвиса (та же подписка, резерва нет): отчёт ждёт сброса и уходит, когда квота открылась
    c.quota.set("claude", 0);
    (c as any).flushReports();
    await tick();
    const cutPrompt = js.prompts.at(-1)!;
    const cutDel = j.items.find((x) => x.k === "delegation" && x.runId === w.id) as any;
    reply(js, say("Исполнитель оборвался, продолжу его."));
    await endTurn(js);
    ok("оборванный ход исполнителя уходит Джарвису как «оборван, не закончил», а не как итог со статусом done", () => {
      assert.match(cutPrompt, /статус: оборван, не закончил\]\nХод оборвался \(исчерпан лимит ходов; лимит подписки исчерпан\), итогового отчёта нет/);
      assert.match(cutPrompt, /промежуточная:\n\[Начало текста исполнителя · метка [0-9a-f]{12}\. [^\n]*\]\nПишу интерфейс/);
      assert.ok(!cutPrompt.includes("статус: done"));
      assert.deepEqual([cutDel.state, cutDel.summary], ["error", "Ход оборвался: исчерпан лимит ходов; лимит подписки исчерпан"]);
    });

    // self_config: вниз — сам, вверх — по карточке
    cur = { ...cur, autonomy: "inspect" };
    const lower = await js.options.canUseTool("mcp__jarvis__self_config", { autoChainLimit: 1, autonomy: "propose", jarvisModel: "sonnet" }, opts());
    // Лишние поля уровня допуска в правке настроек не дают строки повышения и не попадают в правку: их ставит только владелец
    const raise = js.options.canUseTool("mcp__jarvis__self_config", { autonomy: "delegate", access: "turbo", jarvisAccess: "turbo", autoChainLimit: 10, limitGuardPct: 95 }, opts());
    await tick();
    const upCard = lastCard(j);
    ok("self_config: понизить автономность Джарвис может сам, повышение ждёт клика владельца", () => {
      assert.equal(lower.behavior, "allow");
      assert.deepEqual([upCard.title, upCard.state], ["Поднять автономность Джарвиса", "open"]);
      assert.equal(
        upCard.detail,
        "Режим автономности: «только разведка» → «делегирует сам»\nЗапусков подряд без твоего ответа: 2 → 10\nПорог защиты недельного лимита: 85% → 95%",
      );
    });
    c.decide(j.id, upCard.id, { kind: "permission", allow: false });
    const raised = await raise;
    ok("отказ владельца не даёт поднять автономность", () => assert.equal(raised.behavior, "deny"));
    cur = { ...cur, morning: { enabled: false, time: "09:00" } };
    const wake = js.options.canUseTool("mcp__jarvis__self_config", { morningEnabled: true }, opts());
    await tick();
    const wakeCard = lastCard(j);
    c.decide(j.id, wakeCard.id, { kind: "permission", allow: false });
    await wake;
    ok("включить выключенный утренний обход Джарвис сам не может: это вызовы модели без владельца", () =>
      assert.deepEqual([wakeCard.title, wakeCard.detail], ["Поднять автономность Джарвиса", "Утренний обход по расписанию: выкл → вкл"]));

    // Продолжение рабочей сессии там, где правки идут по карточке
    const cont = js.options.canUseTool("mcp__jarvis__message_worker", { runId: `#/r/${w.id}`, text: "Продолжай: закоммить правку" }, opts());
    await tick();
    const contCard = lastCard(j);
    c.decide(j.id, contCard.id, { kind: "permission", allow: true });
    const contRes = await cont;
    // Роль «план» остаётся и после утверждения плана, а режим уже позволяет править
    const planner = c.startWorker({ projectId: "doc:orion", task: "Составь план правок главной", model: "claude-haiku-5-5", mode: "plan", parentRunId: j.id, role: "plan", planAuto: true });
    const planFree = await js.options.canUseTool("mcp__jarvis__message_worker", { runId: planner.id, text: "Уточни план" }, opts());
    // План исполнителя роли «план» принимается без клика: его читает Джарвис. Режим plan остаётся — правок он не начнёт.
    const ps = sessions.at(-1)!;
    const planOut = (await ps.options.canUseTool("ExitPlanMode", { plan: "1. Заголовок\n2. Проверка" }, opts())) as any;
    const planItem = planner.items.find((x) => x.k === "plan") as any;
    const planWrite = await ps.options.canUseTool("Write", { file_path: path.join(paths.claudeDir, "plans", "calm-plan.md"), content: "# План" }, opts());
    const planEscape = ps.options.canUseTool("Write", { file_path: path.join(paths.claudeDir, "plans", "..", "notes.md"), content: "x" }, opts());
    await tick();
    const escapeCard = lastCard(planner);
    c.decide(planner.id, escapeCard.id, { kind: "permission", allow: false });
    await planEscape;
    // Планировщик с карточки предложения (answerProposal даёт роль «план» без planAuto): после плана там идут правки — нужен клик
    const cardPlanner = c.startWorker({ projectId: "doc:orion", task: "План с карточки предложения, потом правки", model: "claude-haiku-5-5", mode: "plan", parentRunId: j.id, role: "plan" });
    const cardPlan = sessions.at(-1)!.options.canUseTool("ExitPlanMode", { plan: "1. A" }, opts());
    await tick();
    const cardPlanState = (cardPlanner.items.find((x) => x.k === "plan") as any)?.state;
    cardPlanner.stop();
    await cardPlan;
    ok("план запуска с карточки предложения по-прежнему ждёт клика владельца", () => assert.equal(cardPlanState, "open"));
    ok("роль «план»: план принят без клика и виден в ленте, запуск остаётся в режиме plan", () => {
      assert.equal(planOut.behavior, "deny");
      assert.match(planOut.message, /^План принят.*Режим плана остаётся/);
      assert.deepEqual([planner.mode, planItem.state, planItem.plan], ["plan", "approved", "1. Заголовок\n2. Проверка"]);
      assert.ok(!planner.items.some((x) => x.k === "plan" && x.state === "open"));
    });
    ok("файл плана в ~/.claude/plans пишется без клика, файл рядом с этой папкой — по карточке", () => {
      assert.equal(planWrite.behavior, "allow");
      assert.deepEqual([escapeCard.tool, escapeCard.state], ["Write", "open"]);
    });
    await planner.setMode("acceptEdits");
    const planCont = js.options.canUseTool("mcp__jarvis__message_worker", { runId: planner.id, text: "Теперь правь" }, opts());
    await tick();
    const planCard = lastCard(j);
    c.decide(j.id, planCard.id, { kind: "permission", allow: false });
    await planCont;
    ok("исполнитель с утверждённым планом уже правит код: его продолжение в режиме «только разведка» ждёт клика", () => {
      assert.equal(planFree.behavior, "allow");
      assert.equal(planCard.title, `Продолжить исполнителя «${planner.title}»`);
    });
    cur = { ...cur, autonomy: "delegate" };
    const free = await js.options.canUseTool("mcp__jarvis__message_worker", { runId: w.id, text: "Ещё шаг" }, opts());
    ok("в режиме «только разведка» продолжение рабочей сессии ждёт клика, в «делегирует сам» — нет", () => {
      assert.deepEqual([contCard.title, contCard.detail], [`Продолжить исполнителя «${w.title}»`, "Продолжай: закоммить правку"]);
      assert.deepEqual([contRes.behavior, free.behavior], ["allow", "allow"]);
    });

    // WebFetch: поиск и знакомый сайт — сразу, новый сайт — по карточке
    const known = await js.options.canUseTool("WebFetch", { url: "https://www.docs.claude.com/en/x", prompt: "p" }, opts());
    const search = await js.options.canUseTool("WebSearch", { query: "q" }, opts());
    const fresh = js.options.canUseTool("WebFetch", { url: "https://example.org/page?x=1", prompt: "p" }, opts());
    await tick();
    const siteCard = lastCard(j);
    ok("WebFetch: знакомый сайт и поиск идут сразу, новый сайт ждёт клика", () => {
      assert.deepEqual([known.behavior, search.behavior], ["allow", "allow"]);
      assert.deepEqual([siteCard.title, siteCard.state], ["Открыть сайт example.org", "open"]);
      assert.match(siteCard.detail, /^https:\/\/example\.org\/page\?x=1\n/);
    });
    c.decide(j.id, siteCard.id, { kind: "permission", allow: true });
    const first = await fresh;
    const again = await js.options.canUseTool("WebFetch", { url: "https://example.org/other", prompt: "p" }, opts());
    const notWeb = await js.options.canUseTool("WebFetch", { url: "file:///C:/secret.txt", prompt: "p" }, opts());
    ok("после «Разрешить» сайт запомнен и открывается без вопроса; адрес не http(s) отклоняется", () => {
      assert.deepEqual([first.behavior, again.behavior, notWeb.behavior], ["allow", "allow", "deny"]);
      assert.deepEqual(cur.webDomains, ["docs.claude.com", "example.org"]);
    });

    // Утренний обход: владельца рядом нет, карточку никто не увидит
    c.morningPass("Сделай обход", () => undefined);
    await tick();
    const ms = sessions.at(-1)!;
    const mFetch = await ms.options.canUseTool("WebFetch", { url: "https://unknown.example/x", prompt: "p" }, opts());
    const mKnown = await ms.options.canUseTool("WebFetch", { url: "https://example.org/x", prompt: "p" }, opts());
    const mRaise = await ms.options.canUseTool("mcp__jarvis__self_config", { autoChainLimit: 9 }, opts());
    await endTurn(ms);
    ok("утренний обход: новый сайт и повышение автономности получают отказ, а не карточку", () =>
      assert.deepEqual([mFetch.behavior, mKnown.behavior, mRaise.behavior], ["deny", "allow", "deny"]));

    for (const r of c.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Разрешение деплоя «до конца запуска»: одна программа, один запуск, один ход ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-grant-"));
    const projs = [
      { id: "doc:site", name: "Site", path: dir, kind: "documents", status: "pinned" },
      { id: "doc:jarvis", name: "Jarvis", path: paths.code, kind: "documents", status: "pinned" },
    ] as any[];
    const deps = (query: any) =>
      ({ emit: () => undefined, projects: () => projs, ...emptyServices, settings: () => fakeSettings({ webDomains: [] }), allowDomain: () => undefined, query, persist: false, reportGapMs: 0 }) as any;
    const { sessions, q } = multiSdk();
    const c = new Control(deps(q));
    const opts = () => ({ signal: new AbortController().signal });
    const lastCard = (r: { items: any[] }) => r.items.findLast((x) => x.k === "permission") as any;
    const stateOf = (r: { items: any[] }, id: string) => r.items.find((x) => x.id === id)?.state;
    const bash = (s: FakeSession, command: string) => s.options.canUseTool("Bash", { command }, opts());
    const start = async (projectId: string, over: Record<string, unknown> = {}) => {
      const run = c.startWorker({ projectId, task: "Выложи сайт на Netlify", model: "claude-haiku-5-5", mode: "auto", ...over });
      await tick();
      return { run, s: sessions.at(-1)! };
    };
    /** Клик «до конца запуска» по карточке: текст отказа ядра или пустая строка, если клик принят. */
    const forRun = (runId: string, itemId: string) => {
      try {
        c.decide(runId, itemId, { kind: "permission", allow: true, forRun: true });
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    const REFUSED = /нельзя разрешить до конца запуска/;
    const GRANTED = [{ rule: DEPLOY_RULE, tool: "netlify" }];

    const { run: w, s: ws } = await start("doc:site");
    init(ws, "g-1");
    // Кнопка — только на карточке команды деплоя; право на клик ядро держит у себя, а не берёт из запроса панели
    const first = bash(ws, "netlify deploy --dir=dist");
    await tick();
    const deployCard = lastCard(w);
    const pushP = bash(ws, "git push origin main");
    await tick();
    const pushCard = lastCard(w);
    const rmP = bash(ws, 'rm -rf "C:/jarvis-check-nowhere/dist"');
    await tick();
    const rmCard = lastCard(w);
    const mixP = bash(ws, "netlify deploy; curl -s http://127.0.0.1:4780/api/keys");
    await tick();
    const mixCard = lastCard(w);
    const refusals = [pushCard, rmCard, mixCard].map((x) => forRun(w.id, x.id));
    ok("разрешение на запуск: кнопка есть только на карточке деплоя; клик по git push, удалению и деплою с обращением к ядру ядро отклоняет", () => {
      assert.deepEqual([deployCard.title, deployCard.runGrant], [`Выполнить команду · ${DEPLOY_RULE}`, ["netlify"]]);
      assert.deepEqual([pushCard.runGrant, rmCard.runGrant, mixCard.runGrant], [undefined, undefined, undefined]);
      assert.equal(mixCard.title, `Выполнить команду · ${DEPLOY_RULE}, обращение к ядру Jarvis`);
      for (const r of refusals) assert.match(r, REFUSED);
      // отказ в таком клике карточку не закрывает и ничего не разрешает
      assert.deepEqual([pushCard, rmCard, mixCard].map((x) => stateOf(w, x.id)), ["open", "open", "open"]);
      assert.deepEqual(w.view().grants, []);
    });
    for (const x of [pushCard, rmCard, mixCard]) c.decide(w.id, x.id, { kind: "permission", allow: false });
    await Promise.all([pushP, rmP, mixP]);

    // Клик «до конца запуска»: эта команда и следующие команды деплоя той же программы идут без карточки и пишутся в журнал
    const granted = forRun(w.id, deployCard.id);
    const firstRes = await first;
    const cardsBefore = w.items.filter((x) => x.k === "permission").length;
    const nextRes = await bash(ws, "cd dist && netlify deploy --prod | tail -5");
    const log = w.items.findLast((x) => x.k === "auto") as any;
    const gate = ws.options.hooks.PreToolUse[0].hooks[0];
    const hookOut = await gate({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "netlify deploy --prod" }, tool_use_id: "t" }, "t", opts());
    ok("разрешение на запуск: следующая команда деплоя того же запуска идёт без карточки и остаётся в журнале с пометкой", () => {
      assert.equal(granted, "");
      assert.deepEqual([firstRes.behavior, nextRes.behavior], ["allow", "allow"]);
      assert.deepEqual(w.view().grants, GRANTED);
      assert.equal(w.items.filter((x) => x.k === "permission").length, cardsBefore);
      assert.deepEqual([log.command, log.label, log.grant], ["cd dist && netlify deploy --prod | tail -5", `разрешено на запуск · ${DEPLOY_RULE}`, "netlify"]);
      assert.ok(w.items.some((x) => x.k === "note" && /Деплой через netlify разрешён до конца этого запуска/.test(x.text)));
      // перехват состояния не держит: команда по-прежнему доходит до решения ядра
      assert.equal(hookOut.hookSpecificOutput.permissionDecision, "ask");
    });
    ok("запись карточки: правило политики, время клика и «до конца запуска» — факты в журнале, у отказа без «до конца запуска»", () => {
      const dep = w.items.find((x) => x.id === deployCard.id) as any;
      const push = w.items.find((x) => x.id === pushCard.id) as any;
      const mix = w.items.find((x) => x.id === mixCard.id) as any;
      assert.deepEqual([dep.state, dep.rule, dep.forRun, typeof dep.answeredAt], ["allowed", DEPLOY_RULE, true, "number"]);
      assert.deepEqual([push.state, push.rule, push.forRun, typeof push.answeredAt], ["denied", "публикация наружу (git push)", undefined, "number"]);
      assert.equal(mix.rule, `${DEPLOY_RULE}, обращение к ядру Jarvis`);
      assert.ok(dep.answeredAt >= dep.t);
    });

    // Не действует: другая программа деплоя, другое правило, правила ядра, файлы хранилища
    const outside: [string, Promise<any>][] = [];
    const cardFor = async (label: string, p: Promise<any>) => {
      await tick();
      outside.push([label, p]);
      return lastCard(w);
    };
    const vercelCard = await cardFor("vercel", bash(ws, "npx vercel --prod"));
    const publishCard = await cardFor("npm publish", bash(ws, "npm publish"));
    const push2 = await cardFor("git push", bash(ws, "git push"));
    const rm2 = await cardFor("удаление", bash(ws, 'netlify deploy --prod && rm -rf "C:/jarvis-check-nowhere/dist"'));
    const ssh2 = await cardFor("сервер", bash(ws, "netlify deploy --prod && ssh host ls"));
    const db2 = await cardFor("база", bash(ws, "netlify deploy --prod && drizzle-kit push"));
    const reset2 = await cardFor("история git", bash(ws, "git reset --hard HEAD~1"));
    const core2 = await cardFor("ядро", bash(ws, 'netlify deploy --prod; curl -H "x-jarvis: 1" http://127.0.0.1:4780/api/keys'));
    const tail2 = await cardFor("сосед не из белого списка", bash(ws, "netlify deploy --prod && node scripts/after.js"));
    const vault2 = await cardFor("хранилище", ws.options.canUseTool("Read", { file_path: path.join(paths.data, "vault.json") }, opts()));
    const outsideCards = [vercelCard, publishCard, push2, rm2, ssh2, db2, reset2, core2, tail2, vault2];
    const outsideRefusals = [push2, rm2, ssh2, db2, reset2, core2, tail2, vault2].map((x) => forRun(w.id, x.id));
    ok("разрешение на запуск не действует на другую программу, другое правило, правила ядра и хранилище — там по-прежнему карточка", () => {
      assert.equal(new Set(outsideCards.map((x) => x.id)).size, outsideCards.length);
      for (const x of outsideCards) assert.equal(stateOf(w, x.id), "open", x.title);
      // своя кнопка — только у другой программы деплоя; у остальных клик «до конца запуска» отклонён
      assert.deepEqual([vercelCard.runGrant, publishCard.runGrant], [["vercel"], ["npm publish"]]);
      for (const x of [push2, rm2, ssh2, db2, reset2, core2, tail2, vault2]) assert.equal(x.runGrant, undefined, x.title);
      for (const r of outsideRefusals) assert.match(r, REFUSED);
      assert.equal(core2.title, `Выполнить команду · ${DEPLOY_RULE}, обращение к ядру Jarvis`);
      // деплой, который разрешение не покрыло, объясняет это на карточке
      assert.match(tail2.hint, /Разрешение на запуск эту команду не покрывает/);
      assert.equal(vercelCard.hint, undefined);
      assert.deepEqual(w.view().grants, GRANTED);
    });
    for (const x of outsideCards) c.decide(w.id, x.id, { kind: "permission", allow: false });
    await Promise.all(outside.map(([, p]) => p));

    // Не действует на другой запуск, на код самого Jarvis, на роль «план» и на карточки Джарвиса
    const { run: w2, s: ws2 } = await start("doc:site", { task: "Другая задача по тому же сайту" });
    const other = bash(ws2, "netlify deploy --prod");
    await tick();
    const otherCard = lastCard(w2);
    w2.stop();
    await other;
    const { run: wj, s: wjs } = await start("doc:jarvis", { task: "Правка кода самого Jarvis" });
    const selfDeploy = bash(wjs, "netlify deploy --prod");
    await tick();
    const selfCard = lastCard(wj);
    const selfRefusal = forRun(wj.id, selfCard.id);
    wj.stop();
    await selfDeploy;
    const { run: wp, s: wps } = await start("doc:site", { task: "Составь план выкладки", mode: "plan", role: "plan" });
    const planDeploy = bash(wps, "netlify deploy --prod");
    await tick();
    const planCard = lastCard(wp);
    const planRefusal = forRun(wp.id, planCard.id);
    wp.stop();
    await planDeploy;
    const j = c.sendJarvis("Подними лимит автоцепочки");
    await tick();
    const js = sessions.at(-1)!;
    init(js, "j-grant");
    const raise = js.options.canUseTool("mcp__jarvis__self_config", { autoChainLimit: 10 }, opts());
    await tick();
    const raiseCard = lastCard(j);
    const raiseRefusal = forRun(j.id, raiseCard.id);
    const site = js.options.canUseTool("WebFetch", { url: "https://new-site.example/page", prompt: "p" }, opts());
    await tick();
    const siteCard = lastCard(j);
    const siteRefusal = forRun(j.id, siteCard.id);
    ok("разрешение на запуск не переходит на другой запуск; у кода Jarvis, роли «план» и карточек Джарвиса такой кнопки нет", () => {
      assert.deepEqual([otherCard.state, otherCard.runGrant, w2.view().grants], ["open", ["netlify"], []]);
      assert.deepEqual([selfCard.runGrant, planCard.runGrant, raiseCard.runGrant, siteCard.runGrant], [undefined, undefined, undefined, undefined]);
      for (const r of [selfRefusal, planRefusal, raiseRefusal, siteRefusal]) assert.match(r, REFUSED);
      assert.deepEqual([raiseCard.title, stateOf(j, raiseCard.id)], ["Поднять автономность Джарвиса", "open"]);
      assert.deepEqual([siteCard.title, stateOf(j, siteCard.id)], ["Открыть сайт new-site.example", "open"]);
    });
    c.decide(j.id, raiseCard.id, { kind: "permission", allow: false });
    c.decide(j.id, siteCard.id, { kind: "permission", allow: false });
    await Promise.all([raise, site]);

    // Конец хода снимает разрешение: продолжение запуска новым сообщением начинается с карточки
    reply(ws, say("Сайт выложен."));
    await endTurn(ws);
    const afterTurn = w.view().grants;
    c.sendRun(w.id, "Выложи ещё раз");
    await tick();
    const again = bash(ws, "netlify deploy --prod");
    await tick();
    const againCard = lastCard(w);
    ok("разрешение на запуск пропадает с концом хода: следующая команда деплоя снова ждёт карточку", () => {
      assert.deepEqual(afterTurn, []);
      assert.ok(w.items.some((x) => x.k === "note" && x.text === "Разрешение на деплой через netlify снято: ход завершён"));
      assert.deepEqual([againCard.state, againCard.runGrant, againCard.hint], ["open", ["netlify"], undefined]);
    });

    c.decide(w.id, againCard.id, { kind: "permission", allow: true });
    await again;
    const another = bash(ws, "netlify deploy --prod");
    await tick();
    const anotherCard = lastCard(w);
    ok("после разового разрешения второй деплой в том же ходу снова требует клика", () => {
      assert.deepEqual(w.view().grants, []);
      assert.notEqual(anotherCard.id, againCard.id);
      assert.equal(anotherCard.state, "open");
    });

    // Отзыв на странице запуска
    forRun(w.id, anotherCard.id);
    await another;
    const beforeRevoke = w.view().grants;
    c.revokeGrant(w.id, "netlify");
    const revoked = bash(ws, "netlify deploy --prod");
    await tick();
    const revokedCard = lastCard(w);
    ok("владелец отзывает разрешение на запуск: следующая команда деплоя снова ждёт карточку, повторный отзыв — отказ", () => {
      assert.deepEqual([beforeRevoke, w.view().grants], [GRANTED, []]);
      assert.equal(revokedCard.state, "open");
      assert.ok(w.items.some((x) => x.k === "note" && x.text === "Разрешение на деплой через netlify отозвано"));
      assert.throws(() => c.revokeGrant(w.id, "netlify"), /разрешения уже нет/);
    });

    // Остановка запуска и перезапуск ядра разрешение не переживают
    forRun(w.id, revokedCard.id);
    await revoked;
    const beforeStop = w.view().grants;
    c.stopRun(w.id);
    const afterStop = w.view().grants;
    c.sendRun(w.id, "Продолжай");
    await tick();
    const ws3 = sessions.at(-1)!;
    const resumed = bash(ws3, "netlify deploy --prod");
    await tick();
    const resumedCard = lastCard(w);
    ok("разрешение на запуск пропадает с остановкой запуска: после продолжения команда деплоя снова ждёт карточку", () => {
      assert.notEqual(ws3, ws);
      assert.deepEqual([beforeStop, afterStop], [GRANTED, []]);
      assert.equal(resumedCard.state, "open");
    });
    // Процесс исполнителя завершился без итога хода (падение, сон по простою): разрешение снято
    forRun(w.id, resumedCard.id);
    await resumed;
    const beforeExit = w.view().grants;
    ws3.end();
    await tick();
    const afterExit = w.view().grants;
    c.sendRun(w.id, "Продолжай после падения процесса");
    await tick();
    const ws4 = sessions.at(-1)!;
    const reborn = bash(ws4, "netlify deploy --prod");
    await tick();
    const rebornCard = lastCard(w);
    ok("разрешение на запуск пропадает, когда процесс исполнителя завершился без итога хода", () => {
      assert.notEqual(ws4, ws3);
      assert.deepEqual([beforeExit, afterExit], [GRANTED, []]);
      assert.ok(w.items.some((x) => x.k === "note" && x.text === "Разрешение на деплой через netlify снято: процесс исполнителя завершился"));
      assert.equal(rebornCard.state, "open");
    });
    forRun(w.id, rebornCard.id);
    await reborn;
    const saved = snap(w) as any;
    const next = multiSdk();
    const c2 = new Control(deps(next.q));
    c2.restoreAll([saved]);
    const w3 = c2.runs.get(w.id)!;
    c2.sendRun(w.id, "Продолжай после перезапуска ядра");
    await tick();
    const restarted = bash(next.sessions.at(-1)!, "netlify deploy --prod");
    await tick();
    const restartedCard = lastCard(w3);
    ok("разрешение на запуск не переживает перезапуск ядра: в журнале оно было, в восстановленном запуске его нет", () => {
      assert.deepEqual(saved.view.grants, GRANTED);
      assert.deepEqual(w3.view().grants, []);
      assert.deepEqual([restartedCard.state, restartedCard.runGrant], ["open", ["netlify"]]);
    });
    for (const r of [...c.runs.values(), ...c2.runs.values()]) r.stop();
    await restarted;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Подсчёт карточек по журналам (core/cardstats.ts): выдуманные журналы во временной папке ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-cardstats-"));
    const now = Date.parse("2026-11-30T12:00:00");
    const M = 60e3;
    const t0 = now - 2 * 3600e3;
    const card = (id: string, t: number, title: string, state: string, more: Record<string, unknown> = {}) => ({ k: "permission", id, t, tool: "Bash", title, detail: "secret-cmd --token x", state, ...more });
    const put = (name: string, body: unknown) => fs.writeFileSync(path.join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
    // Новые записи: правило, время клика, «до конца запуска»
    put("a.json", {
      view: { id: "a", kind: "worker", projectId: "doc:site", cwd: "C:\\secret\\path" },
      items: [
        card("a1", t0, `Выполнить команду · ${DEPLOY_RULE}`, "allowed", { rule: DEPLOY_RULE, runGrant: ["netlify"], answeredAt: t0 + 2 * M, forRun: true }),
        card("a2", t0 + M, "Выполнить команду · публикация наружу (git push)", "denied", { rule: "публикация наружу (git push)", answeredAt: t0 + 31 * M }),
        card("a3", t0 + 40 * M, "Выполнить команду", "expired", { rule: CARD_RULE.mode, detail: "npm install" }),
        card("a4", t0 + 50 * M, `Выполнить команду · ${DEPLOY_RULE}`, "open", { rule: DEPLOY_RULE }),
        { k: "mystery", id: "z", t: t0 },
      ],
    });
    // Старые записи (до полей): правило по заголовку, ожидание по следующей записи, «до конца запуска» по заметке
    put("b.json", {
      view: { id: "b", kind: "worker", projectId: "doc:shop" },
      items: [
        card("b1", t0, "Выполнить команду · рекурсивное удаление", "allowed"),
        card("b2", t0 + M, "Выполнить команду · рекурсивное удаление", "denied"),
        { k: "tool", id: "bw", t: t0 + M + 500, name: "Bash", target: "x", status: "ok" },
        { k: "text", id: "bt", t: t0 + 2 * 3600e3 - M, text: "дальше", streaming: false },
        card("b3", t0 + 2 * 3600e3, `Выполнить команду · ${DEPLOY_RULE}`, "allowed", { runGrant: ["netlify"] }),
        { k: "note", id: "bn", t: t0 + 2 * 3600e3 + 5 * M, tone: "amber", text: "Деплой через netlify разрешён до конца этого запуска: такие команды пойдут без карточки" },
        { ...card("b4", now - 10 * DAY_MS, "Браузер: открыть сайт example.com", "denied"), tool: "mcp__claude-in-chrome__navigate" },
        card("b5", now - 10 * DAY_MS, "Выполнить команду · совсем новое правило", "allowed"),
      ],
    });
    put("j.json", { view: { id: "j", kind: "jarvis", projectId: null }, items: [{ ...card("j1", t0, "Открыть сайт example.com", "allowed"), tool: "WebFetch" }] });
    // Подпапка журналов помощников; имена из прототипа объекта в правиле и хвосте заголовка — «прочее», а не падение
    fs.mkdirSync(path.join(dir, "leads"));
    put(path.join("leads", "l.json"), {
      view: { id: "l", kind: "worker", projectId: "doc:lead" },
      items: [card("l1", t0, "Выполнить команду", "expired", { rule: "constructor" }), card("l2", t0, "Выполнить команду · toString", "expired")],
    });
    put("cut.json", '{"view":{"id":"cut"},"items":[{"k":"permission","t":1');
    put("junk.json", "not json at all");
    put("other.json", { hello: 1 });
    const data = loadRows(dir);
    const find = (run: string, kind: string) => data.rows.filter((r) => r.run === run && r.kind === kind);
    const text = summarize(data, now);
    ok("подсчёт карточек: битый, оборванный и чужой файл пропущены и посчитаны, неизвестные записи ленты не роняют разбор", () => {
      assert.deepEqual([data.files, data.unread, data.rows.length], [7, 3, 12]);
      assert.match(text, /журналов 7, не прочитано 3 · карточек 12/);
    });
    ok("подсчёт карточек: новые записи — точные правило, ожидание и «до конца запуска»; старые — оценка по заголовку, ленте и заметке", () => {
      const [a1] = find("a", "выкладка").filter((r) => r.state === "allowed");
      const [a2] = find("a", "git push");
      assert.deepEqual([a1!.exact, a1!.wait, a1!.waitExact, a1!.forRun], [true, 2 * M, true, true]);
      assert.deepEqual([a2!.reason, a2!.wait, a2!.forRun], ["жёсткий список", 30 * M, false]);
      assert.deepEqual(find("a", "команда: npm").map((r) => [r.state, r.wait]), [["expired", null]]);
      const [b1, b2] = find("b", "удаление вне временной папки");
      // b1: следующая запись после карточки — не карточка b2, а запись вызова через минуту; b2: запись своего же вызова
      // через полсекунды — не клик, следующая — текст через 2 ч
      assert.deepEqual([b1!.exact, b1!.wait, b1!.waitExact, b2!.wait], [false, M + 500, false, 2 * 3600e3 - 2 * M]);
      const [b3] = find("b", "выкладка");
      assert.deepEqual([b3!.forRun, b3!.wait], [true, 5 * M]);
      assert.deepEqual(find("b", "новый сайт").map((r) => [r.reason, r.state]), [["браузер", "denied"]]);
      assert.deepEqual(find("b", "прочее").map((r) => r.reason), ["прочее"]);
      assert.deepEqual(find("l", "прочее").map((r) => [r.reason, r.project]), [["прочее", "lead"], ["прочее", "lead"]]);
      assert.deepEqual(find("j", "новый сайт").map((r) => [r.reason, r.project]), [["полномочия Джарвиса", "Джарвис (панель)"]]);
    });
    ok("подсчёт карточек: сводка считает исходы, окно 7 дней и повторы, а текста команд, путей и адресов в ней нет", () => {
      assert.match(text, /\n {2}показано\s+12\s+10\n/);
      assert.match(text, /\n {2}разрешено\s+5\s+4\n/);
      assert.match(text, /\n {4}из них до конца запуска ≈\s+2\s+2\n/);
      assert.match(text, /\n {2}отклонено\s+3\s+2\n/);
      assert.match(text, /истекли\s+3\s+3\n/);
      assert.match(text, /ещё открыты\s+1\s+1\n/);
      assert.match(text, /удаление вне временной папки\s+2\s+2 {3}откл 1\/1/);
      assert.match(text, /дольше часа: 1/);
      assert.match(text, /в том же запуске 3 \(/);
      for (const leak of ["secret-cmd", "example.com", "secret\\path", "netlify разрешён", "совсем новое"]) assert.ok(!text.includes(leak), leak);
    });
    ok("подсчёт карточек: каждая причина жёсткого списка и правил ядра есть в словаре сводки", () => {
      const samples = ["git push", "git reset --hard", "rm -rf x", "npm run deploy", "gh pr create", "ssh host ls", "drizzle-kit push", "curl 127.0.0.1:4780", "cat vault.json"];
      const reasons = new Set(samples.flatMap((s) => ownerReasons(s)));
      for (const why of [...reasons, coreOnly("ProtectedData")!, GUARD_RULE, UPLOAD_RULE, ...Object.values(CARD_RULE)]) assert.ok(RULES[why], why);
      // « · » в названии исполнителя не принимается за причину
      assert.equal(ruleFromTitle("Продолжить исполнителя «сайт · v2»", "jarvis"), CARD_RULE.continueWorker);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const DAY_MS = 86400e3;
