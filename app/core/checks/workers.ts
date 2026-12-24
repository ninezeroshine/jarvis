// Джарвис и исполнители на мульти-SDK: модель на лету, разговор, рамка исполнителя, автопродолжение, субагенты, фоновые команды.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { DEFAULT_SETTINGS, MORNING_PROMPT, roleTurns, validGuardPct, validWorkerTurns } from "../schedule.ts";
import { Control, LEAD_MD_EXCLUDES, LEAD_TURNS, MORNING_TURNS } from "../control.ts";
import { WORKER_RULES } from "../worker-frame.ts";
import { appendEvolutionIdea } from "../tools/lead.ts";
import { modelPct } from "../limits.ts";
import { SSH_RULE } from "../commands.ts";
import { WRAP_DENY } from "../policy.ts";
import { LOOP_WINDOW, RESUME_MAX, actSig, budgetText, elapsedText, loopSign, resumePrompt, turnHintAt, turnHintText, wrapPrompt, Run } from "../runner.ts";
import { paths } from "../paths.ts";
import path from "node:path";
import { endTurn, fakeMsg, type FakeSession, fakeSettings, init, jarvisTools, multiSdk, ok, picks, reply, say, snap, tick, until, use, words } from "./kit.ts";

export async function workers() {
  {
    // Связка «Джарвис ↔ воркер», setModel, автономность, обход и пересменка.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-orch-"));
    const projs = [{ id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned" }] as any[];
    const { sessions, q: multiQuery } = multiSdk();

    let curSettings: any = {
      morning: { enabled: true, time: "09:00" },
      lastMorning: null, setupDone: true,
      roles: picks({ lead: { model: "claude-opus-5-5" }, inspect: { model: "claude-haiku-5-2" } }),
      autonomy: "delegate",
      limitGuardPct: 85,
      projectStatus: {},
    };
    let curLimit: number | null = 40;
    const notices: any[] = [];
    const c = new Control({
      emit: () => undefined,
      projects: () => projs,
      liveState: () => ({}),
      searchSessions: () => "",
      buildPages: async () => "",
      onRateLimit: () => undefined,
      settings: () => curSettings,
      weeklyLimitPct: () => curLimit,
      onNotice: (n) => void notices.push(n),
      query: multiQuery,
      persist: false, reportGapMs: 0,
    });

    // 1) Смена модели на лету (включая новую модель claude-haiku-5-2 из supportedModels)
    const j = c.sendJarvis("Проверь Орион");
    await tick();
    const js = sessions[0]!;
    js.push({ type: "system", subtype: "init", session_id: "j-1", apiKeySource: "none" });
    js.push({ type: "assistant", message: { id: "jm1", content: [{ type: "text", text: "Отправляю разведчика." }] } });
    js.push({ type: "result", subtype: "success", duration_ms: 100, num_turns: 1 });
    await tick();
    curSettings.roles.lead.model = "claude-haiku-5-2";
    await c.syncJarvisModel();
    ok("модель Джарвиса меняется на лету через setModel без потери сессии", () => {
      assert.equal(j.model, "claude-haiku-5-2");
      assert.deepEqual(js.models, ["claude-haiku-5-2"]);
    });

    // 2) Замкнутая петля делегирования: dispatch_worker → воркер завершается → отчёт сам приходит Джарвису
    const mcpServer = js.options.mcpServers.jarvis;
    const dispatchTool = (mcpServer as any).instance._registeredTools.dispatch_worker;
    const dispatchRes = await dispatchTool.handler({ project: "Orion", role: "inspect", task: "Проверь конфиг ТВ-стены в проекте" }, {});
    await tick();
    const workerRun = [...c.runs.values()].find((r) => r.kind === "worker")!;
    const ws = sessions[1]!;
    ok("делегирование: inspect-воркер ограничен только чтением и без субагентов", () => {
      assert.match(dispatchRes.content[0].text, /Агент-исполнитель запущен/);
      assert.equal(workerRun.parentRunId, j.id);
      assert.equal(workerRun.role, "inspect");
      assert.equal(workerRun.model, "claude-haiku-5-2");
      assert.deepEqual(ws.options.tools, ["Read", "Glob", "Grep"]);
      assert.deepEqual(ws.options.disallowedTools, ["Agent"]);
      const delCard = j.items.find((x) => x.k === "delegation") as any;
      assert.equal(delCard?.state, "running");
    });

    // Воркер завершает работу — ядро само обновляет карточку и будит Джарвиса системным отчётом
    ws.push({ type: "system", subtype: "init", session_id: "w-1", apiKeySource: "none" });
    ws.push({ type: "assistant", message: { id: "wm1", content: [{ type: "text", text: "Все 7 ТВ в конфиге активны, ошибок нет." }] } });
    ws.push({ type: "result", subtype: "success", duration_ms: 200, num_turns: 1 });
    await tick();
    ok("обратный провод: итог воркера обновляет карточку и сам уходит Джарвису", () => {
      const delCard = j.items.find((x) => x.k === "delegation") as any;
      assert.equal(delCard.state, "done");
      assert.match(delCard.summary ?? "", /Все 7 ТВ/);
      assert.equal(j.status, "working");
      assert.match(js.prompts.at(-1) ?? "", /Отчёт исполнителя/);
      assert.match(js.prompts.at(-1) ?? "", /Все 7 ТВ/);
    });

    // Завершаем ход Джарвиса по отчёту
    js.push({ type: "assistant", message: { id: "jm2", content: [{ type: "text", text: "Проверил через агента: на ТВ-стене всё ровно." }] } });
    js.push({ type: "result", subtype: "success", duration_ms: 150, num_turns: 1, user_message_uuids: js.attempts.splice(0) });
    await tick();
    ok("после разбора отчёта Джарвис шлёт уведомление владельцу", () => {
      assert.ok(notices.some((x) => x.title.includes("Джарвис разобрал отчёт")));
    });

    // 3) Режим автономности inspect: правки (work) уходят на карточку предложения
    curSettings = { ...curSettings, autonomy: "inspect" };
    const workRes = await dispatchTool.handler({ project: "Orion", role: "work", task: "Поправь стили главной страницы" }, {});
    ok("автономность inspect: правки кода не запускаются сами, а ложатся карточкой", () => {
      assert.match(workRes.content[0].text, /карточку предложения/);
      assert.ok(j.items.some((x) => x.k === "proposal" && x.state === "open"));
    });

    // 4) Утренний обход не убивает текущий разговор Джарвиса, а вставляет сводку туда и при высоком лимите берёт лёгкую модель
    curLimit = 90;
    let morningOk = false;
    c.morningPass("Сделай обход", (v) => (morningOk = v));
    await tick();
    const ms = sessions.at(-1)!;
    ms.push({ type: "system", subtype: "init", session_id: "m-1", apiKeySource: "none" });
    ms.push({ type: "assistant", message: { id: "mm1", content: [{ type: "text", text: "Сводка утра: всё спокойно, лимит 90%." }] } });
    ms.push({ type: "result", subtype: "success", duration_ms: 100, num_turns: 1 });
    await tick();
    ok("утренний обход не сносит разговор Джарвиса и использует лёгкую модель при высоком лимите", () => {
      assert.equal(morningOk, true);
      assert.equal(c.jarvis().id, j.id);
      assert.equal(ms.options.model, "claude-haiku-5-2");
      assert.ok(j.items.some((x) => x.k === "text" && x.text.includes("Сводка утра")));
    });

    // 5) Пересменка (handoffJarvis): сохраняет краткое резюме и открывает свежий лёгкий тред
    const prevId = c.jarvis().id;
    c.handoffJarvis();
    await tick();
    js.push({ type: "assistant", message: { id: "jm3", content: [{ type: "text", text: "Резюме: Орион проверен, всё готово." }] } });
    js.push({ type: "result", subtype: "success", duration_ms: 100, num_turns: 1 });
    await tick();
    ok("пересменка открывает свежий контекст Джарвиса и переносит резюме в carry", () => {
      const next = c.jarvis();
      assert.notEqual(next.id, prevId);
      assert.equal(next.ctx, 0);
      const pack = next.carry.find((s) => s.startsWith("Продолжение после пересменки")) ?? "";
      const brief = pack.split("Реплики прошлого разговора")[0]!;
      assert.match(brief, /Итог, который ты написал перед пересменкой:\nРезюме: Орион проверен/);
      // в итоге только ход пересменки: ни ответа на отчёт исполнителя, ни вставленной сводки обхода
      assert.ok(!brief.includes("ТВ-стене") && !brief.includes("Сводка утра"));
      // реплики пакет несёт (ответ на отчёт — тоже), а вставленную ядром сводку обхода и второй раз ход пересменки — нет
      assert.match(pack, /Ты ответил:\nПроверил через агента: на ТВ-стене всё ровно\./);
      assert.ok(!pack.includes("Сводка утра"));
      assert.equal(pack.split("Орион проверен").length, 2);
    });

    // 7) Самоулучшение: в режиме «делегирует сам» правка Jarvis по поручению владельца стартует сразу, как в любом проекте,
    //    и получает SELF_UPGRADE_PROTOCOL. В режиме «только разведка» та же правка — карточка.
    const jarvisProj = { id: "doc:jarvis", name: "Jarvis", path: paths.code, kind: "documents", status: "pinned" } as any;
    projs.push(jarvisProj);
    curSettings = { ...curSettings, autonomy: "delegate" };
    const selfWorkRes = await dispatchTool.handler({ project: "Jarvis", role: "work", task: "Улучши главный экран и проверь тесты" }, {});
    await tick();
    const selfSession = sessions.at(-1)!;
    const selfWorker = [...c.runs.values()].findLast((r) => r.projectId === "doc:jarvis" && r.role === "work");
    ok("самоулучшение: в режиме delegate правка Jarvis стартует без карточки, в режиме auto", () => {
      assert.match(selfWorkRes.content[0].text, /Агент-исполнитель запущен/);
      assert.equal(selfWorker?.mode, "auto");
      assert.ok(!j.items.some((x) => x.k === "proposal" && x.projectId === "doc:jarvis"));
      assert.ok(j.items.some((x) => x.k === "delegation" && x.runId === selfWorker?.id));
    });
    ok("самоулучшение: исполнитель в Jarvis получает протокол отдельной ветки и npm run check", () => {
      assert.match(selfSession.options.systemPrompt?.append ?? "", /jarvis-auto/);
      assert.match(selfSession.options.systemPrompt?.append ?? "", /npm run check/);
    });
    curSettings = { ...curSettings, autonomy: "inspect" };
    const selfInspectRes = await dispatchTool.handler({ project: "Jarvis", role: "work", task: "Перепиши шапку главного экрана панели" }, {});
    ok("самоулучшение: в режиме «только разведка» правка Jarvis по-прежнему ждёт карточку", () => {
      assert.match(selfInspectRes.content[0].text, /карточку предложения/);
      assert.ok(j.items.some((x) => x.k === "proposal" && x.projectId === "doc:jarvis" && x.state === "open"));
    });
    curSettings = { ...curSettings, autonomy: "delegate" };

    // 8) self_config и manage_projects + appendEvolutionIdea + suggest_actions/pickAction
    const evoFile = path.join(dir, "EVOLUTION.md");
    const evoSaid = [
      appendEvolutionIdea("Быстрые фильтры", "Добавить быстрые теги на главный экран", "ui", evoFile),
      appendEvolutionIdea("быстрые  фильтры", "Дубликат не должен писаться", "ui", evoFile),
      // те же слова в тексте чужой записи — не дубль
      appendEvolutionIdea("Быстрые теги", "Другая идея", "ui", evoFile),
      appendEvolutionIdea("Нет места", "Вместо файла — папка", "ui", dir),
    ];
    const evoCrlf = path.join(dir, "EVOLUTION-crlf.md");
    fs.writeFileSync(evoCrlf, "# Эволюция\r\n\r\n## Предложения\r\n\r\n## Применено\r\n- 2026-01-01 · ветка `x` · Поиск по сессиям\r\n");
    evoSaid.push(appendEvolutionIdea("Поиск по сессиям", "Искать по тексту", "core", evoCrlf));
    ok("журнал эволюции: идея добавляется без дубликатов", () => {
      const body = fs.readFileSync(evoFile, "utf8");
      assert.equal(body.split("Быстрые фильтры").length - 1, 1);
      assert.match(body, /\[ui\] \*\*Быстрые фильтры\*\*/);
      assert.match(body, /\[ui\] \*\*Быстрые теги\*\*/);
      assert.deepEqual(evoSaid, ["written", "dup", "written", "failed", "written"]);
      const crlf = fs.readFileSync(evoCrlf, "utf8");
      assert.ok(crlf.includes("**Поиск по сессиям**") && !/[^\r]\n/.test(crlf), "переводы строк файла сохранены");
    });

    const suggestTool = (mcpServer as any).instance._registeredTools.suggest_actions;
    await suggestTool.handler({ title: "Что дальше?", actions: [{ label: "Да, покажи список", reply: "Да, покажи список", primary: true }, { label: "Настроить вручную", action: "focus_picker" }] }, {});
    const actCard = j.items.findLast((x) => x.k === "actions") as any;
    const picked = c.pickAction(j.id, actCard.id, 0);
    ok("кнопки предложений (suggest_actions): создаются и клик отправляет ответ Джарвису", () => {
      assert.equal(picked.label, "Да, покажи список");
      const updated = j.items.find((x) => x.id === actCard.id) as any;
      assert.equal(updated.picked, 0);
    });

    // 9) Точечная правка Джарвиса вне agent/ → карточка с диффом, а не жёсткий отказ
    const extEdit = js.options.canUseTool("Edit", { file_path: path.join(dir, "PROJECT.md"), old_string: "a", new_string: "b" }, { signal: new AbortController().signal });
    await tick();
    const extCard = j.items.findLast((x) => x.k === "permission") as any;
    ok("Джарвис: точечная правка вне agent/ ждёт карточку с диффом", () => {
      assert.ok(extCard);
      assert.equal(extCard.state, "open");
      assert.match(extCard.detail, /PROJECT\.md/);
    });
    c.decide(j.id, extCard.id, { kind: "permission", allow: true });
    assert.equal((await extEdit).behavior, "allow");

    // 10) dispatch_worker(role: work) по умолчанию стартует в acceptEdits
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-work-"));
    projs.push({ id: "doc:workdemo", name: "WorkDemo", path: workDir, kind: "documents", status: "active" } as any);
    curSettings = { ...curSettings, autonomy: "delegate" };
    await dispatchTool.handler({ project: "WorkDemo", role: "work", task: "Поправь заголовок в файле" }, {});
    await tick();
    const workRun = [...c.runs.values()].findLast((r) => r.projectId === "doc:workdemo")!;
    ok("dispatch_worker(work) по умолчанию идёт в режиме auto", () => {
      assert.equal(workRun.mode, "auto");
    });

    // 11) Автоодобрение у воркера: безопасная команда идёт без карточки и пишется в журнал, опасная ждёт клика
    const wSession = sessions.at(-1)!;
    const autoRes = await wSession.options.canUseTool("Bash", { command: "git status && npm run check" }, { signal: new AbortController().signal });
    ok("воркер: безопасная составная команда одобряется без клика и попадает в журнал автоодобрений", () => {
      assert.equal(autoRes.behavior, "allow");
      const log = workRun.items.findLast((x) => x.k === "auto") as any;
      assert.deepEqual([log?.command, log?.label], ["git status && npm run check", "git status, npm run check"]);
      assert.ok(!workRun.items.some((x) => x.k === "permission" && x.state === "open"));
    });
    const pushReq = wSession.options.canUseTool("Bash", { command: "git push" }, { signal: new AbortController().signal });
    await tick();
    const pushCard = workRun.items.findLast((x) => x.k === "permission") as any;
    ok("воркер: git push всегда ждёт карточку", () => assert.equal(pushCard?.state, "open"));
    c.decide(workRun.id, pushCard.id, { kind: "permission", allow: false });
    await pushReq;
    curSettings = { ...curSettings, normal: { ...curSettings.normal, autoApprove: false } };
    const offReq = wSession.options.canUseTool("Bash", { command: "git status" }, { signal: new AbortController().signal });
    await tick();
    const offCard = workRun.items.findLast((x) => x.k === "permission") as any;
    ok("переключатель выключен — даже безопасная команда ждёт клика", () => {
      assert.equal(offCard?.state, "open");
      assert.equal(offCard?.detail, "git status");
    });
    c.decide(workRun.id, offCard.id, { kind: "permission", allow: true });
    await offReq;
    curSettings = { ...curSettings, normal: { ...curSettings.normal, autoApprove: true } };
    fs.rmSync(workDir, { recursive: true, force: true });

    // 12) Лимит автоцепочки из настроек; любой ответ владельца (здесь — клик по кнопке) сбрасывает счётчик
    for (const r of c.runs.values()) if (r.kind === "worker") r.stop();
    const jr = j; // инструменты MCP привязаны к разговору, где их создали
    curSettings = { ...curSettings, autoChainLimit: 1 };
    (c as any).turnDepth = 1; // идёт ход разбора отчёта первого поколения
    const chainRes = await dispatchTool.handler({ project: "Orion", role: "inspect", task: "Посмотри логи сборки за вчера" }, {});
    ok("лимит автоцепочки берётся из настроек: дальше — карточка", () => assert.match(chainRes.content[0].text, /лимит автоматической цепочки/));
    await suggestTool.handler({ actions: [{ label: "Открыть монитор", href: "#/monitor" }] }, {});
    const navCard = jr.items.findLast((x) => x.k === "actions") as any;
    c.pickAction(jr.id, navCard.id, 0);
    const afterRes = await dispatchTool.handler({ project: "Orion", role: "inspect", task: "Посмотри логи деплоя за вчера" }, {});
    ok("клик владельца сбрасывает счётчик автоцепочки — запуск снова идёт сам", () => assert.match(afterRes.content[0].text, /Агент-исполнитель запущен/));
    for (const r of c.runs.values()) if (r.kind === "worker") r.stop();

    // 13) Карточка запуска не дублируется; запуск по той же задаче гасит старую карточку
    const proposeTool = (mcpServer as any).instance._registeredTools.propose_session;
    const propArgs = { project: "Orion", task: "Обнови зависимости и прогони тесты", why: "давно не обновляли" };
    await proposeTool.handler(propArgs, {});
    const dupRes = await proposeTool.handler({ ...propArgs, task: "  обнови зависимости и  прогони тесты." }, {});
    const openCards = () => jr.items.filter((x) => x.k === "proposal" && x.state === "open" && x.task.includes("зависимости"));
    ok("повторная карточка на тот же проект и задачу не создаётся", () => {
      assert.match(dupRes.content[0].text, /уже лежит/);
      assert.equal(openCards().length, 1);
    });
    const oldCard = openCards()[0]!;
    const direct = c.startWorker({ projectId: "doc:orion", task: "Обнови зависимости и прогони тесты", model: "default", mode: "default" });
    ok("запуск той же задачи гасит открытую карточку ссылкой на запуск", () => {
      const now = jr.items.find((x) => x.id === oldCard.id) as any;
      assert.deepEqual([now.state, now.runId], ["started", direct.id]);
    });

    for (const r of c.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Отчёт исполнителя, пересменка и свежий разговор: по дороге ничего не теряется ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-loss-"));
    const projs = [{ id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned" }] as any[];
    let chainLimit = 2;
    const deps = (q: any) => ({
      emit: () => undefined,
      projects: () => projs,
      liveState: () => ({}),
      searchSessions: () => "",
      buildPages: async () => "",
      onRateLimit: () => undefined,
      settings: () => fakeSettings({ autoChainLimit: chainLimit }),
      query: q,
      persist: false, reportGapMs: 0,
    });
    const { sessions, q } = multiSdk();
    const c = new Control(deps(q));
    const tools = jarvisTools;

    ok("свежий разговор Джарвиса свободен, а не «запускается»", () => {
      c.jarvis();
      assert.equal(c.jarvisBusy(), false);
    });

    // Джарвис отвечает длинно и отправляет исполнителя; тот рассуждает по ходу и сдаёт итог длиннее старого лимита в 1400
    const j = c.sendJarvis("Запусти работу в Орионе");
    await tick();
    const js = sessions[0]!;
    init(js, "j-1");
    reply(js, say(`СТАРЫЙ-ОТВЕТ ${words("подробности", 2300)}`));
    const dispatched = await tools(js).dispatch_worker.handler({ project: "Orion", role: "work", task: "Выставь тариф на странице оплаты" }, {});
    await tick();
    await endTurn(js);
    const worker = [...c.runs.values()].find((r) => r.kind === "worker")!;
    const ws = sessions[1]!;
    init(ws, "w-1");
    reply(ws, say(`ХОД-РАБОТЫ ${words("смотрю", 900)}`), use("t1"));
    ws.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
    reply(ws, say(`Сделано: тариф выставлен. ${words("детали", 1600)} Нужно от владельца: выбрать тариф.`));
    await endTurn(ws);
    ok("отчёт исполнителя — его финальное сообщение целиком, а не начало хода", () => {
      const report = js.prompts.at(-1) ?? "";
      assert.match(dispatched.content[0].text, /Агент-исполнитель запущен/);
      assert.match(report, /Отчёт исполнителя/);
      assert.match(report, /Сделано: тариф выставлен/);
      assert.match(report, /Нужно от владельца: выбрать тариф\./);
      assert.ok(!report.includes("ХОД-РАБОТЫ") && !report.includes("середина сокращена"));
    });
    reply(js, say("Исполнитель закончил: тариф выставлен, жду твой выбор."));
    await endTurn(js);

    // Итог хода на отдельной сессии без Джарвиса
    const solo = c.startWorker({ projectId: "doc:orion", task: "Отдельная задача без Джарвиса", model: "claude-haiku-5-5", mode: "default" });
    await tick();
    const ss = sessions.at(-1)!;
    init(ss, "s-1");
    reply(ss, say(`НАЧАЛО-ОТЧЁТА ${words("подробность", 3000)} КОНЕЦ-ОТЧЁТА`));
    await endTurn(ss);
    ok("итог длиннее лимита теряет середину, а не хвост", () => {
      const r = solo.lastReplyText(2000);
      assert.ok(r.length <= 2000);
      assert.ok(r.startsWith("НАЧАЛО-ОТЧЁТА") && r.endsWith("КОНЕЦ-ОТЧЁТА") && r.includes("середина сокращена"));
    });
    c.sendRun(solo.id, "Запиши в журнал");
    await tick();
    reply(ss, say(`ИТОГ: ${words("сводка", 400)}`), use("t2"));
    reply(ss, say("Строку в журнал добавил."));
    await endTurn(ss);
    ok("короткая приписка после инструмента не вытесняет итог", () => {
      const r = solo.lastReplyText(2000);
      assert.ok(r.startsWith("ИТОГ:") && r.endsWith("Строку в журнал добавил."));
    });
    solo.sendSystem("Системное сообщение без реплики в ленте");
    await tick();
    reply(ss, say("Ответ только на системное сообщение."));
    await endTurn(ss);
    ok("ход по системному сообщению не захватывает ответы прошлых ходов", () =>
      assert.equal(solo.lastReplyText(2000), "Ответ только на системное сообщение."));

    // Пересменка: с последней реплики владельца в ленте лежат длинный старый ответ и ответ на отчёт
    c.handoffJarvis();
    await tick();
    reply(js, say("Резюме: работа в Орионе сдана, ждём выбор тарифа."));
    await endTurn(js);
    const next = c.jarvis();
    const nextSnap = snap(next);
    ok("пересменка переносит резюме, а не начало старого длинного ответа", () => {
      assert.notEqual(next.id, j.id);
      const carried = next.carry.join("\n");
      // итог хода пересменки — отдельным разделом, без старого ответа и строк ядра; старые реплики идут ниже, в разделе реплик
      const brief = carried.split("Итог, который ты написал перед пересменкой:")[1]?.split("Реплики прошлого разговора")[0] ?? "";
      assert.match(brief, /Резюме: работа в Орионе сдана/);
      assert.ok(!brief.includes("СТАРЫЙ-ОТВЕТ") && !brief.includes("Исполнитель закончил"));
      assert.match(carried, /Владелец:\nЗапусти работу в Орионе\n\nТы ответил:\nСТАРЫЙ-ОТВЕТ/);
      assert.equal(c.jarvisBusy(), false);
    });

    // Исполнитель прошлого разговора заканчивает ход, пока владелец ещё ничего не написал в новый
    c.sendRun(worker.id, "Доделай: проверь страницу оплаты");
    await tick();
    reply(ws, say("Доделал: страница оплаты открывается, тариф на месте."));
    await endTurn(ws);
    const ns = sessions.at(-1)!;
    ok("отчёт исполнителя доходит до свежего разговора без реплики владельца, вместе с резюме пересменки", () => {
      assert.equal(next.status, "working");
      assert.notEqual(ns, js);
      const got = ns.prompts.at(-1) ?? "";
      assert.match(got, /Отчёт исполнителя/);
      assert.match(got, /Доделал: страница оплаты/);
      assert.match(got, /Продолжение после пересменки/);
    });
    ok("панель после пересменки показывает новый разговор, даже когда старый обновляется", () => {
      j.note("поздняя карточка прошлого разговора");
      assert.equal(c.list().find((r) => r.kind === "jarvis")?.id, next.id);
    });

    // Продолжение исполнителя сообщением — такой же шаг без владельца, как новый запуск
    c.morningPass("Сделай обход", () => undefined);
    await tick();
    const ms = sessions.at(-1)!;
    const morningMsg = await tools(ms).message_worker.handler({ runId: worker.id, text: "Сделай ещё одну правку" }, {});
    await endTurn(ms);
    ok("утренний обход не продолжает рабочую сессию сообщением", () => {
      assert.match(morningMsg.content[0].text, /Утренний обход не продолжает/);
      assert.equal(ws.prompts.at(-1), "Доделай: проверь страницу оплаты");
    });
    chainLimit = 1;
    const blocked = await tools(ns).message_worker.handler({ runId: worker.id, text: "Продолжай дальше сам" }, {});
    ok("лимит автоцепочки действует и на продолжение исполнителя", () => {
      assert.match(blocked.content[0].text, /лимит автоматической цепочки/);
      assert.equal(ws.prompts.at(-1), "Доделай: проверь страницу оплаты");
    });
    reply(ns, say("Предлагаю продолжить — жду твоего слова."));
    await endTurn(ns);
    c.sendJarvis("Да, продолжай");
    await tick();
    const passed = await tools(ns).message_worker.handler({ runId: worker.id, text: "Продолжай дальше сам" }, {});
    await tick();
    ok("после ответа владельца продолжение исполнителя снова проходит", () => {
      assert.match(passed.content[0].text, /Сообщение передано/);
      assert.equal(ws.prompts.at(-1), "Продолжай дальше сам");
    });

    // Перезапуск ядра: журналы запусков возвращаются в новое ядро
    const again = multiSdk();
    const c2 = new Control(deps(again.q));
    const saved = snap(worker);
    // прошлый разговор обновлён позже нового (поздняя карточка), но создан раньше
    // У разведчика другая задача. Оставить taskState исполнителя означало бы создать две копии одной редакции.
    c2.restoreAll([nextSnap, snap(j), saved, { ...saved, taskState: { ...saved.taskState, id: "inspect-task" }, view: { ...saved.view, id: "insp0001", taskId: "inspect-task", role: "inspect", sessionId: "w-9" } }]);
    c2.sendRun(worker.id, "Продолжай после перезапуска ядра");
    await tick();
    const rws = again.sessions.at(-1)!;
    c2.sendRun("insp0001", "Посмотри ещё раз");
    await tick();
    const ris = again.sessions.at(-1)!;
    const bash = await ris.options.canUseTool("Bash", { command: "git status" }, { signal: new AbortController().signal });
    ok("после перезапуска ядра исполнитель сохраняет рамки: субагенты только у исполнителя с правками, формат отчёта, разведка только читает", () => {
      assert.deepEqual([rws.options.disallowedTools, ris.options.disallowedTools], [undefined, ["Agent"]]);
      assert.match(rws.options.systemPrompt?.append ?? "", /агент-исполнитель/);
      assert.deepEqual([rws.options.resume, rws.options.maxTurns], ["w-1", 300]);
      assert.deepEqual(ris.options.tools, ["Read", "Glob", "Grep"]);
      assert.equal(bash.behavior, "deny");
    });
    ok("после перезапуска ядра текущим остаётся новый разговор, и резюме пересменки при нём", () => {
      assert.ok(snap(j).view.updatedAt > nextSnap.view.updatedAt);
      assert.equal(c2.jarvis().id, next.id);
      assert.match(c2.jarvis().carry.join("\n"), /Резюме: работа в Орионе сдана/);
      assert.equal(c2.jarvisBusy(), false);
    });

    for (const r of [...c.runs.values(), ...c2.runs.values()]) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Оборванный ход и ход, который Claude Code начал сам ----------
  // 22.11 запуск #/r/88826f5d: в 18:37:14 кончился лимит ходов, ядро отчиталось «оборван» и поставило «свободен»,
  // а в 18:38:40 Claude Code сам начал новый ход по уведомлению о фоновой задаче — запуск работал, числясь свободным.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-cut-"));
    const projs = [{ id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned" }] as any[];
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ autoChainLimit: 10 }), query: q, persist: false, reportGapMs: 0, resumePauseMs: 25,
    });
    const j = c.sendJarvis("Собери бриф заказа и проверь три страницы");
    await tick();
    const js = sessions[0]!;
    init(js, "j-1");
    const send = (role: string, task: string) => jarvisTools(js).dispatch_worker.handler({ project: "Orion", role, task }, {});
    await send("work", "Собери бриф нового заказа");
    await send("inspect", "Проверь страницу оплаты");
    await send("inspect", "Проверь страницу входа");
    reply(js, say("Отправил троих."));
    await endTurn(js);
    const a = [...c.runs.values()].find((r) => r.kind === "worker")!;
    const [sa, sb, sd] = [sessions[1]!, sessions[2]!, sessions[3]!];
    const card = (r: Run) => (j.items.find((x) => x.k === "delegation" && x.runId === r.id) as any).state;
    const notice = { type: "system", subtype: "task_notification", task_id: "t1", status: "stopped", output_file: "x", summary: 'Background command "Start vite dev server" was stopped after reaching its background time limit' };

    // Итог сдан, процесс жив — и сам начинает новый ход по уведомлению о фоновой задаче
    init(sa, "w-a");
    reply(sa, say("Итог: бриф собран, экран готов."));
    await endTurn(sa);
    const idleCard = card(a);
    sa.push(notice);
    reply(sa, use("tu-self"));
    await tick();
    const selfTurn = [a.status, a.isAlive, a.view().doing, card(a)];
    const busy = await jarvisTools(js).message_worker.handler({ runId: a.id, text: "Добавь ещё проверку формы" }, {});
    const fourth = await send("inspect", "Проверь страницу профиля");
    await tick();
    const e = [...c.runs.values()].filter((r) => r.kind === "worker")[3]!;
    ok("ход, который Claude Code начал сам после итога: запуск снова работает, а не числится свободным", () => {
      assert.equal(idleCard, "done");
      assert.deepEqual(selfTurn, ["working", true, "Read · a/b.ts", "running"]);
      assert.ok(a.items.some((x) => x.k === "note" && x.text === `Программа начала новый ход сама: ${notice.summary}`));
    });
    ok("запуск в самостоятельном ходе работает: поправка Джарвиса дописывается к этому ходу, четвёртый исполнитель стартует сразу — слотов нет", () => {
      assert.match(busy.content[0].text, /занят \(Read · a\/b\.ts\): сообщение дописано к идущему ходу/);
      assert.equal(sa.prompts.at(-1), "Добавь ещё проверку формы");
      assert.match(fourth.content[0].text, /^Агент-исполнитель запущен/);
      assert.deepEqual([e.status, sessions.length], ["working", 5]);
    });
    reply(sa, say("Dev-сервер остановлен по времени, перезапуск не нужен."));
    await endTurn(sa);
    const se = sessions[4]!;
    for (const [s, id] of [[sb, "w-b"], [sd, "w-d"], [se, "w-e"]] as const) {
      init(s, id);
      reply(s, say(`Итог ${id}: проверено.`));
      await endTurn(s);
    }
    // первый итог ушёл Джарвису сразу; всё, что закончило, пока он его разбирал, приходит после его хода одним сообщением
    const first = js.prompts.at(-1) ?? "";
    const beforeTurnEnd = js.prompts.length;
    reply(js, say("Бриф собран, остальные работают."));
    await endTurn(js);
    const batch = js.prompts.at(-1) ?? "";
    const times = (hay: string, needle: string) => hay.split(needle).length - 1;
    ok("итог самостоятельного хода доходит Джарвису один раз, отдельно от первого итога; запуск после него свободен", () => {
      assert.equal(sessions.length, 5);
      assert.deepEqual([beforeTurnEnd, js.prompts.length], [2, 3]);
      assert.deepEqual([times(first, "Итог: бриф собран"), times(first, "Dev-сервер остановлен по времени")], [1, 0]);
      assert.deepEqual([times(batch, "Итог: бриф собран"), times(batch, "Dev-сервер остановлен по времени"), times(first + batch, "оборван")], [0, 1, 0]);
      assert.match(batch, /Это отчёты 4 исполнителей/);
      assert.deepEqual([a.status, card(a)], ["idle", "done"]);
    });
    reply(js, say("Все четверо закончили."));
    await endTurn(js);

    // Первый обрыв по пределу шагов: ядро продолжает исполнителя с правками само, без хода Джарвиса
    c.sendRun(a.id, "Добавь проверки к экрану");
    await tick();
    const promptsBefore = js.prompts.length;
    reply(sa, use("tu-cut"), say("Пишу проверки: форма готова."));
    sa.push({ type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 150 });
    await tick();
    const atAuto = { status: a.status, alive: a.isAlive, closed: sa.closed, cut: a.turnCut, card: card(a), pause: [a.retryPending, a.resumePending], doing: a.view().doing, prompts: js.prompts.length, sessions: sessions.length, j: j.status };
    await new Promise((r) => setTimeout(r, 70));
    const sr = sessions.at(-1)!;
    const autoDel = j.items.find((x) => x.k === "delegation" && x.runId === a.id) as any;
    ok("предел шагов, первый обрыв: процесс снят, запуск «работает», Джарвис хода не получает — после паузы ядро продолжает ту же сессию само", () => {
      assert.equal(sa.prompts.at(-1), "Добавь проверки к экрану");
      assert.deepEqual([atAuto.status, atAuto.alive, atAuto.closed, atAuto.cut, atAuto.card], ["working", false, true, null, "running"]);
      assert.deepEqual([atAuto.pause, atAuto.doing], [[true, true], "пауза перед автопродолжением: предел шагов"]);
      assert.deepEqual([atAuto.prompts, atAuto.sessions, atAuto.j], [promptsBefore, 5, "idle"]);
      assert.notEqual(sr, sa);
      assert.deepEqual([sessions.length, sr.options.resume, sr.prompts.length, a.status, a.isAlive, a.retryPending], [6, "w-a", 1, "working", true, false]);
      // предел — из настройки владельца (по умолчанию 300), а не из числа в итоге хода
      assert.equal(sr.prompts[0], resumePrompt(300));
      assert.match(sr.prompts[0]!, /^Это продолжение от ядра Jarvis, а не новое поручение: прошлый ход дошёл до предела шагов \(300\)\. .*ради отчёта не останавливайся\.$/);
      // владелец видит это в ленте запуска и на карточке делегирования; обычной заметки «остановлено» нет
      assert.ok(a.items.some((x) => x.k === "note" && x.tone === "amber" && /^Предел шагов \(300\)\. Через 0 с ядро продолжит исполнителя само, без хода ведущего \(1-й раз подряд из 3\)\.$/.test(x.text)));
      assert.ok(!a.items.some((x) => x.k === "note" && x.text.startsWith("Остановлено: исчерпан лимит ходов")));
      assert.deepEqual([autoDel.state, autoDel.summary], ["running", "предел шагов — ядро продолжило само (1-й раз подряд)"]);
      // реплика ядра в ленте запуска как сообщение человека не рисуется
      assert.ok(!a.items.some((x) => x.k === "user" && x.text.includes("продолжение от ядра")));
    });

    // Второй обрыв — на одном и том же вызове по кругу: ядро не продолжает, а просит короткий отчёт без инструментов,
    // и только потом отчёт «оборван» с причиной уходит Джарвису; то, что снятый процесс пришлёт после, запуск не трогает
    init(sr, "w-a");
    for (let k = 0; k < 25; k++) reply(sr, use(`tu-loop${k}`));
    reply(sr, say("Пишу проверки: форма готова, дальше отправка."));
    sr.push({ type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 150 });
    await tick();
    const atWrap = { status: a.status, alive: a.isAlive, closed: sr.closed, pause: [a.wrapPending, a.resumePending], doing: a.view().doing, prompts: js.prompts.length, card: card(a) };
    await new Promise((r) => setTimeout(r, 70));
    const sw = sessions.at(-1)!;
    init(sw, "w-a");
    const gateWrap = await sw.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status" } }, "x", { signal: new AbortController().signal });
    const askWrap = await sw.options.canUseTool("Bash", { command: "git status" }, { signal: new AbortController().signal });
    reply(sw, say("Сделано: форма. Осталось: отправка. Шёл по кругу на чтении b.ts."));
    await endTurn(sw);
    const cutPrompt = js.prompts.at(-1) ?? "";
    const atCut = { status: a.status, alive: a.isAlive, closed: sw.closed, card: card(a), items: a.items.length, prompts: js.prompts.length, pause: a.retryPending };
    reply(js, say("Исполнитель оборвался на пределе шагов."));
    await endTurn(js);
    sw.push(notice);
    reply(sw, use("tu-ghost"), say("Продолжаю после уведомления о фоновой задаче."));
    await endTurn(sw);
    ok("зацикливание на пределе шагов: ядро не продолжает, а через паузу просит отчёт без инструментов — Джарвис хода пока не получает", () => {
      assert.deepEqual([atWrap.status, atWrap.alive, atWrap.closed, atWrap.pause, atWrap.prompts, atWrap.card], ["working", false, true, [true, false], promptsBefore, "running"]);
      assert.equal(atWrap.doing, "пауза перед отчётом: остановлен на пределе шагов");
      const loopWhy = "похоже на зацикливание — из последних 25 действий 24 повторяют прежнее с тем же результатом и без новых правок (чаще всего Read, 25 раз)";
      assert.ok(a.items.some((x) => x.k === "note" && x.text.startsWith(`Предел шагов (300): ${loopWhy}. Ядро попросит исполнителя коротко отчитаться`)));
      assert.deepEqual([sessions.length, sw.options.resume], [7, "w-a"]);
      assert.equal(sw.prompts[0], wrapPrompt(loopWhy));
      assert.match(sw.prompts[0]!, /Инструменты в этом ходе закрыты — не вызывай их\. Одним сообщением напиши отчёт: что сделано/);
    });
    ok("ход-отчёт: любой вызов инструмента — отказ и в перехвате, и в запросе разрешения, без карточки владельцу", () => {
      assert.deepEqual([gateWrap.hookSpecificOutput.permissionDecision, gateWrap.hookSpecificOutput.permissionDecisionReason], ["deny", WRAP_DENY]);
      assert.deepEqual([askWrap.behavior, (askWrap as any).message], ["deny", WRAP_DENY]);
      assert.ok(!a.items.some((x) => x.k === "permission" && x.state === "open"));
    });
    ok("после хода-отчёта процесс снят, запуск свободен, Джарвису ушёл отчёт «оборван» с причиной остановки и текстом исполнителя", () => {
      assert.deepEqual([atCut.status, atCut.alive, atCut.closed, atCut.card, atCut.pause], ["idle", false, true, "error", false]);
      assert.deepEqual([atCut.prompts, sessions.length], [promptsBefore + 1, 7]);
      assert.match(cutPrompt, /статус: оборван, не закончил\]\nХод оборвался \(исчерпан лимит ходов; похоже на зацикливание — из последних 25 действий/);
      assert.match(cutPrompt, /Сделано: форма\. Осталось: отправка\./);
      // зацикливание: ведущему не «продолжить можно», а «сначала разберись в причине»
      assert.match(cutPrompt, /Ядро остановило его намеренно: не пиши «продолжай» без новой вводной/);
      assert.ok(!cutPrompt.includes("продолжить можно через message_worker"));
      assert.ok(cutPrompt.startsWith(`(Исполнитель #/r/${a.id} (Orion, «${a.title}») дошёл до предела шагов, ядро продолжило его само (1-й раз подряд).`), cutPrompt.slice(0, 200));
      assert.ok(a.items.some((x) => x.k === "note" && x.text === "Ход-отчёт после остановки на пределе шагов закончен; отчёт уходит ведущему со статусом «оборван»"));
    });
    ok("события снятого процесса после обрыва запуск не трогают: ни статуса, ни ленты, ни второго отчёта Джарвису", () => {
      assert.deepEqual([a.status, a.isAlive, a.view().doing, card(a)], ["idle", false, null, "error"]);
      assert.equal(a.items.length, atCut.items);
      assert.ok(!a.items.some((x) => x.id === "tu-ghost"));
      assert.deepEqual([js.prompts.length, j.status], [atCut.prompts, "idle"]);
    });

    // Сообщение исполнителю после обрыва: новый процесс той же сессии, а не второй ход поверх снятого
    c.sendJarvis("Продолжи его");
    await tick();
    const resumed = await jarvisTools(js).message_worker.handler({ runId: a.id, text: "Продолжай с отправки формы" }, {});
    await tick();
    const sa2 = sessions.at(-1)!;
    reply(sw, use("tu-late"));
    await tick();
    ok("сообщение исполнителю после обрыва поднимает сессию через resume; хвост снятого процесса в новый ход не попадает", () => {
      assert.match(resumed.content[0].text, /Сообщение передано/);
      assert.notEqual(sa2, sw);
      assert.deepEqual([sessions.length, sa2.options.resume, sa2.prompts.at(-1)], [8, "w-a", "Продолжай с отправки формы"]);
      assert.ok(!sw.prompts.includes("Продолжай с отправки формы"));
      assert.deepEqual([a.status, a.isAlive, a.view().doing, card(a)], ["working", true, null, "running"]);
      assert.ok(!a.items.some((x) => x.id === "tu-late"));
    });

    for (const r of c.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Рамка исполнителя, поправка занятому исполнителю, подсказка у лимита ходов ----------
  // Неделя 18–24.11: 8 из 65 сообщений Джарвиса исполнителю кончились отказом «занят», 21 ход оборвался на лимите ходов,
  // около 1170 правок файлов шли через оболочку. Сообщение владельца из панели занятому запуску при этом доходило.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-steer-"));
    const projs = [{ id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned" }] as any[];
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ autoChainLimit: 2 }), query: q, persist: false, reportGapMs: 0, retryPauseMs: 60,
    });
    c.sendJarvis("Собери три страницы");
    await tick();
    const js = sessions[0]!;
    init(js, "j-1");
    const send = (role: string, task: string) => jarvisTools(js).dispatch_worker.handler({ project: "Orion", role, task }, {});
    await send("work", "Собери страницу оплаты");
    await send("work", "Собери страницу входа");
    await send("inspect", "Проверь страницу профиля");
    const [a, b, d] = [...c.runs.values()].filter((r) => r.kind === "worker") as [Run, Run, Run];
    const [sa, sb, sd] = [sessions[1]!, sessions[2]!, sessions[3]!];
    const msg = async (r: Run, t: string) => {
      const out = (await jarvisTools(js).message_worker.handler({ runId: r.id, text: t }, {})).content[0].text as string;
      await tick();
      return out;
    };
    const append = (s: FakeSession) => String(s.options.systemPrompt?.append ?? "");

    ok("рамка исполнителя с правками: Edit после Read, коммит и отчёт по фазам, одна полная проверка, ожидание фоновой команды, уборка", () => {
      for (const re of [/правь инструментом Edit .* после Read/, /sed -i, heredoc/, /коммит в рабочую ветку и строка отчёта на каждую фазу/, /Полная проверка проекта — один раз, перед коммитом/, /Monitor\), без циклов sleep/, /останови свой dev-сервер и убери свои временные файлы/])
        assert.match(WORKER_RULES, re);
      // каждая строка читается в каждом запуске: рамка остаётся короткой
      assert.ok(WORKER_RULES.trim().split("\n").length <= 6 && WORKER_RULES.length < 1100, String(WORKER_RULES.length));
      assert.ok(append(sa).includes(WORKER_RULES) && append(sb).includes(WORKER_RULES));
      // разведке правила правок, коммитов и фоновых команд не идут: у неё только чтение
      assert.ok(append(sd).includes("Ты агент-исполнитель") && !append(sd).includes("Как вести работу"));
    });

    // Исполнитель занят инструментом: сообщение дописывается к идущему ходу, новый процесс не поднимается
    init(sa, "w-a");
    reply(sa, use("tu-1"));
    await tick();
    const busy = await msg(a, "Поправка: кнопку оплаты сделай зелёной");
    ok("message_worker занятому исполнителю: сообщение уходит в идущий ход, как сообщение владельца из панели, а не отказ «занят»", () => {
      assert.match(busy, /занят \(Read · a\/b\.ts\): сообщение дописано к идущему ходу, он увидит его после текущего шага — не раньше/);
      assert.deepEqual([sa.prompts.at(-1), sessions.length, a.status, a.isAlive], ["Поправка: кнопку оплаты сделай зелёной", 4, "working", true]);
      assert.ok(a.items.some((x) => x.k === "user" && x.text === "Поправка: кнопку оплаты сделай зелёной"));
    });

    // Исполнитель стоит на карточке: сообщение дописано, карточка открыта, статус прежний, ответ говорит об этом
    init(sb, "w-b");
    const perm = sb.options.canUseTool("Bash", { command: "git push" }, { signal: new AbortController().signal });
    await tick();
    const waitText = await msg(b, "Не публикуй: сначала покажи дифф");
    const bCard = b.items.find((x) => x.k === "permission") as any;
    const atWait = [b.status, b.view().pending, bCard.state, sb.prompts.at(-1)];
    ok("message_worker исполнителю на карточке: сообщение дописано, но карточка открыта и запуск по-прежнему ждёт клика", () => {
      assert.match(waitText, /ждёт клика владельца \(разрешение: Выполнить команду · публикация наружу \(git push\)/);
      assert.match(waitText, /увидит он его только после решения владельца по карточке: карточку оно не закрывает и не обходит/);
      assert.deepEqual(atWait, ["waiting", 1, "open", "Не публикуй: сначала покажи дифф"]);
    });
    c.decide(b.id, bCard.id, { kind: "permission", allow: false });
    const denied = await perm;
    ok("карточка после сообщения решается кликом владельца, как раньше", () => assert.deepEqual([denied.behavior, b.status], ["deny", "working"]));

    // Пауза перед повтором после 529: процесса нет, сообщение начинает новый ход сразу и повтор от ядра отменяет
    sa.push({ type: "assistant", error: "server_error", message: { id: `fe${++fakeMsg.id}`, model: "<synthetic>", content: [say("API Error: 529 Overloaded")] } });
    sa.push({ type: "result", subtype: "success", is_error: true, api_error_status: 529, result: "API Error: 529 Overloaded", terminal_reason: "api_error", duration_ms: 10, num_turns: 1 });
    await tick();
    const atPause = [a.status, a.isAlive, a.retryPending];
    const paused = await msg(a, "Продолжай с кнопки оплаты");
    await new Promise((r) => setTimeout(r, 130));
    const sa2 = sessions.at(-1)!;
    ok("message_worker во время паузы повтора: пауза снята, сообщение поднимает сессию через resume, второго хода от ядра нет, непрочитанная поправка едет с ним", () => {
      assert.deepEqual(atPause, ["working", false, true]);
      assert.match(paused, /стоял на паузе перед повтором после сбоя сервера модели: пауза снята, сообщение начало новый ход сейчас/);
      assert.deepEqual([sessions.length, sa2.options.resume, sa2.prompts.length, a.status, a.isAlive, a.retryPending], [5, "w-a", 1, "working", true, false]);
      // Поправка ушла прошлому процессу, но ход оборвался до следующего ответа модели
      assert.match(sa2.prompts[0]!, /дописанное к прошлому ходу[^]*Поправка: кнопку оплаты сделай зелёной\)\n\nПродолжай с кнопки оплаты$/);
    });

    // Глубина автоцепочки: поправка из хода разбора делает исполнителя частью этой цепочки, а закрытая цепочка отказывает и занятому
    reply(js, say("Отправил троих."));
    await endTurn(js);
    init(sd, "w-d");
    reply(sd, say("Итог: профиль проверен."));
    await endTurn(sd);
    const review1 = js.prompts.at(-1) ?? "";
    const inReview = await msg(a, "Учти: в профиле нашлась та же кнопка");
    reply(js, say("Принял профиль."));
    await endTurn(js);
    init(sa2, "w-a");
    reply(sa2, say("Итог: оплата собрана."));
    await endTurn(sa2);
    const review2 = js.prompts.at(-1) ?? "";
    const sbBefore = sb.prompts.length;
    const closed = await msg(b, "Ещё поправка по входу");
    ok("поправка из хода разбора считается в автоцепочке: отчёт этого исполнителя разбирается на шаг глубже", () => {
      assert.match(review1, /Итог: профиль проверен/);
      assert.ok(!/Лимит автоцепочки исчерпан/.test(review1));
      assert.match(inReview, /сообщение дописано к идущему ходу/);
      assert.equal(sa2.prompts.at(-1), "Учти: в профиле нашлась та же кнопка");
      assert.match(review2, /Итог: оплата собрана/);
      assert.match(review2, /Лимит автоцепочки исчерпан/);
    });
    ok("исчерпанный лимит автоцепочки: message_worker отказывает и занятому исполнителю, сообщение ему не уходит", () => {
      assert.equal(b.status, "working");
      assert.match(closed, /Достигнут лимит автоматической цепочки/);
      assert.equal(sb.prompts.length, sbBefore);
    });
    reply(js, say("Оплата готова."));
    await endTurn(js);

    // Подсказка у лимита ходов: перехват после инструмента, один раз за ход, счёт — по репликам модели
    const hook = (s: FakeSession) => s.options.hooks.PostToolUse[0].hooks[0]({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: {}, tool_response: "ok", tool_use_id: "x" }, "x", { signal: new AbortController().signal });
    // same — один и тот же вызов (зацикливание); иначе каждый шаг читает свой файл (работа продвигается)
    const steps = (s: FakeSession, count: number, same = true) => {
      for (let i = 0; i < count; i++) {
        const id = `tu-h${++fakeMsg.id}`;
        reply(s, same ? use(id) : { type: "tool_use", id, name: "Read", input: { file_path: `C:\\a\\f${fakeMsg.id}.ts` } });
      }
    };
    const hintNotes = (r: Run) => r.items.filter((x) => x.k === "note" && /ядро подсказало исполнителю/.test(x.text)).length;
    ok("порог подсказки: за пятую часть предела до конца, но не меньше чем за пять шагов; пределы ролей — от настройки владельца", () => {
      assert.deepEqual([300, 70, 50, 150, 10].map(turnHintAt), [240, 56, 40, 120, 5]);
      assert.deepEqual([roleTurns("work", 300), roleTurns("plan", 300), roleTurns("inspect", 300), roleTurns(null, 300)], [300, 70, 50, 300]);
      assert.deepEqual([roleTurns("work", 150), roleTurns("plan", 150), roleTurns("inspect", 150)], [150, 35, 25]);
      assert.equal(DEFAULT_SETTINGS.workerTurns, 300);
      assert.deepEqual([100, 300, 1000, 99, 1001, 250.5, "300", null].map(validWorkerTurns), [true, true, true, false, false, false, false, false]);
    });
    // b уже сделал ход с карточкой без реплик модели: счёт начинается с нуля. Шаги — один вызов по кругу: на пределе ядро
    // его не продолжит, и подсказка прежняя — довести и отчитаться
    steps(sb, 239);
    // та же реплика двумя событиями (текст и инструмент одного ответа) — один ход
    sb.push({ type: "assistant", message: { id: `fm${fakeMsg.id}`, content: [say("Читаю дальше.")] } });
    // реплика субагента в лимит основного разговора не входит
    sb.push({ type: "assistant", parent_tool_use_id: "tu-sub", message: { id: "sub-1", content: [say("Субагент ищет.")] } });
    await tick();
    const early = await hook(sb);
    steps(sb, 1);
    await tick();
    const hint = await hook(sb);
    const again = await hook(sb);
    const notesInTurn = hintNotes(b);
    ok("за 60 шагов до предела исполнитель, которого ядро не продолжит (шаги по кругу), получает подсказку довести работу до коммита и отчёта — один раз за ход", () => {
      assert.deepEqual(early, {});
      assert.equal(hint.hookSpecificOutput.hookEventName, "PostToolUse");
      assert.match(hint.hookSpecificOutput.additionalContext, /^Ядро Jarvis: в этом ходе сделано 240 шагов из 300, после 300-го ход оборвётся без итога\. Новую фазу не начинай\./);
      assert.match(hint.hookSpecificOutput.additionalContext, /сохрани сделанное коммитом в рабочую ветку .* дай итоговый отчёт/);
      assert.deepEqual([again, notesInTurn], [{}, 1]);
    });
    reply(sb, say("Итог: вход собран."));
    await endTurn(sb);
    c.sendRun(b.id, "Теперь добавь проверку пароля");
    await tick();
    steps(sb, 1, false);
    await tick();
    const fresh = await hook(sb);
    steps(sb, 239, false);
    await tick();
    const second = await hook(sb);
    ok("счёт шагов начинается заново с каждым ходом; работа продвигается — подсказка не останавливает её, а просит точку коммитом: на пределе ядро продолжит само", () => {
      assert.deepEqual(fresh, {});
      assert.match(second.hookSpecificOutput.additionalContext, /^Ядро Jarvis: в этом ходе сделано 240 шагов из 300\. Это не сигнал заканчивать: после 300-го шага ядро само продолжит тебя в этой же сессии\./);
      assert.match(second.hookSpecificOutput.additionalContext, /Итоговый отчёт — только когда задача закончена или упёрлась в решение владельца\.$/);
      assert.ok(!/Новую фазу не начинай|дай итоговый отчёт: что готово/.test(second.hookSpecificOutput.additionalContext));
      assert.ok(b.items.some((x) => x.k === "note" && x.text === "Сделано 240 шагов из 300: ядро подсказало исполнителю сохранить точку коммитом и работать дальше — на пределе оно продолжит его само"));
      assert.equal(hintNotes(b), 2);
    });
    // разведка: предел 50, порог 40, коммитить ей нечего; ядро её на пределе не продолжает
    c.sendRun(d.id, "Проверь ещё страницу оплаты");
    await tick();
    steps(sd, 40, false);
    await tick();
    const readOnly = await hook(sd);
    ok("разведке подсказка говорит закончить изучение и дать отчёт, без коммита; у Джарвиса такого перехвата нет", () => {
      assert.match(readOnly.hookSpecificOutput.additionalContext, /сделано 40 шагов из 50.* Заканчивай изучение и дай итоговый отчёт/);
      assert.ok(!/коммит/.test(readOnly.hookSpecificOutput.additionalContext));
      assert.equal(js.options.hooks?.PostToolUse, undefined);
    });

    ok("правила ведущего — там, где их источник: бриф и поправка — в описаниях инструментов, в заметке панели — стык инструментов (в основную ветку вливает один исполнитель), списка инструментов в ней нет", () => {
      const tools = jarvisTools(js);
      assert.match(tools.dispatch_worker.inputSchema.shape.task.description, /что уже найдено \(файлы, строки, причина\) и что исключено/);
      assert.match(tools.message_worker.description, /Занятому исполнителю сообщение дописывается к идущему ходу/);
      assert.match(append(js), /В одном проекте в основную ветку вливает один исполнитель: .*общие документы проекта \(PROJECT\.md, журнал, CHANGELOG\) не правь/);
      assert.doesNotMatch(append(js), /\n- mcp__jarvis__/);
      // делегирование — порогом и причиной, а не запретом читать
      assert.match(append(js), /Файл-два и пару поисков в проекте читай сам; глубокий разбор кода, логов или бага отдавай исполнителю/);
    });
    ok("сигналы ресурсов с первого хода: в рамке исполнителя — предел шагов и что ядро сделает на пределе (работе — продолжит, разведке — нет); в заметке ведущего и обхода — их пределы; заметка остаётся короткой", () => {
      assert.match(append(sa), /Предел хода — 300 шагов[^\n]*на пределе ядро Jarvis само продолжит тебя в этой же сессии[^\n]*За 60 шагов до предела/);
      assert.match(append(sd), /Предел хода — 50 шагов[^\n]*потолок расхода на чтение: на пределе ядро ход не продолжит[^\n]*За 10 шагов до предела/);
      assert.match(budgetText(300, "work"), /^Предел хода — 300 шагов[^\n]*На пределе ядро ход не продолжит, а попросит короткий отчёт без инструментов/);
      assert.equal(js.options.maxTurns, LEAD_TURNS);
      assert.match(append(js), new RegExp(`Твой ход — до ${LEAD_TURNS} шагов`));
      const morning: string = (c as any).jarvisSystemNote(true);
      assert.match(morning, new RegExp(`На обход — до ${MORNING_TURNS} шагов[^\\n]*Оборванный обход не засчитывается`));
      assert.doesNotMatch(morning, /AskUserQuestion|Твой ход — до/);
      // каждая строка заметки читается на каждом ходе ведущего: до правки 10.12 она была 15 тыс. знаков
      assert.ok(append(js).length < 6000 && morning.length < 6000, `${append(js).length} / ${morning.length}`);
      // прошедшее время — в сообщениях ядра, где оно известно; меньше минуты не пишется
      assert.deepEqual([0, 59e3, 60e3, 47 * 60e3, 125 * 60e3].map(elapsedText), ["", "", "1 мин", "47 мин", "2 ч 5 мин"]);
      assert.match(turnHintText(240, 300, "goOn", "47 мин"), /^Ядро Jarvis: в этом ходе сделано 240 шагов из 300 \(запуск идёт 47 мин\)\. Это не сигнал заканчивать/);
      assert.match(resumePrompt(300, "2 ч 5 мин"), /дошёл до предела шагов \(300\), запуск идёт 2 ч 5 мин\. /);
      assert.equal(resumePrompt(300, ""), resumePrompt(300));
    });
    ok("правила разработки ядра и десктопа не грузятся ведущему (claudeMdExcludes), а исполнителю, который правит Jarvis, настройка не идёт: ему эти правила нужны", () => {
      assert.deepEqual(js.options.settings, { claudeMdExcludes: LEAD_MD_EXCLUDES });
      // абсолютные пути через «/»: по ним Claude Code сверяет файл; свои правила ведущего (agent/CLAUDE.md) в списке нет
      assert.equal(LEAD_MD_EXCLUDES.length, 2);
      assert.ok(LEAD_MD_EXCLUDES.every((p) => path.isAbsolute(p) && !p.includes("\\")));
      assert.ok(LEAD_MD_EXCLUDES[0]!.endsWith("/CLAUDE.md") && !LEAD_MD_EXCLUDES[0]!.endsWith("/agent/CLAUDE.md"));
      assert.ok(LEAD_MD_EXCLUDES[1]!.endsWith("/agent/.claude/rules/desktop.md"));
      assert.ok(!LEAD_MD_EXCLUDES.some((p) => /\/\.claude\/CLAUDE\.md$/.test(p)), "глобальные правила владельца не исключаются без его слова");
      for (const s of [sa, sd]) assert.equal(s.options.settings, undefined);
    });
    ok("правила «Жду» живут в описании инструмента tasks: посмотреть список перед добавлением, спорный исход — с вариантами", () => {
      const d: string = jarvisTools(js).tasks.description;
      assert.match(d, /Перед add в «Жду» посмотри list: пункт по той же теме обновляй через replace, а не добавляй второй, устаревший снимай через drop/);
      assert.match(d, /исход не сводится к «сделано \/ не сделано»[^.]*клади с questions/);
      assert.match(jarvisTools(js).refresh_pages.description, /В долгом разговоре индекс в контексте — снимок его начала/);
    });

    // Утренний обход по расписанию: страницы пересобирает код до старта обхода, сбой сборки обход не отменяет
    {
      const m = multiSdk();
      const seen: string[] = [];
      let fail = false;
      const mc = new Control({
        emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", onRateLimit: () => undefined,
        buildPages: async () => {
          seen.push(`страницы при ${m.sessions.length} сессиях`);
          if (fail) throw new Error("диск недоступен");
          return "";
        },
        settings: () => fakeSettings(), query: m.q, persist: false, reportGapMs: 0,
      });
      const quiet = console.error;
      console.error = () => undefined;
      await mc.morningStart(MORNING_PROMPT, () => undefined);
      await tick();
      fail = true;
      await mc.morningStart(MORNING_PROMPT, () => undefined);
      await tick();
      console.error = quiet;
      ok("утренний обход: ядро пересобирает страницы до старта обхода (индекс в контексте свежий, модель на это шаг не тратит); сборка упала — обход идёт; задача обхода и заметка говорят о запуске с правками одно", () => {
        assert.deepEqual(seen, ["страницы при 0 сессиях", "страницы при 1 сессиях"]);
        assert.equal(m.sessions.length, 2);
        assert.deepEqual(m.sessions[0]!.options.settings, { claudeMdExcludes: LEAD_MD_EXCLUDES });
        assert.doesNotMatch(MORNING_PROMPT, /пересобери страницы/);
        assert.match(MORNING_PROMPT, /ядро положит его мне карточкой/);
        assert.match((mc as any).jarvisSystemNote(true), /запуск с правками ядро положит владельцу карточкой/);
      });
      for (const r of mc.runs.values()) r.stop();
    }

    for (const r of c.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Признак зацикливания: калибровка по транскриптам недели 29.11–05.12 ----------
  {
    const bash = (command: string, out: string, ok = true, description = "шаг") => ({ sig: actSig("Bash", { command, description }), ok, out });
    const edit = (file: string, n: number) => ({ sig: actSig("Edit", { file_path: file, old_string: `a${n}`, new_string: `b${n}` }), ok: true, out: "ok", edit: true });
    const read = (file: string, out: string) => ({ sig: actSig("Read", { file_path: file }), ok: true, out });
    const times = <T,>(n: number, f: (i: number) => T[]) => Array.from({ length: n }, (_, i) => f(i)).flat();
    const distinct = (n: number, fails = 0) => times(n, (i) => [{ sig: actSig("Read", { file_path: `f${i}.ts` }), ok: i >= fails, out: `файл ${i}` }]);
    ok("признак зацикливания: круги рецензента с правками между повторами и продвигающаяся работа — не цикл", () => {
      // приёмка #/r/942b9885: «правка → npm run check → npm run build» — 16 разных из 40, но правки между повторами разные
      assert.equal(loopSign(times(14, (i) => [edit("src/a.ts", i), bash("npm run check", "ядро: 821 проверок прошли"), bash("npm run build", "built")])), null);
      // «Read того же файла → правка → тест», даже с тем же выводом чтения и теста
      assert.equal(loopSign(times(14, (i) => [read("src/a.ts", "export const a = 1"), edit("src/a.ts", i), bash("npm test", "1 failing")])), null);
      // одна и та же команда, вывод меняется (опрос печати с ходом прогресса)
      assert.equal(loopSign(times(30, (i) => [bash("kit status", `печать ${i * 3} %`)])), null);
      // как у реального хода: 40 разных вызовов, 9 ошибок (максимум недели — 9 из 30); мало действий — судить не по чему
      assert.equal(loopSign(distinct(40, 9)), null);
      assert.equal(loopSign(times(19, () => [bash("npm test", "Error: boom", false)])), null);
      // смотрит только окно последних действий: старый круг до продвижения не считается
      assert.equal(loopSign([...times(40, () => [bash("npm test", "Error: boom", false)]), ...distinct(LOOP_WINDOW)]), null);
    });
    ok("признак зацикливания: одна упавшая команда с тем же выводом без правок и «sleep N» с разными N без правок — цикл", () => {
      assert.match(loopSign(times(25, () => [bash("npm test", "Error: Cannot find module 'x'", false)])) ?? "", /^из последних 25 действий 24 повторяют прежнее с тем же результатом и без новых правок \(чаще всего Bash, 25 раз\)$/);
      // настоящий цикл рецензента: ожидание с меняющимся sleep и тот же статус — подпись одна, результат тот же
      assert.match(loopSign(times(15, (i) => [bash(`sleep ${10 + i}`, "", true, `жду ${10 + i} с`), bash("kit status", "занят")])) ?? "", /^из последних 30 действий 28 повторяют прежнее/);
      // подпись: число в sleep/timeout, описание и таймаут вызова не в счёт; другая команда — другая подпись
      assert.equal(actSig("Bash", { command: "sleep 30", description: "a", timeout: 5000 }), actSig("Bash", { command: "sleep 45" }));
      assert.equal(actSig("Bash", { command: "timeout 900 uv run pytest" }), actSig("Bash", { command: "timeout 600 uv run pytest" }));
      assert.notEqual(actSig("Bash", { command: "npm test -- a" }), actSig("Bash", { command: "npm test -- b" }));
      assert.equal(RESUME_MAX, 3);
    });
    ok("тексты подсказки по виду: разведка и план — отчёт; работа без продолжения — довести и отчитаться; работа с продолжением — точка и дальше", () => {
      assert.match(turnHintText(240, 300, "read"), /Заканчивай изучение и дай итоговый отчёт/);
      assert.match(turnHintText(240, 300, "work"), /Новую фазу не начинай/);
      assert.match(turnHintText(240, 300, "goOn"), /Это не сигнал заканчивать/);
      assert.ok(!/итоговый отчёт: что готово/.test(turnHintText(240, 300, "goOn")));
    });
  }

  // ---------- Автопродолжение после предела шагов: кому, сколько раз подряд, просьба об отчёте; пороги лимитов ----------
  // Неделя 18–24.11: 21 ход исполнителей оборвался на лимите ходов. Неделя 29.11–05.12: автопродолжение ни разу не
  // сработало — подсказка «дай отчёт» останавливала ход сама, а глубина автоцепочки 2 закрывала его исполнителям из ходов разбора.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-resume-"));
    const projs = [{ id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned" }] as any[];
    const { sessions, q } = multiSdk();
    let fable: number | null = null;
    let weekly: number | null = null;
    let over: Record<string, unknown> = { autoChainLimit: 3 };
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings(over), modelLimitPct: () => fable, weeklyLimitPct: () => weekly, query: q, persist: false, reportGapMs: 0, resumePauseMs: 20, retryPauseMs: 20,
    });
    const pause = () => new Promise((r) => setTimeout(r, 70));
    const cutTurn = async (s: FakeSession) => {
      s.push({ type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 150 });
      await tick();
    };
    const digest = async (s: FakeSession) => {
      reply(s, say("Принял."));
      await endTurn(s);
    };
    const workers = () => [...c.runs.values()].filter((r) => r.kind === "worker");
    const j = c.sendJarvis("Собери страницы");
    await tick();
    const js = sessions[0]!;
    init(js, "j-1");
    const send = async (role: string, task: string, extra: Record<string, unknown> = {}) => (await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role, task, ...extra }, {})).content[0].text as string;
    await send("work", "Собери страницу оплаты");
    await send("plan", "Спланируй страницу входа");
    await send("inspect", "Проверь страницу профиля");
    await digest(js);
    const [a, p, i] = workers() as [Run, Run, Run];
    const [sa, sp, si] = [sessions[1]!, sessions[2]!, sessions[3]!];

    // План и разведка: предел у них — потолок расхода на чтение, ядро их не продолжает, но просит короткий отчёт без
    // инструментов. Исполнитель не написал ни строки (так было у Gemini, #/r/0fd8d09d) — отчёт несёт сводку ядра по ленте.
    init(sp, "w-p");
    reply(sp, say("Читаю код входа."));
    await cutTurn(sp);
    const planPause = [p.status, p.wrapPending, p.resumePending, js.prompts.length];
    await pause();
    const sp2 = sessions.at(-1)!;
    init(sp2, "w-p");
    reply(sp2, say("План: вход через код из письма. Не дочитал модуль сессий."));
    await endTurn(sp2);
    const planCut = { status: p.status, pause: p.retryPending, prompt: js.prompts.at(-1) ?? "", wrap: sp2.prompts[0] ?? "" };
    await digest(js);
    init(si, "w-i");
    reply(si, use("t-i1"), say("Смотрю профиль."));
    await cutTurn(si);
    await pause();
    const si2 = sessions.at(-1)!;
    init(si2, "w-i");
    await endTurn(si2);
    const inspectCut = { status: i.status, pause: i.retryPending, prompt: js.prompts.at(-1) ?? "" };
    await digest(js);
    ok("план и разведка на пределе: ядро не продолжает, а просит отчёт без инструментов — Джарвису уходит «оборван» с причиной и текстом", () => {
      assert.deepEqual(planPause.slice(0, 3), ["working", true, false]);
      assert.match(planCut.wrap, /^Сообщение ядра Jarvis, а не новое поручение: ход остановлен на пределе шагов, дальше ядро тебя не продолжает \(разведка, план и приёмка только читают/);
      assert.deepEqual([planCut.status, planCut.pause, inspectCut.status, inspectCut.pause], ["idle", false, "idle", false]);
      assert.match(planCut.prompt, /роль: план · статус: оборван, не закончил\]\nХод оборвался \(исчерпан лимит ходов; разведка, план и приёмка только читают/);
      assert.match(planCut.prompt, /План: вход через код из письма/);
      // остановка по роли — не зацикливание: продолжать можно обычным сообщением
      assert.match(planCut.prompt, /Задача не закончена: продолжить можно через message_worker/);
      assert.ok(!planCut.prompt.includes("Ядро остановило его намеренно"));
      assert.match(inspectCut.prompt, /роль: разведка · статус: оборван, не закончил/);
      assert.equal(sessions.length, 6);
    });
    ok("оборванный исполнитель без единой реплики: в отчёте сводка ядра по ленте, а не пустота", () => {
      assert.match(inspectCut.prompt, /Исполнитель не написал ни строки отчёта\. Сводка ядра по ленте: шагов 1, файлы не менялись\./);
      assert.match(inspectCut.prompt, /Последние шаги:\n- Read · /);
    });

    // До RESUME_MAX подряд: обрыв → продолжение → перегрузка сервера → повтор → обрыв → продолжение → обрыв → продолжение →
    // обрыв. Повтор после 529 счёт не сбрасывает; на четвёртом обрыве ядро просит отчёт, и Джарвис получает «оборван».
    init(sa, "w-a");
    reply(sa, use("t-1"));
    const before1 = js.prompts.length;
    await cutTurn(sa);
    await pause();
    const s2 = sessions.at(-1)!;
    init(s2, "w-a");
    s2.push({ type: "assistant", error: "server_error", message: { id: `fe${++fakeMsg.id}`, model: "<synthetic>", content: [say("API Error: 529 Overloaded")] } });
    s2.push({ type: "result", subtype: "success", is_error: true, api_error_status: 529, result: "API Error: 529 Overloaded", terminal_reason: "api_error", duration_ms: 10, num_turns: 1 });
    await tick();
    const atRetry = [a.retryPending, a.resumePending];
    await pause();
    const resumedPrompts: string[] = [s2.prompts[0] ?? ""];
    let last = sessions.at(-1)!;
    const retryPrompt = last.prompts[0] ?? "";
    for (let k = 0; k < 2; k++) {
      init(last, "w-a");
      reply(last, use(`t-r${k}`), say("Собираю форму оплаты."));
      await cutTurn(last);
      await pause();
      last = sessions.at(-1)!;
      resumedPrompts.push(last.prompts[0] ?? "");
    }
    const quietJarvis = js.prompts.length;
    const streakNotes = a.items.filter((x) => x.k === "note" && /^Предел шагов \(300\)\. Через 0 с ядро продолжит исполнителя само/.test(x.text)).map((x) => (x as any).text.match(/\((\d)-й раз подряд/)?.[1]);
    init(last, "w-a");
    reply(last, use("t-r9"), say("Форма почти готова."));
    await cutTurn(last);
    await pause();
    const sWrap = sessions.at(-1)!;
    init(sWrap, "w-a");
    reply(sWrap, say("Сделано: форма оплаты. Осталось: проверка суммы."));
    await endTurn(sWrap);
    ok("ядро продолжает продвигающегося исполнителя до трёх раз подряд без хода Джарвиса; повтор после перегрузки сервера счёт не сбрасывает", () => {
      assert.deepEqual(atRetry, [true, false]);
      assert.match(retryPrompt, /^Это повтор от ядра Jarvis/);
      assert.deepEqual(resumedPrompts, [resumePrompt(300), resumePrompt(300), resumePrompt(300)]);
      assert.deepEqual(streakNotes, ["1", "2", "3"]);
      assert.equal(quietJarvis, before1);
    });
    ok("четвёртый обрыв подряд: потолок — ядро просит отчёт, и Джарвису уходит «оборван» с причиной «продолжило 3 раза подряд»", () => {
      assert.match(sWrap.prompts[0] ?? "", /дальше ядро тебя не продолжает \(ядро уже продолжило его 3 раза подряд без твоего слова\)/);
      assert.deepEqual([a.status, a.isAlive, a.retryPending], ["idle", false, false]);
      assert.equal(js.prompts.length, before1 + 1);
      assert.match(js.prompts.at(-1) ?? "", /роль: работа · статус: оборван, не закончил\]\nХод оборвался \(исчерпан лимит ходов; ядро уже продолжило его 3 раза подряд/);
      assert.match(js.prompts.at(-1) ?? "", /Осталось: проверка суммы/);
    });

    // Глубина автоцепочки продолжение больше не держит: исполнитель, которого Джарвис продолжил из хода разбора (глубина 2
    // при лимите 3), на следующем пределе продолжается ядром — хода Джарвиса это не добавляет
    const fromDigest = (await jarvisTools(js).message_worker.handler({ runId: a.id, text: "Продолжай с формы оплаты" }, {})).content[0].text as string;
    await tick();
    await digest(js);
    const s4 = sessions.at(-1)!;
    init(s4, "w-a");
    reply(s4, say("Продолжаю форму."));
    const beforeDeep = js.prompts.length;
    await cutTurn(s4);
    const deep = { status: a.status, pause: a.resumePending, prompts: js.prompts.length };
    await pause();
    const s4b = sessions.at(-1)!;
    ok("глубина автоцепочки автопродолжение не держит: на глубине у лимита ядро всё равно продолжает, Джарвис хода не получает", () => {
      assert.match(fromDigest, /Сообщение принято|Сообщение передано/);
      assert.deepEqual([deep.status, deep.pause, deep.prompts], ["working", true, beforeDeep]);
      assert.equal(s4b.prompts[0], resumePrompt(300));
    });
    // Порог недельного лимита: продолжение на Claude — новый полный ход, его нет; просьба об отчёте идёт
    // Порог пришёл во время паузы перед продолжением: решение сверяется заново, вместо продолжения — ход-отчёт,
    // и строки «ядро продолжило само» у ведущего нет (обратный случай — продолжение выше, где строка есть)
    init(s4b, "w-a");
    reply(s4b, use("t-w"), say("Продолжаю форму."));
    await cutTurn(s4b);
    const weeklyCut = { pause: [a.wrapPending, a.resumePending] };
    weekly = 90;
    await pause();
    const s4c = sessions.at(-1)!;
    init(s4c, "w-a");
    reply(s4c, say("Сделано: форма. Осталось: отправка."));
    await endTurn(s4c);
    weekly = null;
    ok("недельный лимит дошёл до порога за паузу: ядро не продолжает, а просит отчёт; строки «продолжило само» ведущему нет, Джарвису уходит «оборван» с этой причиной", () => {
      assert.deepEqual(weeklyCut.pause, [false, true]);
      assert.ok(!(js.prompts.at(-1) ?? "").includes("2-й раз подряд"));
      assert.ok((js.prompts.at(-1) ?? "").includes("1-й раз подряд"));
      assert.match(s4c.prompts[0] ?? "", /недельный лимит 90 % не ниже порога защиты/);
      assert.match(js.prompts.at(-1) ?? "", /статус: оборван, не закончил\]\nХод оборвался \(исчерпан лимит ходов; недельный лимит 90 %/);
    });
    await digest(js);

    // Слово владельца обнуляет и глубину, и счёт: следующий обрыв снова продолжается. Сообщение Джарвиса во время паузы её снимает.
    c.sendRun(a.id, "Доделай форму оплаты");
    await tick();
    const s5 = sessions.at(-1)!;
    init(s5, "w-a");
    reply(s5, use("t-5"));
    await cutTurn(s5);
    const again = [a.status, a.retryPending, a.resumePending];
    const onPause = (await jarvisTools(js).message_worker.handler({ runId: a.id, text: "Сначала почини кнопку" }, {})).content[0].text as string;
    await tick();
    const s6 = sessions.at(-1)!;
    await pause();
    ok("после слова владельца обрыв снова продолжается; сообщение Джарвиса во время паузы снимает её и само начинает ход", () => {
      assert.deepEqual(again, ["working", true, true]);
      assert.match(onPause, /стоял на паузе перед автопродолжением после лимита ходов: пауза снята, вместо продолжения от ядра новый ход начало твоё сообщение/);
      assert.deepEqual([sessions.length, s6.options.resume, s6.prompts, a.retryPending], [16, "w-a", ["Сначала почини кнопку"], false]);
    });

    // Остановка во время паузы: продолжения нет
    init(s6, "w-a");
    reply(s6, use("t-6"));
    await cutTurn(s6);
    const beforeStop = [a.status, a.resumePending];
    c.stopRun(a.id);
    await pause();
    ok("остановка во время паузы автопродолжение отменяет: запуск остановлен, нового процесса нет", () => {
      assert.deepEqual(beforeStop, ["working", true]);
      assert.deepEqual([a.status, a.retryPending, sessions.length], ["stopped", false, 16]);
    });

    // Ручная сессия владельца: ведущего нет — отчёт сразу, без нового вызова модели. Лимит автоцепочки 0 (владелец
    // выключил самостоятельные шаги): ядро не продолжает, но отчёт просит. Лимит 1 продолжению больше не мешает.
    const manual = c.startWorker({ projectId: "doc:orion", task: "Поправь шапку сайта", model: "claude-haiku-5-5", mode: "auto" });
    await tick();
    const sm = sessions.at(-1)!;
    init(sm, "w-m");
    reply(sm, say("Правлю шапку."));
    await cutTurn(sm);
    const manualCut = [manual.status, manual.retryPending];
    over = { autoChainLimit: 1 };
    c.sendJarvis("Собери ещё страницу корзины");
    await tick();
    await send("work", "Собери страницу корзины");
    await digest(js);
    const b = workers().at(-1)!;
    const sb = sessions.at(-1)!;
    init(sb, "w-b");
    reply(sb, say("Собираю корзину."));
    await cutTurn(sb);
    const atOne = [b.status, b.resumePending];
    await pause();
    const sb2 = sessions.at(-1)!;
    init(sb2, "w-b");
    reply(sb2, say("Собираю корзину дальше."));
    over = { autoChainLimit: 0 };
    await cutTurn(sb2);
    const atZero = [b.status, b.wrapPending, b.resumePending];
    await pause();
    const sb3 = sessions.at(-1)!;
    init(sb3, "w-b");
    reply(sb3, say("Сделано: корзина. Осталось: купоны."));
    await endTurn(sb3);
    const zeroPrompt = js.prompts.at(-1) ?? "";
    over = { autoChainLimit: 3 };
    await digest(js);
    ok("ручная сессия владельца: после предела отчёт сразу, без вызова модели; лимит автоцепочки 1 продолжению не мешает, 0 — только отчёт", () => {
      assert.deepEqual(manualCut, ["idle", false]);
      assert.ok(manual.items.some((x) => x.k === "note" && x.text === "Остановлено: исчерпан лимит ходов"));
      assert.deepEqual(atOne, ["working", true]);
      assert.equal(sb2.prompts[0], resumePrompt(300));
      assert.deepEqual(atZero, ["working", true, false]);
      assert.match(sb3.prompts[0] ?? "", /автоцепочка выключена \(лимит 0\): ядро само не продолжает/);
      assert.deepEqual([b.status, b.retryPending], ["idle", false]);
      assert.match(zeroPrompt, /статус: оборван, не закончил\]\nХод оборвался \(исчерпан лимит ходов; автоцепочка выключена/);
    });

    // Порог лимита Fable: запуск на Fable, который начинает сам Джарвис, выше порога ложится карточкой
    over = { autoChainLimit: 3 };
    const proposals = () => j.items.filter((x) => x.k === "proposal") as any[];
    c.sendJarvis("Нужна архитектура корзины");
    await tick();
    fable = 90;
    const count0 = workers().length;
    const held = await send("work", "Спроектируй корзину", { model: "fable" });
    const heldFull = await send("work", "Спроектируй оплату", { model: "claude-fable-5-2" });
    const onOpus = await send("work", "Спроектируй вход", { model: "claude-opus-5-5" });
    const count1 = workers().length;
    over = { autoChainLimit: 3, topGuardPct: 95 };
    const ownBelow = await send("work", "Спроектируй профиль", { model: "fable" });
    fable = 96;
    const ownAbove = await send("work", "Спроектируй поиск", { model: "fable" });
    fable = null;
    over = { autoChainLimit: 3 };
    const unknown = await send("work", "Спроектируй каталог", { model: "fable" });
    fable = 99;
    const byOwner = c.startWorker({ projectId: "doc:orion", task: "Разбери архитектуру сам", model: "claude-fable-5-2", mode: "auto" });
    ok("свой лимит старшей модели выше порога: её запуск от Джарвиса — карточка со словами про рабочую модель; рабочая модель, неизмеренный лимит и ручной запуск владельца не задеты", () => {
      for (const t of [held, heldFull]) assert.match(t, /^Лимит Fable 90 %, можно запустить на рабочей модели \([^)]+\)\. Положил карточку предложения владельцу/);
      assert.match(onOpus, /^Агент-исполнитель (запущен|поставлен в очередь)/);
      assert.equal(count1, count0 + 1);
      assert.deepEqual(proposals().slice(0, 2).map((x) => [x.why.replace(/ \([^)]+\)\.$/, "."), x.model, x.state]), [["Лимит Fable 90 %, можно запустить на рабочей модели.", "fable", "open"], ["Лимит Fable 90 %, можно запустить на рабочей модели.", "claude-fable-5-2", "open"]]);
      // свой порог владельца: 90 % ниже 95, 96 % — выше
      assert.match(ownBelow, /^Агент-исполнитель (запущен|поставлен в очередь)/);
      assert.match(ownAbove, /^Лимит Fable 96 %, можно запустить на рабочей модели/);
      // замера нет — ограничения нет: неизвестное не блокирует
      assert.match(unknown, /^Агент-исполнитель (запущен|поставлен в очередь)/);
      assert.equal(byOwner.model, "claude-fable-5-2");
    });
    await digest(js);

    // Исполнитель на Fable при лимите выше порога после обрыва сам не продолжается
    for (const r of workers()) if (r !== byOwner) r.stop();
    await tick();
    fable = null;
    c.sendJarvis("Запусти архитектора");
    await tick();
    await send("work", "Спроектируй склад", { model: "fable" });
    await digest(js);
    const f = workers().at(-1)!;
    const sf = sessions.at(-1)!;
    init(sf, "w-f");
    reply(sf, say("Проектирую склад."));
    fable = 97;
    await cutTurn(sf);
    const fableCut = [f.model, f.status, f.retryPending];
    await digest(js);
    ok("исполнитель на Fable при лимите выше порога после лимита ходов сам не продолжается", () => assert.deepEqual(fableCut, ["fable", "idle", false]));

    const now = Date.now();
    ok("нынешний процент лимита модели: свежий замер — число, замер до сброса окна и отсутствие замера — «не измерен»", () => {
      // имя лимита — из реестра движка, без регистра
      assert.equal(modelPct([{ name: "Fable", pct: 91, at: now, source: "usage", resetsAt: now + 3 * 86400e3 }], "fable"), 91);
      assert.equal(modelPct([{ name: "Fable", pct: 91, at: now - 8 * 86400e3, source: "usage", resetsAt: now + 3 * 86400e3 }], "Fable"), null);
      assert.equal(modelPct([{ name: "Opus", pct: 91, at: now, source: "usage", resetsAt: null }], "Fable"), null);
      assert.equal(modelPct([], "Fable"), null);
      // имя с сервера длиннее имени реестра — всё равно его лимит
      assert.equal(modelPct([{ name: "Fable 5.2 weekly", pct: 64, at: now, source: "usage", resetsAt: null }], "Fable"), 64);
      assert.deepEqual([50, 100, 49, 101, Number.NaN, "85", null].map(validGuardPct), [true, true, false, false, false, false, false]);
    });

    for (const r of c.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Субагенты исполнителя с правками и ssh только на чтение у исполнителя ----------
  // Проба 2026-11-24 (Agent SDK 0.3.327, Haiku): перехват PreToolUse приходит и на вызовы внутри субагента (agent_id),
  // «спросить» из него доходит до canUseTool с agentID; Claude Code запускает субагента в фоне, и ход кончается раньше него.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-sub-"));
    const projs = [{ id: "doc:site", name: "Site", path: dir, kind: "documents", status: "pinned" }] as any[];
    const { sessions, q } = multiSdk();
    let auto = true;
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ normal: { autoApprove: auto, servers: false, projectDeletes: false }, autoChainLimit: 5 }), query: q, persist: false, reportGapMs: 0,
    });
    const opts = () => ({ signal: new AbortController().signal });
    const j = c.sendJarvis("Собери страницу и обнови базу знаний");
    await tick();
    const js = sessions[0]!;
    init(js, "j-1");
    const send = (role: string, task: string) => jarvisTools(js).dispatch_worker.handler({ project: "Site", role, task }, {});
    await send("work", "Собери страницу и обнови базу знаний");
    await send("plan", "Спланируй раздел");
    await send("inspect", "Проверь раздел");
    reply(js, say("Отправил троих."));
    await endTurn(js);
    const [w] = [...c.runs.values()].filter((r) => r.kind === "worker") as [Run];
    const [sw, sp, si] = [sessions[1]!, sessions[2]!, sessions[3]!];
    ok("субагенты проекта: инструмент Agent открыт только исполнителю с правками; плану, разведке и Джарвису — нет", () => {
      assert.equal(sw.options.disallowedTools, undefined);
      assert.deepEqual([sp.options.disallowedTools, si.options.disallowedTools, si.options.tools], [["Agent"], ["Agent"], ["Read", "Glob", "Grep"]]);
      assert.ok(Array.isArray(js.options.tools) && !js.options.tools.includes("Agent") && !js.options.tools.includes("Task"));
    });

    // ssh только на чтение: перехват по-прежнему отправляет команду на решение ядра, ядро пропускает её без карточки и пишет в журнал
    init(sw, "w-1");
    const gate = sw.options.hooks.PreToolUse[0].hooks[0];
    const hook = (tool_name: string, tool_input: Record<string, unknown>, extra: Record<string, unknown> = {}) => gate({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "t", ...extra }, "t", opts());
    const decision = (o: any) => o.hookSpecificOutput?.permissionDecision ?? null;
    const perms = () => w.items.filter((x) => x.k === "permission") as any[];
    const READ = "ssh srv 'docker logs --tail 20 app 2>&1 | grep -ci error; systemctl is-active app'";
    const readHook = await hook("Bash", { command: READ });
    const readRes = await sw.options.canUseTool("Bash", { command: READ }, opts());
    const readLog = w.items.findLast((x) => x.k === "auto") as any;
    const cardsAfterRead = perms().length;
    const writeP = sw.options.canUseTool("Bash", { command: "ssh srv 'systemctl restart app'" }, opts());
    await tick();
    const writeCard = perms().at(-1);
    const psP = sw.options.canUseTool("PowerShell", { command: "ssh srv uptime" }, opts());
    await tick();
    const psCard = perms().at(-1);
    auto = false;
    const offP = sw.options.canUseTool("Bash", { command: READ }, opts());
    await tick();
    const offCard = perms().at(-1);
    auto = true;
    // Плану ssh без карточки не идёт: планировщиков запускает и утренний обход, без владельца
    const planP = sp.options.canUseTool("Bash", { command: READ }, opts());
    await tick();
    const planRun = [...c.runs.values()].filter((r) => r.kind === "worker")[1]!;
    const planSsh = planRun.items.findLast((x) => x.k === "permission") as any;
    c.decide(planRun.id, planSsh.id, { kind: "permission", allow: false });
    await planP;
    ok("ssh только на чтение у исполнителя: без карточки и со строкой в журнале; запись, PowerShell, выключенное автоодобрение и роль «план» — карточка (у исполнителя с правками — с кнопкой «действия на серверах до конца запуска», у плана — без)", () => {
      assert.deepEqual([planRun.role, planSsh.title, planSsh.runGrant], ["plan", `Выполнить команду · ${SSH_RULE}`, undefined]);
      assert.equal(decision(readHook), "ask");
      assert.deepEqual([readRes.behavior, cardsAfterRead], ["allow", 0]);
      assert.deepEqual([readLog.command, readLog.label, readLog.grant], [READ, "ssh, только чтение · srv: docker, grep, systemctl", undefined]);
      assert.equal(new Set([writeCard.id, psCard.id, offCard.id]).size, 3);
      for (const x of [writeCard, psCard, offCard]) assert.deepEqual([x.title, x.state, x.runGrant, x.runGrantWhat], [`Выполнить команду · ${SSH_RULE}`, "open", ["серверы"], "действия на серверах (ssh, scp, rsync)"]);
    });
    for (const x of [writeCard, psCard, offCard]) c.decide(w.id, x.id, { kind: "permission", allow: false });
    await Promise.all([writeP, psP, offP]);

    // Шаги субагента в ленте: его инструменты видны с пометкой, текст и счётчик контекста основного разговора он не трогает
    const sub = { parent_tool_use_id: "ag1" };
    reply(sw, { type: "tool_use", id: "ag1", name: "Agent", input: { description: "Обнови базу знаний", prompt: "go", subagent_type: "knowledge-curator" } });
    sw.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "ag1", content: [{ type: "text", text: "Async agent launched successfully. (internal metadata)" }] }] } });
    sw.push({ type: "stream_event", ...sub, event: { type: "message_start", message: { id: "sm1" } } });
    sw.push({ type: "stream_event", ...sub, event: { type: "content_block_start", index: 0, content_block: { type: "text" } } });
    sw.push({ type: "stream_event", ...sub, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Читаю заметки" } } });
    sw.push({ type: "assistant", ...sub, message: { id: "sm1", content: [say("Читаю заметки субагентом"), { type: "tool_use", id: "st1", name: "Bash", input: { command: "git log -3" } }], usage: { input_tokens: 9, cache_read_input_tokens: 90000, output_tokens: 11 } } });
    sw.push({ type: "user", ...sub, message: { content: [{ type: "tool_result", tool_use_id: "st1", content: "abc1234 итог" }] } });
    await tick();
    const steps = () => (w.items.filter((x) => x.k === "tool") as any[]).map((x) => [x.name, x.target, x.status]);
    const stepsMid = steps();
    // Правила ядра внутри субагента те же: перехват отправляет на карточку, решение ядра приходит с номером субагента
    const subPush = await hook("Bash", { command: "git push origin main" }, { agent_id: "a1", agent_type: "knowledge-curator" });
    const subVault = await hook("Read", { file_path: path.join(paths.data, "vault.json") }, { agent_id: "a1", agent_type: "knowledge-curator" });
    const subFree = await hook("Bash", { command: "git status" }, { agent_id: "a1", agent_type: "knowledge-curator" });
    const subSsh = await hook("Bash", { command: READ }, { agent_id: "a1", agent_type: "knowledge-curator" });
    const mainPush = await hook("Bash", { command: "git push origin main" });
    const subUse = sw.options.canUseTool("Bash", { command: "git push origin main" }, { ...opts(), agentID: "a1" });
    await tick();
    const subCard = perms().at(-1);
    c.decide(w.id, subCard.id, { kind: "permission", allow: false });
    const subRes = await subUse;
    ok("субагент исполнителя: его шаги видны в ленте с пометкой, текст в ленту и отчёт не идёт, контекст основного разговора не подменяется", () => {
      assert.deepEqual(stepsMid, [["Agent", "Обнови базу знаний", "ok"], ["Bash", "субагент · git log -3", "ok"]]);
      assert.ok(!w.items.some((x) => x.k === "text"));
      // Вывод запуска считает итог хода (checks/turns.ts): реплика субагента его посреди хода не меняет
      assert.deepEqual([w.ctx, w.output], [0, 0]);
      assert.equal(w.status, "working");
    });
    ok("субагент исполнителя: жёсткий список и правила ядра действуют и внутри него — то, что у исполнителя ждёт клика, субагенту закрыто отказом", () => {
      // у исполнителя те же вызовы ждут клика; субагенту — отказ с просьбой вернуть действие исполнителю
      assert.deepEqual([decision(subPush), decision(subVault), decision(subSsh), decision(subFree), decision(mainPush)], ["deny", "deny", "deny", null, "ask"]);
      assert.match(subPush.hookSpecificOutput.permissionDecisionReason, /^Внутри субагента это действие закрыто \(публикация наружу \(git push\)\)\. Верни его исполнителю/);
      // если вызов субагента всё же дошёл до решения ядра — это обычная карточка в ленте того же запуска
      assert.deepEqual([subCard.title, subRes.behavior], ["Выполнить команду · публикация наружу (git push)", "deny"]);
    });

    // Подсказка у лимита ходов: вызов изнутри субагента её не расходует
    const post = sw.options.hooks.PostToolUse[0].hooks[0];
    const after = (extra: Record<string, unknown> = {}) => post({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {}, tool_response: "", tool_use_id: "t", ...extra }, "t", opts());
    for (let k = 0; k < 240; k++) reply(sw, use(`h${k}`));
    await tick();
    const hintSub = await after({ agent_id: "a1", agent_type: "knowledge-curator" });
    const hintMain = await after();
    ok("подсказка у лимита ходов достаётся основному разговору: вызов инструмента внутри субагента её не расходует", () => {
      assert.deepEqual(hintSub, {});
      assert.match(hintMain.hookSpecificOutput?.additionalContext ?? "", /в этом ходе сделано 24\d шагов из 300/);
    });

    // Ход кончился раньше субагента: отчёт помечен, субагент продолжает — запуск снова работает, итог приходит вторым отчётом
    reply(sw, say("Страница собрана. Субагент ещё обновляет базу знаний."));
    await endTurn(sw);
    const firstReport = js.prompts.at(-1) ?? "";
    const afterFirst = w.status;
    reply(js, say("Жду субагента."));
    await endTurn(js);
    sw.push({ type: "assistant", ...sub, message: { id: "sm2", content: [say("Пишу заметку"), { type: "tool_use", id: "st2", name: "Read", input: { file_path: "C:\\a\\b.ts" } }] } });
    await tick();
    const bg = { status: w.status, alive: w.isAlive, card: (j.items.find((x) => x.k === "delegation" && x.runId === w.id) as any).state };
    reply(sw, say("Субагент закончил: база знаний обновлена."));
    await endTurn(sw);
    const secondReport = js.prompts.at(-1) ?? "";
    reply(js, say("Принял."));
    await endTurn(js);
    ok("субагент в фоне пережил ход: первый отчёт помечен как промежуточный, запуск снова работает, итог приходит вторым отчётом", () => {
      assert.equal(afterFirst, "idle");
      assert.match(firstReport, /Страница собрана\. Субагент ещё обновляет базу знаний\.\n\[Конец текста исполнителя · метка [0-9a-f]{12}\]\n\n\[Ядро Jarvis: в этом ходе исполнитель запускал субагента в фоне\. Если итога субагента в отчёте нет — он придёт отдельным отчётом/);
      assert.deepEqual([bg.status, bg.alive, bg.card], ["working", true, "running"]);
      assert.ok(w.items.some((x) => x.k === "note" && x.text === "Субагент ещё работает после итога хода: запуск снова числится работающим, итог придёт следующим ходом"));
      assert.ok(!w.items.some((x) => x.k === "note" && x.text.startsWith("Программа начала новый ход сама")));
      assert.match(secondReport, /Субагент закончил: база знаний обновлена\./);
      assert.ok(!secondReport.includes("запускал субагента в фоне"));
      assert.ok(!secondReport.includes("Пишу заметку") && !firstReport.includes("Читаю заметки"));
      assert.deepEqual([w.status, steps().at(-1)], ["idle", ["Read", "субагент · a/b.ts", "run"]]);
    });

    for (const r of c.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Ход кончился при живой фоновой команде ----------
  // 25–26.11 UI-Library (#/r/d3964695, edf136c6, 05605c8d дважды): исполнитель пускал `pnpm check` (30–40 минут) в фон
  // и заканчивал ход словами «жду результат»; ядро отдавало это Джарвису отчётом done, Джарвис тратил ход разбора на
  // «дождись». Признак — уровень `background_tasks_changed` (проба 2026-11-26, Claude Code 2.1.327): по концу команды
  // набор пустеет, и Claude Code сам начинает ход, итог которого и есть отчёт.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-bg-"));
    const projs = [{ id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned" }] as any[];
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ autoChainLimit: 10 }), query: q, persist: false, reportGapMs: 0,
    });
    const j = c.sendJarvis("Доведи страницу каталога и прогони проверки");
    await tick();
    const js = sessions[0]!;
    init(js, "j-1");
    await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role: "work", task: "Доведи страницу каталога" }, {});
    reply(js, say("Отправил исполнителя."));
    await endTurn(js);
    const a = [...c.runs.values()].find((r) => r.kind === "worker")!;
    const sa = sessions[1]!;
    // Короток только тот таймер, который шаг проверяет: иначе на занятой машине первым срабатывает соседний
    const timers = (bgWaitMs = 60_000, bgGraceMs = 60_000) => Object.assign((a as any).deps, { bgWaitMs, bgGraceMs });
    timers();
    const card = () => (j.items.find((x) => x.k === "delegation" && x.runId === a.id) as any).state;
    const bgSet = (...tasks: Record<string, unknown>[]) => sa.push({ type: "system", subtype: "background_tasks_changed", tasks, session_id: "w-a" });
    const CHECK = { task_id: "b1", task_type: "local_bash", description: "pnpm check" };
    const notes = () => (a.items.filter((x) => x.k === "note") as any[]).map((x) => x.text as string);
    const digestJ = async () => {
      reply(js, say("Принял."));
      await endTurn(js);
    };

    // Итог хода при живой фоновой команде: отчёта нет, запуск работает и ждёт
    init(sa, "w-a");
    reply(sa, use("tu-1"));
    bgSet(CHECK);
    reply(sa, say("Каталог готов. Запустил pnpm check в фоне, жду результат."));
    await endTurn(sa);
    const held = { status: a.status, alive: a.isAlive, bg: a.bgWaiting, doing: a.view().doing, card: card(), prompts: js.prompts.length };
    // Команда кончилась: пустой набор приходит раньше реплики нового хода — ядро ждёт её, а не отдаёт отчёт
    sa.push({ type: "system", subtype: "task_notification", task_id: "b1", status: "completed", output_file: "x", summary: 'Background command "pnpm check" completed (exit code 0)' });
    bgSet();
    await tick();
    const quiet = { status: a.status, doing: a.view().doing, prompts: js.prompts.length };
    sa.push({ type: "system", subtype: "init", session_id: "w-a", apiKeySource: "none" });
    reply(sa, say("pnpm check зелёный: 248 тестов прошли."));
    await tick();
    const second = { status: a.status, bg: a.bgWaiting };
    const byNotice = async (runId: string) => {
      sa.push({ type: "result", subtype: "success", duration_ms: 10, num_turns: 1, origin: { kind: "task-notification", producer: "session-task", runId } });
      await tick();
    };
    await byNotice("b1");
    const report = js.prompts.at(-1) ?? "";
    ok("ход кончился при живой фоновой команде: отчёта Джарвису нет, запуск работает и не засыпает", () => {
      assert.deepEqual(held, { status: "working", alive: true, bg: "pnpm check", doing: "ждёт фоновую команду · pnpm check", card: "running", prompts: 1 });
      assert.ok(notes().some((t) => t.startsWith("Ход кончился, а фоновая команда ещё идёт (pnpm check): запуск ждёт её конца и числится работающим")));
      assert.deepEqual(quiet, { status: "working", doing: "фоновая команда закончилась · ждёт хода программы", prompts: 1 });
    });
    ok("конец фоновой команды и второй ход: итог второго хода уходит Джарвису одним отчётом вместе с текстом первого, по порядку", () => {
      assert.deepEqual(second, { status: "working", bg: null });
      assert.ok(notes().includes('Программа продолжила ход сама: Background command "pnpm check" completed (exit code 0)'));
      assert.equal(js.prompts.length, 2);
      assert.match(report, /статус: Нужна проверка\]\n\[Начало текста исполнителя · метка [0-9a-f]{12}\. [^\n]*\]\nКаталог готов\. Запустил pnpm check в фоне, жду результат\.\n\npnpm check зелёный: 248 тестов прошли\./);
      assert.deepEqual([a.status, card()], ["idle", "done"]);
    });
    await digestJ();

    // Команда и Monitor над ней (так было во всех трёх запусках): два уведомления, два хода — в итоге первого набор уже пуст
    c.sendRun(a.id, "Проверь ещё раз");
    await tick();
    bgSet({ ...CHECK, task_id: "c1", run_id: "rc1" }, { task_id: "m1", run_id: "rm1", task_type: "local_bash", description: "ждёт EXIT в check.log" });
    reply(sa, say("Проверка и монитор в фоне."));
    await endTurn(sa);
    sa.push({ type: "system", subtype: "task_notification", task_id: "c1", run_id: "rc1", status: "completed", output_file: "x", summary: "pnpm check completed" });
    bgSet({ task_id: "m1", run_id: "rm1", task_type: "local_bash", description: "ждёт EXIT в check.log" });
    // как на пробе: второе уведомление пришло после начала хода по первому, но до его первой реплики
    sa.push({ type: "system", subtype: "task_notification", task_id: "m1", run_id: "rm1", status: "completed", output_file: "x", summary: "Monitor completed" });
    bgSet();
    reply(sa, say("pnpm check кончился."));
    await byNotice("rc1");
    const twoMid = { status: a.status, prompts: js.prompts.length, doing: a.view().doing };
    reply(sa, say("Монитор подтвердил: EXIT=0."));
    await byNotice("rm1");
    const twoReport = js.prompts.at(-1) ?? "";
    ok("два уведомления подряд (команда и Monitor): итог первого хода при пустом наборе не уходит, отчёт один и со всеми текстами", () => {
      assert.deepEqual(twoMid, { status: "working", prompts: 2, doing: "фоновая команда закончилась · ждёт хода программы" });
      assert.equal(js.prompts.length, 3);
      assert.match(twoReport, /Проверка и монитор в фоне\.\n\npnpm check кончился\.\n\nМонитор подтвердил: EXIT=0\./);
      assert.equal(a.status, "idle");
    });
    await digestJ();

    // Потолок ожидания: нового хода нет — обычный отчёт с пометкой, процесс уснёт по простою как раньше
    timers(400);
    c.sendRun(a.id, "Собери прод-сборку");
    await tick();
    bgSet({ ...CHECK, task_id: "b2", description: "pnpm build" });
    reply(sa, say("Сборка идёт в фоне."));
    await endTurn(sa);
    const limitHeld = [a.status, js.prompts.length];
    await until(() => js.prompts.length > 3);
    const limitReport = js.prompts.at(-1) ?? "";
    ok("потолок ожидания фоновой команды: запуск не висит «работает» вечно — отчёт уходит как есть, с пометкой ядра", () => {
      assert.deepEqual(limitHeld, ["working", 3]);
      assert.deepEqual([a.status, a.bgWaiting, js.prompts.length], ["idle", null, 4]);
      assert.match(limitReport, /Сборка идёт в фоне\.\n\[Конец текста исполнителя · метка [0-9a-f]{12}\]\n\n\[Ядро Jarvis: ход исполнителя кончился, когда у него шла фоновая команда \(pnpm build\)\. За 1 мин программа нового хода по ней не начала/);
      assert.match(limitReport, /процесс исполнителя закроется, и команда кончится вместе с ним/);
      assert.ok(notes().some((t) => t.startsWith("Фоновая команда (pnpm build) идёт дольше 1 мин, а нового хода нет")));
    });
    await digestJ();

    // Команда кончилась, а Claude Code нового хода не начал: после запаса — отчёт с пометкой
    timers(undefined, 30);
    c.sendRun(a.id, "Прогони линтер");
    await tick();
    reply(sa, say("Линтер в фоне."));
    await endTurn(sa);
    const quietHeld = a.status;
    bgSet();
    await until(() => js.prompts.length > 4);
    const quietReport = js.prompts.at(-1) ?? "";
    ok("фоновая команда кончилась, а нового хода нет: после запаса отчёт уходит с пометкой «итога команды может не быть»", () => {
      assert.equal(quietHeld, "working");
      assert.deepEqual([a.status, js.prompts.length], ["idle", 5]);
      assert.match(quietReport, /Линтер в фоне\.\n\[Конец текста исполнителя · метка [0-9a-f]{12}\]\n\n\[Ядро Jarvis: фоновая команда исполнителя \(pnpm build\) закончилась, но программа нового хода по ней не начала/);
    });
    await digestJ();

    // Поправка Джарвиса ждущему: сообщение сразу начинает новый ход, ответ инструмента говорит это словами
    timers(400);
    c.sendRun(a.id, "Обнови превью");
    await tick();
    bgSet(CHECK);
    reply(sa, say("Превью обновлено, проверка в фоне."));
    await endTurn(sa);
    const msg = await jarvisTools(js).message_worker.handler({ runId: a.id, text: "Добавь ещё сортировку" }, {});
    await tick();
    const afterMsg = { status: a.status, bg: a.bgWaiting, prompt: sa.prompts.at(-1) };
    await new Promise((r) => setTimeout(r, 500));
    const noLimit = js.prompts.length;
    bgSet();
    reply(sa, say("Сортировка добавлена, проверка зелёная."));
    await endTurn(sa);
    const msgReport = js.prompts.at(-1) ?? "";
    ok("message_worker исполнителю, который ждёт фоновую команду: новый ход начинается сейчас, потолок снят, отчёт один и с обоими текстами", () => {
      assert.match(msg.content[0].text, /закончил ход и ждал свою фоновую команду \(pnpm check\): твоё сообщение начало новый ход сейчас/);
      assert.deepEqual(afterMsg, { status: "working", bg: null, prompt: "Добавь ещё сортировку" });
      assert.equal(noLimit, 5);
      assert.equal(js.prompts.length, 6);
      assert.match(msgReport, /Превью обновлено, проверка в фоне\.\n\nСортировка добавлена, проверка зелёная\./);
      assert.ok(!msgReport.includes("[Ядро Jarvis: фоновая") && !msgReport.includes("[Ядро Jarvis: ход исполнителя кончился"));
    });
    await digestJ();

    // Остановка ждущего: потолок не сработает, отчёта нет
    c.sendRun(a.id, "Пересобери иконки");
    await tick();
    bgSet(CHECK);
    reply(sa, say("Иконки собираются в фоне."));
    await endTurn(sa);
    c.stopRun(a.id);
    await new Promise((r) => setTimeout(r, 500));
    ok("остановка запуска, который ждёт фоновую команду: ожидание снято, потолок не срабатывает, отчёта Джарвису нет", () => {
      assert.deepEqual([a.status, a.bgWaiting, js.prompts.length], ["stopped", null, 6]);
      assert.ok(!notes().some((t) => t.startsWith("Фоновая команда (pnpm check) идёт дольше")));
    });

    // Без удержания: служебная задача Claude Code и ручная сессия владельца кончают ход как раньше
    c.sendRun(a.id, "Последняя правка");
    await tick();
    const sa2 = sessions.at(-1)!;
    init(sa2, "w-a");
    sa2.push({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "x1", task_type: "local_bash", description: "watch", ambient: true }, { task_id: "x2", task_type: "local_bash", description: "из субагента", parent_task_id: "a9" }], session_id: "w-a" });
    reply(sa2, say("Готово."));
    await endTurn(sa2);
    const ambient = [a.status, js.prompts.length];
    const own = c.startWorker({ projectId: "doc:orion", task: "Подними dev-сервер", model: "claude-opus-5-5", mode: "auto" });
    await tick();
    const so = sessions.at(-1)!;
    init(so, "w-o");
    so.push({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "d1", task_type: "local_bash", description: "pnpm dev" }], session_id: "w-o" });
    reply(so, say("Dev-сервер поднят на 5173."));
    await endTurn(so);
    ok("ходы без фоновой команды не меняются: служебная задача, команда субагента и ручная сессия владельца кончают ход сразу", () => {
      assert.deepEqual(ambient, ["idle", 7]);
      assert.match(js.prompts.at(-1) ?? "", /Готово\./);
      assert.deepEqual([own.status, own.bgWaiting], ["idle", null]);
    });

    for (const r of c.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
