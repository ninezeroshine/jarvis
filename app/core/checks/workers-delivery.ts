// Сбои модели, блок «Агенты», очередь запусков, доставка отчётов, штатное выключение.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { setVaultSecrets } from "../redact.ts";
import { Control } from "../control.ts";
import { Attachments } from "../attachments.ts";
import { agentRows, awayNews } from "../../web/src/lib/derive.ts";
import { apiTrouble, Run, type RunItem } from "../runner.ts";
import { DEFAULT_SETTINGS, REPORT_WAIT_MAX, validReportWait } from "../schedule.ts";
import path from "node:path";
import { endTurn, fakeMsg, type FakeSession, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, snap, tick, until, use, words } from "./kit.ts";

export async function workersDelivery() {
  // ---------- Сбой запроса к модели, длинный отчёт, уведомления вне вкладки ----------
  // 23.11 исполнитель дважды вернул Джарвису отчёт «статус: done» с текстом «API Error: 529 Overloaded»: итог такого хода
  // приходит с пометкой «успех». В тот же день отчёт приёмки длиннее 2000 знаков пришёл без середины с замечаниями.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-api-"));
    const projs = [{ id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned" }] as any[];
    const store = new Attachments(path.join(dir, "att"));
    const { sessions, q } = multiSdk();
    const notices: any[] = [];
    setVaultSecrets([]);
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ autoChainLimit: 10 }), attachments: store, onNotice: (n) => void notices.push(n), query: q, persist: false, reportGapMs: 0, retryPauseMs: 40,
    });
    const pause = () => new Promise((r) => setTimeout(r, 90));
    const OVERLOAD = "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.";
    // так сбой выглядит в потоке Claude Code: реплика-ошибка от самой программы и итог «успех» с признаком ошибки
    const apiErr = async (s: FakeSession, status = 529, said = OVERLOAD) => {
      s.push({ type: "assistant", error: "server_error", message: { id: `fe${++fakeMsg.id}`, model: "<synthetic>", content: [say(said)] } });
      s.push({ type: "result", subtype: "success", is_error: true, api_error_status: status, result: said, terminal_reason: "api_error", duration_ms: 10, num_turns: 1 });
      await tick();
    };
    const notes = (r: Run, tone: string) => r.items.filter((x) => x.k === "note" && x.tone === tone).map((x: any) => x.text as string);

    ok("сбой запроса к модели узнаётся по итогу хода: признак ошибки при пометке «успех», перегрузка — по коду 529 или слову overloaded", () => {
      assert.equal(apiTrouble({ subtype: "success", is_error: false, result: "Готово" }), null);
      assert.equal(apiTrouble({ subtype: "error_max_turns", is_error: true }), null);
      assert.deepEqual(apiTrouble({ subtype: "success", is_error: true, api_error_status: 529, result: OVERLOAD }), { why: "сервер модели перегружен (529)", detail: OVERLOAD, overloaded: true });
      assert.equal(apiTrouble({ subtype: "success", is_error: true, result: "API Error: Repeated 529 Overloaded errors" })?.overloaded, true);
      assert.deepEqual(apiTrouble({ subtype: "success", is_error: true, result: "API Error: 500 Internal server error" }), { why: "запрос к серверу модели не прошёл (500)", detail: "API Error: 500 Internal server error", overloaded: false });
      assert.equal(apiTrouble({ subtype: "success" }, "Not logged in · Please run /login")?.why, "запрос к серверу модели не прошёл");
    });

    const j = c.sendJarvis("Прими работу по страницам");
    await tick();
    const js = sessions[0]!;
    init(js, "j-1");
    const send = (role: string, task: string) => jarvisTools(js).dispatch_worker.handler({ project: "Orion", role, task }, {});
    await send("work", "Собери бриф нового заказа");
    await send("inspect", "Прими страницу оплаты");
    await send("inspect", "Прими страницу входа");
    await send("inspect", "Прими страницу профиля");
    // Джарвис ещё не закончил свой ход: отчёты исполнителей копятся и придут одним сообщением после него
    reply(js, say("Отправил четверых."));
    await tick();
    const [a, , , e] = [...c.runs.values()].filter((r) => r.kind === "worker") as [Run, Run, Run, Run];
    const [sa, sb, sd] = [sessions[1]!, sessions[2]!, sessions[3]!];
    const card = (r: Run) => (j.items.find((x) => x.k === "delegation" && x.runId === r.id) as any).state;

    // Первый сбой 529: отчёта нет, процесс снят, запуск числится работающим до повтора
    init(sa, "w-a");
    await apiErr(sa);
    const held = { status: a.status, alive: a.isAlive, closed: sa.closed, cut: a.turnCut, card: card(a), doing: a.view().doing ?? "", prompts: js.prompts.length, sessions: sessions.length, fourth: e.status };
    ok("перегрузка сервера (529): ход не уходит Джарвису готовым отчётом — процесс снят, запуск ждёт повтора и числится работающим", () => {
      assert.deepEqual([held.status, held.alive, held.closed, held.cut, held.card], ["working", false, true, null, "running"]);
      assert.match(held.doing, /пауза перед повтором/);
      assert.deepEqual([held.prompts, held.sessions, held.fourth], [1, 5, "working"]);
      assert.ok(notes(a, "amber").some((t) => /^Сервер модели перегружен \(529\): ход не состоялся\. Через 0 с ядро повторит его само, один раз\.$/.test(t)));
      assert.ok(!a.items.some((x) => x.k === "text" && x.text.includes("API Error")));
    });
    await pause();
    const sa2 = sessions.at(-1)!;
    ok("после паузы ядро повторяет ход один раз: та же сессия через resume", () => {
      assert.equal(sessions.length, 6);
      assert.deepEqual([sa2.options.resume, a.status, a.isAlive, e.status], ["w-a", "working", true, "working"]);
      assert.match(sa2.prompts.at(-1) ?? "", /^Это повтор от ядра Jarvis, а не новое поручение/);
      assert.equal(js.prompts.length, 1);
    });

    // Остальные сдают отчёты: один длиннее предела, второй — почти с предел. Ключа в хранилище в этот момент ещё нет.
    const KEY = "zamok-ot-sklada-2026"; // gitleaks:allow
    const long = `НАЧАЛО-ПРИЁМКИ ${words("замечание", 4000)} СЕРЕДИНА-ЗАМЕЧАНИЙ ключ склада ${KEY} ${words("замечание", 4000)} КОНЕЦ-ПРИЁМКИ`;
    const mid = `НАЧАЛО-ВХОДА ${words("деталь", 2400)} СЕРЕДИНА-ВХОДА ${words("деталь", 2400)} КОНЕЦ-ВХОДА`;
    init(sb, "w-b");
    reply(sb, say(long));
    await endTurn(sb);
    init(sd, "w-d");
    reply(sd, say(mid));
    await endTurn(sd);
    // четвёртый стартовал сразу при отправке — до повтора первого
    const se = sessions[4]!;
    init(se, "w-e");
    reply(se, say("Итог w-e: профиль проверен."));
    await endTurn(se);
    const waitingBatch = js.prompts.length;

    // Второй сбой подряд: повтора больше нет, Джарвису уходит отчёт «оборван»
    await apiErr(sa2);
    await pause();
    await endTurn(js);
    const batch = js.prompts.at(-1) ?? "";
    ok("второй сбой подряд: повтора нет, Джарвису уходит «оборван, не закончил» со словами о сервере, процесс снят", () => {
      assert.deepEqual([waitingBatch, js.prompts.length, sessions.length], [1, 2, 6]);
      assert.deepEqual([a.status, a.isAlive, sa2.closed, card(a), a.turnCut?.kind], ["idle", false, true, "error", "api"]);
      assert.match(batch, /статус: оборван, не закончил\]\nХод оборвался \(сервер модели перегружен \(529\), повтор тоже не прошёл\), итогового отчёта нет\. Это сбой на стороне сервера модели, а не в задаче/);
      assert.match(batch, /Реплик в этом ходе у исполнителя не было\./);
      assert.ok(!batch.includes("API Error") && !/статус: done\]\nAPI/.test(batch));
      assert.ok(notes(a, "coral").some((t) => t.startsWith("Ход оборван: сервер модели перегружен (529), повтор тоже не прошёл. Ответ Claude: API Error: 529 Overloaded.")));
    });
    const fullId = /середина сокращена: показаны начало и конец, весь отчёт — (\d+) знаков\. Полный текст дочитай по страницам: mcp__jarvis__attachment, id ([0-9a-f]{16}) …\]/.exec(batch);
    ok("предел отчёта считается на каждый отчёт: отчёт до предела доходит целиком и в пачке, которая длиннее предела", () => {
      assert.ok(mid.length < 6000 && batch.length > 10000);
      assert.ok(batch.includes(mid));
      assert.ok(batch.includes("Итог w-e: профиль проверен."));
    });
    ok("отчёт длиннее предела: Джарвис получает начало, конец и id полного текста, а не теряет середину", () => {
      assert.ok(batch.includes("НАЧАЛО-ПРИЁМКИ") && batch.includes("КОНЕЦ-ПРИЁМКИ") && !batch.includes("СЕРЕДИНА-ЗАМЕЧАНИЙ"));
      assert.equal(Number(fullId?.[1]), long.length);
    });
    const page = async () => (await jarvisTools(js).attachment.handler({ id: fullId?.[2] ?? "" }, {})).content[0].text as string;
    const whole = await page();
    setVaultSecrets([KEY]);
    const masked = await page();
    setVaultSecrets([]);
    ok("полный текст отчёта дочитывается инструментом attachment, и значение хранилища ключей в нём закрыто на выходе", () => {
      assert.match(whole, /страница 1 из 1/);
      assert.ok(whole.includes("НАЧАЛО-ПРИЁМКИ") && whole.includes("СЕРЕДИНА-ЗАМЕЧАНИЙ") && whole.includes("КОНЕЦ-ПРИЁМКИ"));
      assert.ok(masked.includes("СЕРЕДИНА-ЗАМЕЧАНИЙ ключ склада [ключ]") && !masked.includes(KEY));
    });
    reply(js, say("Разобрал отчёты."));
    await endTurn(js);

    // Ход самого Джарвиса: владелец видит слова о сбое, повтор — один, удачный повтор отчитывается как обычный ход
    c.sendJarvis("Что по приёмке?");
    await tick();
    await apiErr(js);
    const jHeld = { status: j.status, closed: js.closed, note: notes(j, "amber").at(-1) ?? "" };
    await pause();
    const js2 = sessions.at(-1)!;
    reply(js2, say("Приёмка: два замечания по странице оплаты."));
    await endTurn(js2);
    ok("сбой в ходе Джарвиса: в ленте слова о перегрузке, после паузы ход повторён и ответ пришёл", () => {
      assert.deepEqual([jHeld.status, jHeld.closed], ["working", true]);
      assert.match(jHeld.note, /^Сервер модели перегружен \(529\): ход не состоялся/);
      assert.deepEqual([js2.options.resume, j.status, j.turnCut], ["j-1", "idle", null]);
      assert.match(js2.prompts.at(-1) ?? "", /повтор от ядра Jarvis/);
      assert.equal(j.lastReplyText(500), "Приёмка: два замечания по странице оплаты.");
    });
    c.sendJarvis("А что дальше?");
    await tick();
    await apiErr(js2);
    await pause();
    const js3 = sessions.at(-1)!;
    await apiErr(js3);
    await pause();
    ok("два сбоя подряд в ходе Джарвиса: вместо пустого ответа — заметка с причиной, сам текст ошибки ответом не считается", () => {
      assert.notEqual(js3, js2);
      assert.deepEqual([j.status, j.isAlive, j.turnCut?.kind, sessions.at(-1)], ["idle", false, "api", js3]);
      assert.ok(notes(j, "coral").some((t) => /^Ход оборван: сервер модели перегружен \(529\), повтор тоже не прошёл\..*напиши ещё раз немного позже\.$/.test(t)));
      assert.equal(j.lastReplyText(500), "");
    });

    // Сообщение владельца во время паузы само продолжает разговор: отдельного повтора от ядра уже нет
    c.sendJarvis("Попробуй ещё раз");
    await tick();
    await apiErr(sessions.at(-1)!);
    c.sendJarvis("Вот уточнение к вопросу");
    await tick();
    const js5 = sessions.at(-1)!;
    const afterMsg = sessions.length;
    await pause();
    ok("сообщение во время паузы отменяет повтор: второй раз тот же ход ядро не запускает", () => {
      assert.equal(sessions.length, afterMsg);
      assert.ok(js5.prompts.at(-1)?.endsWith("Вот уточнение к вопросу") && !js5.prompts.some((p) => p.includes("повтор от ядра Jarvis")));
    });
    reply(js5, say("Уточнение понял."));
    await endTurn(js5);

    // Пересменка на оборванном ходе не начинает разговор с пустого места
    c.handoffJarvis();
    await tick();
    js5.push({ type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 40 });
    await tick();
    ok("ход пересменки оборвался: разговор остаётся прежним, а не начинается заново без резюме", () => {
      assert.equal(c.jarvis().id, j.id);
      assert.ok(notes(j, "amber").some((t) => t.startsWith("Пересменка не состоялась: исчерпан лимит ходов.")));
    });

    // Сбой не из-за перегрузки не повторяется; остановка во время паузы отменяет повтор
    const solo = c.startWorker({ projectId: "doc:orion", task: "Отдельная задача без Джарвиса", model: "claude-haiku-5-5", mode: "default" });
    await tick();
    const ss = sessions.at(-1)!;
    init(ss, "s-1");
    await apiErr(ss, 500, "API Error: 500 Internal server error");
    const n500 = sessions.length;
    await pause();
    ok("сбой сервера не из-за перегрузки: ход оборван сразу, без повтора", () => {
      assert.deepEqual([solo.status, solo.isAlive, ss.closed, sessions.length], ["idle", false, true, n500]);
      assert.deepEqual(solo.turnCut, { kind: "api", why: "запрос к серверу модели не прошёл (500)" });
    });
    c.sendRun(solo.id, "Продолжай");
    await tick();
    const ss2 = sessions.at(-1)!;
    await apiErr(ss2);
    const pausedSolo = solo.status;
    c.stopRun(solo.id);
    const nStop = sessions.length;
    await pause();
    ok("остановка во время паузы отменяет повтор", () => {
      assert.notEqual(ss2, ss);
      assert.deepEqual([pausedSolo, solo.status, sessions.length], ["working", "stopped", nStop]);
    });

    // Уведомление вне вкладки: что случилось, считает одна функция панели; карточку называет её заголовок, без текста команды
    c.sendRun(solo.id, "Опубликуй ветку");
    await tick();
    const ss3 = sessions.at(-1)!;
    const working = c.list();
    void ss3.options.canUseTool("Bash", { command: "git push origin main --force" }, { signal: new AbortController().signal });
    await tick();
    const name = (id: string | null) => (id === "doc:orion" ? "Orion" : "проект");
    const cardNews = awayNews(working as any, c.list() as any, name);
    ok("уведомление о карточке: проект и причина из заголовка карточки, текста команды в нём нет", () => {
      assert.equal(cardNews.length, 1);
      assert.deepEqual([cardNews[0]!.tag, cardNews[0]!.who, cardNews[0]!.title, cardNews[0]!.href], ["card", "Orion", "Нужно твоё решение · Orion", `#/r/${solo.id}`]);
      assert.match(cardNews[0]!.body, /^Выполнить команду · .*git push/);
      assert.ok(!JSON.stringify(cardNews).includes("origin main"));
    });
    const view = (id: string, kind: string, status: string, over: Record<string, unknown> = {}) => ({ id, kind, status, pending: 0, projectId: "doc:orion", parentRunId: kind === "worker" ? "j1" : null, title: "Задача", ...over }) as any;
    ok("уведомления: пачка закончила — одно событие на всю пачку; Джарвис ответил; ручная сессия закончила ход; без перемен — ничего", () => {
      const batchDone = awayNews([view("w1", "worker", "working"), view("w2", "worker", "idle")], [view("w1", "worker", "idle"), view("w2", "worker", "idle")], name);
      assert.deepEqual(batchDone, [{ tag: "done", who: "Orion", title: "Исполнители закончили", body: "Orion — отчёт у Джарвиса", href: "#/" }]);
      assert.deepEqual(awayNews([view("w1", "worker", "working"), view("w2", "worker", "working")], [view("w1", "worker", "idle"), view("w2", "worker", "working")], name), []);
      assert.deepEqual(awayNews([view("w1", "worker", "working"), view("w2", "worker", "queued")], [view("w1", "worker", "idle"), view("w2", "worker", "queued")], name), []);
      assert.deepEqual(awayNews([view("j1", "jarvis", "working")], [view("j1", "jarvis", "idle")], name), [{ tag: "done", who: "Джарвис", title: "Джарвис ответил", body: "Ответ — в разговоре с Джарвисом", href: "#/" }]);
      const asked = awayNews([view("j1", "jarvis", "working")], [view("j1", "jarvis", "waiting", { pending: 1, waitingFor: "вопрос к тебе" })], name);
      assert.deepEqual(asked, [{ tag: "card", who: "Джарвис", title: "Нужно твоё решение · Джарвис", body: "вопрос к тебе", href: "#/" }]);
      const manual = awayNews([view("m1", "worker", "working", { parentRunId: null })], [view("m1", "worker", "idle", { parentRunId: null })], name);
      assert.deepEqual(manual, [{ tag: "done", who: "Orion", title: "Сессия закончила ход · Orion", body: "Задача", href: "#/r/m1" }]);
      assert.deepEqual(awayNews([view("w1", "worker", "working")], [view("w1", "worker", "working")], name), []);
    });

    for (const r of c.runs.values()) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Блок «Агенты»: шапка считает те же строки, что стоят в списке
  {
    const run = (id: string, status: string, kind = "worker") => ({ id, kind, status, pending: status === "waiting" ? 1 : 0 }) as any;
    const lv = (sessionId: string, state: string, runId: string | null) => ({ sessionId, state, runId }) as any;
    // запуск r4 в реестре Claude Code «работает», а в ядре свободен — так выглядел #/r/88826f5d до правки ядра
    const runs = [run("r1", "working"), run("r2", "waiting"), run("r3", "queued"), run("r4", "idle"), run("j1", "working", "jarvis")];
    const live = [lv("s1", "working", "r1"), lv("s4", "working", "r4"), lv("sj", "working", "j1"), lv("desk", "working", null), lv("old", "turn", null)];
    const got = agentRows(live, runs);
    ok("блок «Агенты»: счётчики шапки и список — одни и те же строки; запуск панели считается по статусу в ядре, один раз", () => {
      assert.deepEqual(got.rows.map((x) => `${x.key}:${x.state}`), ["r1:working", "r2:waiting", "r3:queued", "desk:working"]);
      assert.deepEqual([got.working, got.waiting, got.queued], [2, 1, 1]);
      assert.equal(got.working + got.waiting + got.queued, got.rows.length);
      assert.deepEqual(agentRows(undefined).rows, []);
    });
  }

  // ---------- Очередь исполнителей в ядре, отчёт каждого уходит сразу, факты о проектах ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-queue-"));
    const projs = [
      {
        id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned", hasProjectMd: true, hasClaudeMd: false, hasMemory: true, stage: [3, 6],
        git: { branch: "main", changedAt: new Date(2026, 10, 20, 12).getTime() }, lastAt: new Date(2026, 10, 21, 9).getTime(), stale: { sessions: 2, commits: 1 },
        brief: { now: null, next: null, you: "ответ заказчика по авансу", source: "project", at: null }, sessionIds: ["s1"],
      },
      { id: "doc:old", name: "OldLab", path: dir, kind: "documents", status: "archived", hasProjectMd: false, hasClaudeMd: false, hasMemory: false, stage: null, git: null, lastAt: null, stale: null, brief: null, sessionIds: [] },
      // просто папка в Documents: ни карты, ни памяти, ни сессий — в таблицу фактов без запроса не попадает
      { id: "doc:games", name: "Games", path: dir, kind: "documents", status: "active", hasProjectMd: false, hasClaudeMd: false, hasMemory: false, stage: null, git: null, lastAt: null, stale: null, brief: null, sessionIds: [] },
    ] as any[];
    const deps = (q: any) => ({
      emit: () => undefined,
      projects: () => projs,
      liveState: () => ({}),
      searchSessions: () => "",
      buildPages: async () => "",
      onRateLimit: () => undefined,
      settings: () => fakeSettings(),
      query: q,
      persist: false, reportGapMs: 0,
    });
    const { sessions, q } = multiSdk();
    const c = new Control(deps(q));
    const j = c.sendJarvis("Разбери пять вопросов по Ориону");
    await tick();
    const js = sessions[0]!;
    init(js, "j-1");
    const sent: any[] = [];
    for (let i = 1; i <= 5; i++) sent.push(await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role: "inspect", task: `Задача номер ${i} для разведки` }, {}));
    reply(js, say("Отправил пять разведчиков."));
    await endTurn(js);
    const workers = [...c.runs.values()].filter((r) => r.kind === "worker");
    const cards = () => j.items.filter((x) => x.k === "delegation").map((x: any) => x.state);
    const atStart = [snap(j), ...workers.map(snap)];
    ok("пачка из пяти задач: все пятеро работают сразу, никто не ждёт старта, отказов нет", () => {
      assert.deepEqual(workers.map((w) => w.status), ["working", "working", "working", "working", "working"]);
      assert.match(sent[0].content[0].text, /Агент-исполнитель запущен/);
      assert.match(sent[4].content[0].text, /Агент-исполнитель запущен/);
      assert.deepEqual(cards(), ["running", "running", "running", "running", "running"]);
      assert.equal(sessions.length, 6);
      assert.equal(c.leadsView()[0]!.workers.queued, 0);
    });

    // сессии: 1–5 — пятеро исполнителей по порядку отправки
    const finish = async (n: number) => {
      const s = sessions[n]!;
      init(s, `w-${n}`);
      reply(s, say(`Итог ${n}: всё проверено.`));
      await endTurn(s);
    };
    await finish(1);
    ok("исполнитель закончил — его отчёт уходит Джарвису сразу, не дожидаясь остальных", () => {
      assert.deepEqual(workers.map((w) => w.status), ["idle", "working", "working", "working", "working"]);
      assert.deepEqual(cards(), ["done", "running", "running", "running", "running"]);
      assert.deepEqual([j.status, js.prompts.length], ["working", 2]);
      const got = js.prompts.at(-1) ?? "";
      assert.ok(got.includes("Итог 1") && !got.includes("Итог 2"));
      assert.match(got, /Перевари отчёт/);
      assert.match(got, /раздел «Жду»/);
    });
    ok("в сообщении с отчётом названо, кто ещё работает; строки о ждущих старта нет, когда никто не ждёт", () => {
      const got = js.prompts.at(-1) ?? "";
      const at = (w: (typeof workers)[number]) => got.indexOf(`#/r/${w.id}`, got.indexOf("Ещё работают"));
      assert.match(got, /Ещё работают: .+ Их отчёты придут отдельными сообщениями/);
      assert.ok(at(workers[1]!) > 0 && at(workers[4]!) > at(workers[1]!));
      assert.ok(!got.includes("Ждут старта"));
      assert.equal(at(workers[0]!), -1);
    });

    // Джарвис ещё разбирает первый отчёт, а закончили второй и третий: они ждут конца его хода и приходят одним сообщением
    await finish(2);
    await finish(3);
    ok("Джарвис занят своим ходом — отчёты ждут, новый ход поверх не начинается", () => {
      assert.equal(sessions[5]!.prompts[0], "Задача номер 5 для разведки");
      assert.deepEqual([j.status, js.prompts.length], ["working", 2]);
    });
    reply(js, say("Первый закончил, остальные ещё работают."));
    await endTurn(js);
    ok("после хода Джарвиса накопившиеся отчёты приходят сразу и одним сообщением", () => {
      assert.equal(js.prompts.length, 3);
      const got = js.prompts.at(-1) ?? "";
      assert.match(got, /Это отчёты 2 исполнителей/);
      assert.ok(got.includes("Итог 2") && got.includes("Итог 3") && !got.includes("Итог 1"));
      assert.match(got, /Ещё работают: /);
      assert.ok(!got.includes("Ждут старта"));
    });

    // Четвёртый закончил, пока Джарвис занят; реплика владельца забирает его отчёт с собой
    await finish(4);
    c.sendJarvis("Как дела?");
    reply(js, say("Трое закончили."));
    await endTurn(js);
    await tick();
    ok("готовый отчёт едет с репликой владельца, а не отдельным ходом после неё", () => {
      const got = js.prompts.at(-1) ?? "";
      assert.equal(js.prompts.length, 4);
      assert.match(got, /Уже закончили исполнители:/);
      assert.ok(got.includes("Итог 4") && got.includes(`Ещё работают: #/r/${workers[4]!.id}`) && got.endsWith("Как дела?"));
    });

    const before = js.prompts.length;
    c.stopRun(workers[4]!.id); // последний исполнитель остановлен кнопкой: отчёта от него нет
    await tick();
    ok("остановленный кнопкой исполнитель отчёта не шлёт и Джарвиса не будит", () => {
      assert.deepEqual(cards(), ["done", "done", "done", "done", "stopped"]);
      assert.equal(js.prompts.length, before);
    });

    const facts = (await jarvisTools(js).project_facts.handler({}, {})).content[0].text as string;
    const named = (await jarvisTools(js).project_facts.handler({ projects: ["OldLab", "Nope"] }, {})).content[0].text as string;
    ok("факты о проектах: одной таблицей, только проекты из индекса; папка без карты и сессий — лишь по имени", () => {
      assert.equal(
        facts,
        "- Orion · pinned · этап 3/6 · PROJECT.md: есть · CLAUDE.md: нет · память: есть · git: main, изменён 2026-11-20 · последняя сессия: 2026-11-21 · карта отстала: после её правки сессий — 2, коммитов — 1 · от владельца: ответ заказчика по авансу",
      );
      assert.equal(named, "- OldLab · archived · PROJECT.md: нет · CLAUDE.md: нет · память: нет · git: нет · последняя сессия: нет\nНе найдены: Nope.");
    });

    // Перезапуск ядра, когда все пятеро работали: никто не ждал старта — строки «не стартовали» нет
    const again = multiSdk();
    const c2 = new Control(deps(again.q));
    c2.restoreAll(atStart);
    ok("после перезапуска ядра ничего само не стартует; ждавших старта не было — строки о них нет", () => {
      assert.deepEqual(workers.map((w) => c2.get(w.id).status), ["stopped", "stopped", "stopped", "stopped", "stopped"]);
      assert.equal(again.sessions.length, 0);
      assert.doesNotMatch(c2.jarvis().carry.join("\n"), /ждали старта/);
    });

    for (const r of [...c.runs.values(), ...c2.runs.values()]) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Отчёт уходит сразу, автоцепочка считается глубиной, остановка видна словами ----------
  // 23.11 фаза 1 в одном проекте закончила, а Джарвис её отчёта не получил: ядро ждало долгого исполнителя из другого
  // проекта. Отчёт пришёл только приписанным к следующей реплике владельца.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-chain-"));
    const projs = [
      { id: "doc:lab", name: "DemoLab", path: dir, kind: "documents", status: "pinned" },
      { id: "doc:print", name: "Print3D", path: dir, kind: "documents", status: "active" },
    ] as any[];
    const stand = (over: Record<string, unknown> = {}, gap = 0, outboxFile?: string) => {
      const { sessions, q } = multiSdk();
      const notices: any[] = [];
      const set = { autoChainLimit: 2, ...over };
      const c = new Control({
        emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
        settings: () => fakeSettings(set), onNotice: (n) => void notices.push(n), query: q, persist: false, reportGapMs: gap, resumePauseMs: 0, ...(outboxFile ? { outboxFile } : {}),
      });
      // сессия исполнителя — по первой строке его задачи: порядок сессий зависит от очереди
      const ses = (task: string) => sessions.find((s) => s !== sessions[0] && s.prompts[0]?.startsWith(task))!;
      const done = async (task: string, said: string) => {
        const s = ses(task);
        init(s, `w-${sessions.indexOf(s)}`);
        reply(s, say(said));
        await endTurn(s);
      };
      const send = (project: string, task: string, role = "work", more: Record<string, unknown> = {}) =>
        jarvisTools(sessions[0]!).dispatch_worker.handler({ project, role, task, ...more }, {}).then((r: any) => r.content[0].text as string);
      const owner = async (text: string) => {
        const j = c.sendJarvis(text);
        await tick();
        if (sessions.length === 1 && !j.sessionId) init(sessions[0]!, "j-1");
        return j;
      };
      const jarvisDone = async (said = "Понял.") => {
        reply(sessions[0]!, say(said));
        await endTurn(sessions[0]!);
      };
      const last = () => sessions[0]!.prompts.at(-1) ?? "";
      const worker = (task: string) => [...c.runs.values()].find((r) => r.kind === "worker" && r.items.some((x) => x.k === "user" && x.text.startsWith(task)))!;
      return { c, sessions, notices, set, ses, done, send, owner, jarvisDone, last, worker };
    };
    const stopNotes = (j: Run) => j.items.filter((x) => x.k === "note" && x.text.includes("следующий шаг сам не запускает")).map((x: any) => x.text as string);
    const undigested = (j: Run) => j.items.filter((x) => x.k === "note" && x.text.includes("разбор не закончил")).map((x: any) => x.text as string);
    const buttons = (j: Run) => j.items.filter((x) => x.k === "actions" && x.items[0]?.label === "Продолжить") as any[];

    // Случай 23.11: фаза 1 и долгая задача в другом проекте; дальше — линейная цепочка до лимита
    {
      const t = stand();
      const j = await t.owner("Запусти фазу 1 в лаборатории");
      await t.send("DemoLab", "Фаза 1: собери каркас");
      await t.jarvisDone("Отправил фазу 1.");
      await t.owner("И ещё долгую задачу в печати");
      await t.send("Print3D", "Долгая задача: перебери модели");
      await t.jarvisDone("Отправил.");
      const before = t.sessions[0]!.prompts.length;
      await t.done("Фаза 1", "Фаза 1 готова: каркас собран.");
      const long = t.worker("Долгая задача");
      ok("два исполнителя из разных проектов: первый закончил — Джарвис получает его отчёт сразу, долгого соседа не ждёт", () => {
        assert.equal(long.status, "working");
        assert.deepEqual([t.sessions[0]!.prompts.length, j.status], [before + 1, "working"]);
        assert.match(t.last(), /\[Отчёт исполнителя #\/r\/\w+ · DemoLab · /);
        assert.ok(t.last().includes("Фаза 1 готова: каркас собран."));
        assert.ok(t.last().includes(`Ещё работают: #/r/${long.id} (Print3D, «Долгая задача: перебери модели»). Их отчёты придут отдельными сообщениями`));
        assert.match(t.last(), /Если владелец уже поручил шаг, который идёт после этого отчёта/);
        assert.ok(!t.last().includes("Лимит автоцепочки исчерпан"));
      });
      const phase2 = await t.send("DemoLab", "Фаза 2: наполни каркас");
      await t.jarvisDone("Фаза 1 готова, запустил фазу 2.");
      ok("в ходе разбора первого отчёта Джарвис сам запускает следующую фазу; заметки об остановке в ленте нет", () => {
        assert.match(phase2, /Агент-исполнитель запущен/);
        assert.deepEqual([stopNotes(j).length, buttons(j).length], [0, 0]);
      });
      await t.done("Фаза 2", "Фаза 2 готова: каркас наполнен.");
      const atLimit = t.last();
      const phase3 = await t.send("DemoLab", "Фаза 3: проверь сборку", "work", { why: "третья фаза плана" });
      const again = (await jarvisTools(t.sessions[0]!).message_worker.handler({ runId: t.worker("Фаза 2").id, text: "Продолжай третьей фазой" }, {})).content[0].text as string;
      const cardBefore = j.items.find((x) => x.k === "proposal" && x.task.startsWith("Фаза 3")) as any;
      const midTurn = [stopNotes(j).length, buttons(j).length];
      await t.jarvisDone("Фаза 2 готова. Дальше фаза 3 — жду тебя.");
      ok("лимит автоцепочки исчерпан на том же шаге, что и раньше: отчёт Джарвис получает, но запуск ложится карточкой, продолжение — отказ", () => {
        assert.ok(atLimit.includes("Фаза 2 готова: каркас наполнен."));
        assert.match(atLimit, /Лимит автоцепочки исчерпан \(в настройках — 2 подряд без ответа владельца\)/);
        assert.match(phase3, /лимит автоматической цепочки.*Положил карточку/);
        assert.match(again, /лимит автоматической цепочки.*кнопку «Продолжить» ядро покажет владельцу само/);
        assert.equal(t.worker("Фаза 3"), undefined);
        assert.deepEqual([cardBefore.state, cardBefore.why], ["open", "третья фаза плана · Достигнут лимит автоматической цепочки без реплики владельца."]);
      });
      ok("лимит автоцепочки исчерпан — после хода Джарвиса в ленте заметка словами и кнопка «Продолжить», а не тишина", () => {
        assert.deepEqual(midTurn, [0, 0]);
        assert.deepEqual(stopNotes(j), [
          "Закончил: DemoLab: Фаза 2: наполни каркас. Отчёт Джарвис разобрал, но следующий шаг сам не запускает: лимит автоцепочки в настройках — 2 подряд без твоего ответа. Нажми «Продолжить», если работу надо вести дальше.",
        ]);
        assert.equal(buttons(j).length, 1);
        assert.equal(j.items.at(-1), buttons(j)[0]);
        assert.equal(j.status, "idle");
      });
      t.c.pickAction(j.id, buttons(j)[0].id, 0);
      await tick();
      const resumed = await t.send("DemoLab", "Фаза 3: проверь сборку");
      ok("клик «Продолжить» — ответ владельца: уходит Джарвису репликой, счётчик сброшен, следующий шаг запускается сам и гасит карточку", () => {
        assert.equal(t.last(), "Продолжай: сделай следующий шаг по этой работе.");
        assert.match(resumed, /Агент-исполнитель запущен/);
        assert.equal((j.items.find((x) => x.id === cardBefore.id) as any).state, "started");
      });
      for (const r of t.c.runs.values()) r.stop();
    }

    // Соседи из одного хода владельца лимит друг у друга не съедают; склейка поколений считается по самому глубокому
    {
      const t = stand();
      const j = await t.owner("Проверь четыре страницы и по каждой запусти приёмку");
      for (const n of ["A", "B", "C", "D"]) await t.send("DemoLab", `Страница ${n}: проверь`, "inspect");
      await t.jarvisDone("Отправил четверых.");
      const accepted: string[] = [];
      for (const n of ["A", "B"]) {
        await t.done(`Страница ${n}`, `Страница ${n} проверена.`);
        accepted.push(await t.send("DemoLab", `Приёмка ${n}: прими страницу`, "inspect"));
        await t.jarvisDone(`Запустил приёмку ${n}.`);
      }
      await t.done("Страница C", "Страница C проверена.");
      const third = t.last();
      accepted.push(await t.send("DemoLab", "Приёмка C: прими страницу", "inspect"));
      ok("три соседа отчитались по одному: и в третьем ходе разбора запуск разрешён — лимит считает глубину цепочки, а не число отчётов", () => {
        for (const res of accepted) assert.match(res, /Агент-исполнитель (запущен|поставлен в очередь)/);
        assert.ok(third.includes("Страница C проверена.") && !third.includes("Лимит автоцепочки исчерпан"));
        assert.deepEqual([stopNotes(j).length, buttons(j).length], [0, 0]);
      });
      // Джарвис ещё разбирает третий отчёт; заканчивают сосед первого поколения (D) и приёмка второго (A)
      await t.done("Страница D", "Страница D проверена.");
      await t.done("Приёмка A", "Приёмка A: принято.");
      const waiting = t.sessions[0]!.prompts.length;
      await t.jarvisDone("Запустил приёмку C.");
      const mixed = t.last();
      const refused = await t.send("DemoLab", "Приёмка D: прими страницу", "inspect");
      ok("отчёты разных поколений в одном сообщении: глубина хода — по самому глубокому, запуск закрыт", () => {
        assert.equal(t.sessions[0]!.prompts.length, waiting + 1);
        assert.match(mixed, /Это отчёты 2 исполнителей/);
        assert.ok(mixed.includes("Страница D проверена.") && mixed.includes("Приёмка A: принято."));
        assert.match(mixed, /Лимит автоцепочки исчерпан/);
        assert.match(refused, /лимит автоматической цепочки/);
      });
      await t.jarvisDone("Приёмка A принята, D проверена.");
      ok("заметка об остановке называет всех, чьи отчёты были в сообщении", () =>
        assert.match(stopNotes(j).at(-1) ?? "", /^Закончили: DemoLab: Страница D: проверь; DemoLab: Приёмка A: прими страницу\. Отчёт Джарвис разобрал, но следующий шаг сам не запускает/));
      for (const r of t.c.runs.values()) r.stop();
    }

    // Продолжение исполнителя из хода разбора и ход, который Claude Code начал сам, — каждый на шаг глубже
    {
      const t = stand({ autoChainLimit: 3 });
      await t.owner("Собери бриф");
      await t.send("DemoLab", "Бриф: собери заказ");
      await t.jarvisDone("Отправил.");
      await t.done("Бриф", "Бриф собран.");
      const w = t.worker("Бриф");
      const more = (await jarvisTools(t.sessions[0]!).message_worker.handler({ runId: w.id, text: "Добавь раздел про сроки" }, {})).content[0].text as string;
      await t.jarvisDone("Попросил добавить сроки.");
      const s = t.ses("Бриф");
      reply(s, say("Раздел про сроки добавлен."));
      await endTurn(s);
      const second = t.last();
      await t.jarvisDone("Сроки добавлены.");
      s.push({ type: "system", subtype: "task_notification", task_id: "t1", status: "stopped", output_file: "x", summary: "Background command stopped" });
      reply(s, use("tu-self-chain"));
      await tick();
      reply(s, say("Фоновая задача остановлена, перезапуск не нужен."));
      await endTurn(s);
      const selfTurn = t.last();
      ok("продолжение исполнителя из хода разбора — следующее поколение; ход, который Claude Code начал сам, — ещё на шаг глубже", () => {
        assert.match(more, /Сообщение передано/);
        assert.ok(second.includes("Раздел про сроки добавлен.") && !second.includes("Лимит автоцепочки исчерпан"));
        assert.ok(selfTurn.includes("Фоновая задача остановлена") && selfTurn.includes("Лимит автоцепочки исчерпан (в настройках — 3 подряд"));
      });
      for (const r of t.c.runs.values()) r.stop();
    }

    // Окно склейки: закончившие почти одновременно приходят одним сообщением; отчёт, прождавший занятого Джарвиса, — сразу
    {
      const t = stand({}, 60);
      const j = await t.owner("Проверь три страницы");
      for (const n of ["A", "B", "C"]) await t.send("DemoLab", `Страница ${n}: проверь`, "inspect");
      await t.jarvisDone("Отправил троих.");
      await t.done("Страница A", "Страница A проверена.");
      await t.done("Страница B", "Страница B проверена.");
      const inWindow = [t.sessions[0]!.prompts.length, j.status];
      await new Promise((r) => setTimeout(r, 90));
      const glued = t.last();
      ok("отчёты, закончившие в пределах окна склейки, уходят Джарвису одним сообщением, а не двумя ходами", () => {
        assert.deepEqual(inWindow, [1, "idle"]);
        assert.equal(t.sessions[0]!.prompts.length, 2);
        assert.match(glued, /Это отчёты 2 исполнителей/);
        assert.ok(glued.includes("Страница A проверена.") && glued.includes("Страница B проверена."));
        assert.match(glued, /Ещё работают: #\/r\/\w+ \(DemoLab, «Страница C: проверь»\)/);
      });
      await t.done("Страница C", "Страница C проверена.");
      await new Promise((r) => setTimeout(r, 90));
      const held = t.sessions[0]!.prompts.length;
      await t.jarvisDone("Две страницы проверены.");
      ok("отчёт, который прождал занятого Джарвиса дольше окна, приходит сразу после его хода", () => {
        assert.equal(held, 2);
        assert.equal(t.sessions[0]!.prompts.length, 3);
        assert.ok(t.last().includes("Страница C проверена.") && t.last().includes("Больше никто из исполнителей не работает и старта никто не ждёт."));
      });
      await t.jarvisDone("Все три проверены.");
      // реплика владельца забирает отчёт раньше конца окна; следующий отчёт всё равно уходит сам, когда кончится его окно
      await t.owner("Проверь ещё две");
      for (const n of ["E", "F"]) await t.send("DemoLab", `Страница ${n}: проверь`, "inspect");
      await t.jarvisDone("Отправил двоих.");
      await t.done("Страница E", "Страница E проверена.");
      await t.owner("Что с E?");
      const taken = t.last();
      await t.jarvisDone("E проверена.");
      const afterOwner = t.sessions[0]!.prompts.length;
      await t.done("Страница F", "Страница F проверена.");
      const inNextWindow = t.sessions[0]!.prompts.length;
      await new Promise((r) => setTimeout(r, 90));
      ok("реплика владельца забрала отчёт до конца окна склейки — следующий отчёт не застревает и уходит после своего окна", () => {
        assert.ok(taken.includes("Уже закончили исполнители:") && taken.includes("Страница E проверена.") && taken.endsWith("Что с E?"));
        assert.deepEqual([inNextWindow, t.sessions[0]!.prompts.length], [afterOwner, afterOwner + 1]);
        assert.ok(t.last().includes("Страница F проверена.") && !t.last().includes("Страница E проверена."));
      });
      for (const r of t.c.runs.values()) r.stop();
    }

    // Лимит подписки исчерпан или сервер модели не ответил: ход разбора обрывается, и владелец видит словами, чей отчёт не разобран
    {
      const t = stand({ autoChainLimit: 1 });
      const j = await t.owner("Собери бриф");
      await t.send("DemoLab", "Бриф: собери заказ");
      await t.jarvisDone("Отправил.");
      // Квота программы Джарвиса открыта (закрытая без резерва держит отчёт — core/checks/fallbacks.ts): ниже обрыв хода 429
      await t.done("Бриф", "Бриф собран.");
      const sent = [t.sessions[0]!.prompts.length, j.status, t.last().includes("Бриф собран.")];
      const LIMIT = "API Error: 429 You have hit your usage limit.";
      t.sessions[0]!.push({ type: "assistant", error: "rate_limit", message: { id: `fe${++fakeMsg.id}`, model: "<synthetic>", content: [say(LIMIT)] } });
      t.sessions[0]!.push({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: LIMIT, terminal_reason: "api_error", duration_ms: 10, num_turns: 1, user_message_uuids: t.sessions[0]!.attempts.splice(0) });
      await tick();
      ok("квота Джарвиса открыта: отчёт уходит ему сразу", () => assert.deepEqual(sent, [2, "working", true]));
      ok("ход разбора оборвался (лимит подписки, сбой сервера): в ленте — кто закончил, что отчёт не разобран, и кнопка «Продолжить»; заметки об автоцепочке нет", () => {
        assert.deepEqual(undigested(j), [
          "Закончил: DemoLab: Бриф: собери заказ. Движок отклонил запрос. Ведущий разбор не закончил (запрос к серверу модели не прошёл (429)). Отчёт в очереди. Нажми «Продолжить» для повторной доставки.",
        ]);
        assert.deepEqual([stopNotes(j).length, buttons(j).length, j.status], [0, 1, "idle"]);
        assert.equal(j.items.at(-1), buttons(j)[0]);
        assert.ok(t.notices.some((n) => n.title === "Джарвис не разобрал отчёт агента"));
      });
      t.c.pickAction(j.id, buttons(j)[0].id, 0);
      await tick();
      ok("клик «Продолжить» после отказа до отправки передаёт тело один раз с просьбой о разборе", () => {
        const prompt = t.sessions.at(-1)!.prompts.at(-1)!;
        assert.ok(prompt.endsWith("Разбери отчёты исполнителей, которые пришли выше, и продолжай работу."));
        assert.equal(prompt.split("Бриф собран.").length - 1, 1);
      });
      for (const r of t.c.runs.values()) r.stop();
    }

    // Разговор Джарвиса упал: отчёт не теряется молча
    {
      const t = stand();
      const j = await t.owner("Собери бриф");
      await t.send("DemoLab", "Бриф: собери заказ");
      await t.jarvisDone("Отправил.");
      t.sessions[0]!.push({ type: "system", subtype: "init", session_id: "j-1", apiKeySource: "ANTHROPIC_API_KEY" });
      await tick();
      const fallen = j.status;
      await t.done("Бриф", "Бриф собран.");
      ok("разговор Джарвиса остановился с ошибкой: отчёт ждёт, в ленте заметка с причиной и кнопка", () => {
        assert.equal(fallen, "error");
        assert.ok(j.items.some((x) => x.k === "note" && /^Закончил: DemoLab: Бриф: собери заказ\. Джарвис отчёт не получил: его разговор остановился с ошибкой\. Отчёт не потерян — «Продолжить» поднимет разговор и отдаст его Джарвису\.$/.test(x.text)));
        assert.equal(buttons(j).length, 1);
        (t.c as any).flushReports(); // повторная проверка тех же отчётов (её будит любая смена состояния запусков) заметку не дублирует
        assert.equal(buttons(j).length, 1);
        assert.equal(t.notices.filter((n) => n.title === "Отчёт агента ждёт Джарвиса").length, 1);
      });
      t.c.pickAction(j.id, buttons(j)[0].id, 0);
      await tick();
      ok("клик «Продолжить» поднимает разговор Джарвиса заново и отдаёт ему отчёт", () => {
        const fresh = t.sessions.at(-1)!;
        assert.notEqual(fresh, t.sessions[0]);
        assert.ok((fresh.prompts.at(-1) ?? "").includes("Бриф собран."));
      });
      for (const r of t.c.runs.values()) r.stop();
    }

    // Режим автономности: причина, по которой Джарвис не запустил сам, видна на карточке рядом с его словами
    {
      const t = stand({ autonomy: "inspect" });
      const j = await t.owner("Почини оплату");
      const res = await t.send("DemoLab", "Почини страницу оплаты", "work", { why: "владелец просил починить" });
      ok("режим «только разведка»: запуск с правками — карточка, и на ней сказано, почему Джарвис не запустил сам", () => {
        assert.match(res, /Положил карточку предложения/);
        assert.equal((j.items.find((x) => x.k === "proposal") as any).why, "владелец просил починить · В режиме «только разведка» правки кода требуют подтверждения.");
      });
      for (const r of t.c.runs.values()) r.stop();
    }

    // ---------- Пачка отчётов: готовый отчёт ждёт остальных исполнителей ведущего (настройка владельца) ----------
    // 05.12: 15 из 25 ходов Джарвиса за день начаты отчётами, каждый перечитывает разговор. Обратный пример «не ждёт
    // при выключенной настройке» — случай 23.11 выше: там настройки нет, и отчёт уходит сразу при работающем соседе.
    {
      const reports = (j: Run) => j.items.filter((x) => x.k === "report") as Extract<RunItem, { k: "report" }>[];
      const asked = (t: ReturnType<typeof stand>) => t.sessions[0]!.prompts.length;
      // три исполнителя работают, Джарвис свободен
      const three = async (over: Record<string, unknown>, roleB = "work", outboxFile?: string) => {
        const t = stand({ reportWaitMin: 5, ...over }, 0, outboxFile);
        const j = await t.owner("Запусти три задачи");
        await t.send("DemoLab", "Альфа: собери каркас");
        await t.send("DemoLab", "Бета: проверь вход", roleB);
        await t.send("Print3D", "Гамма: перебери модели");
        await t.jarvisDone("Отправил троих.");
        return { t, j, before: asked(t) };
      };

      // Ждёт, пока работают остальные; последний исполнитель отдаёт всю пачку одним ходом
      {
        const { t, j, before } = await three({});
        const from = Date.now();
        await t.done("Альфа", "Альфа готова.");
        (t.c as any).flushReports(); // повторная проверка (её будит любая смена состояния запусков) второго элемента не кладёт
        const one = { asked: asked(t), status: j.status, items: reports(j).map((r) => ({ ...r })) };
        ok("пачка отчётов включена, остальные работают: отчёт Джарвиса не будит, а в ленте лежит сразу — с пометкой ядра и сроком", () => {
          assert.deepEqual([one.asked, one.status, one.items.length], [before, "idle", 1]);
          assert.ok(one.items[0]!.text.includes("Альфа готова."));
          assert.equal(one.items[0]!.wait?.by, "Джарвис");
          const until = one.items[0]!.wait!.until;
          assert.ok(until >= from + 5 * 60_000 && until <= Date.now() + 5 * 60_000);
        });
        await t.done("Бета", "Бета готова.");
        const two = { asked: asked(t), marks: reports(j).map((r) => !!r.wait) };
        ok("второй отчёт пачки ждёт вместе с первым: хода Джарвиса всё ещё нет", () => assert.deepEqual([two.asked, two.marks], [before, [true, true]]));
        await t.done("Гамма", "Гамма готова.");
        ok("последний исполнитель пачки не ждёт: три отчёта уходят Джарвису одним ходом, пометки сняты, элементы в ленте те же", () => {
          assert.equal(asked(t), before + 1);
          for (const said of ["Альфа готова.", "Бета готова.", "Гамма готова."]) assert.ok(t.last().includes(said));
          assert.match(t.last(), /Это отчёты 3 исполнителей/);
          assert.ok(t.last().includes("Больше никто из исполнителей не работает"));
          assert.deepEqual(reports(j).map((r) => !!r.wait), [false, false, false]);
          assert.deepEqual([reports(j)[0]!.id, reports(j)[0]!.t], [one.items[0]!.id, one.items[0]!.t]);
        });
        for (const r of t.c.runs.values()) r.stop();
      }

      // Срок вышел раньше, чем закончили остальные
      {
        const { t, j, before } = await three({ reportWaitMin: 0.025 }); // полторы секунды: на занятой машине «ждёт» должно успеть прочитаться
        await t.done("Альфа", "Альфа готова.");
        const held = [asked(t), !!reports(j)[0]?.wait];
        await until(() => asked(t) > before, 6000);
        await tick();
        ok("срок ожидания вышел, остальные ещё работают: отчёт уходит Джарвису сам, дольше настройки владельца не ждёт", () => {
          assert.deepEqual(held, [before, true]);
          assert.equal(asked(t), before + 1);
          assert.ok(t.last().includes("Альфа готова.") && t.last().includes("Ещё работают:"));
          assert.deepEqual(reports(j).map((r) => !!r.wait), [false]);
        });
        for (const r of t.c.runs.values()) r.stop();
      }

      // Владелец написал сам: накопленное едет с его репликой
      {
        const { t, j, before } = await three({});
        await t.done("Альфа", "Альфа готова.");
        const held = asked(t);
        await t.owner("Как там дела?");
        ok("владелец написал Джарвису, пока отчёт ждал остальных: отчёт приходит с его репликой, отдельного хода разбора нет", () => {
          assert.equal(held, before);
          assert.equal(asked(t), before + 1);
          assert.ok(t.last().includes("Как там дела?") && t.last().includes("Уже закончили исполнители:") && t.last().includes("Альфа готова."));
          assert.deepEqual(reports(j).map((r) => !!r.wait), [false]);
        });
        for (const r of t.c.runs.values()) r.stop();
      }

      // Оборванный запуск остальных не ждёт и забирает с собой то, что ждало
      {
        const { t, j, before } = await three({}, "inspect");
        await t.done("Альфа", "Альфа готова.");
        const held = asked(t);
        const sb = t.ses("Бета");
        init(sb, "w-cut");
        reply(sb, say("Смотрю вход."));
        const opened = t.sessions.length;
        sb.push({ type: "result", subtype: "error_max_turns", duration_ms: 10, num_turns: 25 });
        await until(() => t.sessions.length > opened);
        // разведку ядро не продолжает: короткий ход-отчёт без инструментов, потом отчёт «оборван»
        const atWrap = asked(t);
        const sw = t.sessions.at(-1)!;
        init(sw, "w-cut");
        reply(sw, say("Сделано: вход просмотрен наполовину."));
        await endTurn(sw);
        ok("оборванный запуск остальных не ждёт: его отчёт и ждавший отчёт уходят Джарвису сразу, третий ещё работает", () => {
          assert.equal(held, before);
          assert.equal(atWrap, before);
          assert.match(sw.prompts[0] ?? "", /^Сообщение ядра Jarvis, а не новое поручение: ход остановлен на пределе шагов/);
          assert.equal(asked(t), before + 1);
          assert.equal(t.worker("Гамма").status, "working");
          assert.ok(t.last().includes("Альфа готова.") && t.last().includes("статус: оборван, не закончил"));
          assert.deepEqual(reports(j).map((r) => !!r.wait), [false, false]);
        });
        for (const r of t.c.runs.values()) r.stop();
      }

      // Кто-то из исполнителей ждёт клика владельца: отчёт несёт строку о карточке и не ждёт
      {
        const { t, before } = await three({});
        const sb = t.ses("Бета");
        init(sb, "w-card");
        void sb.options.canUseTool("Bash", { command: "git push origin main --force" }, { signal: new AbortController().signal });
        await tick();
        const waits = t.worker("Бета").status;
        await t.done("Альфа", "Альфа готова.");
        ok("исполнитель ждёт клика владельца: отчёт соседа уходит сразу, со строкой «сейчас ждёт клика владельца»", () => {
          assert.equal(waits, "waiting");
          assert.equal(asked(t), before + 1);
          assert.ok(t.last().includes("Альфа готова."));
          assert.match(t.last(), /сейчас ждёт клика владельца/);
        });
        for (const r of t.c.runs.values()) r.stop();
      }

      // Владелец выключил ожидание, пока отчёт ждал
      {
        const { t, j, before } = await three({});
        await t.done("Альфа", "Альфа готова.");
        const held = asked(t);
        (t.set as Record<string, unknown>).reportWaitMin = 0;
        t.c.reportWaitChanged();
        await tick();
        ok("владелец выключил пачку отчётов (ноль): ждавший отчёт уходит Джарвису сейчас", () => {
          assert.deepEqual([held, asked(t)], [before, before + 1]);
          assert.deepEqual(reports(j).map((r) => !!r.wait), [false]);
        });
        for (const r of t.c.runs.values()) r.stop();
      }

      // Перезапуск ядра, пока отчёт ждал: и после штатного выключения, и после падения отчёт возвращает ящик (core/outbox.ts) —
      // хода он не начинает, лежит в ленте без пометки ожидания и уходит с первой репликой владельца один раз
      {
        const box = path.join(dir, "outbox-wait.json");
        const { t, j } = await three({}, "work", box);
        await t.done("Альфа", "Альфа готова.");
        // снимок журналов до выключения — как после падения ядра: в ленте отчёт с пометкой ожидания
        const crashed = [...t.c.runs.values()].map((r) => snap(r));
        t.c.shutdown();
        await tick();
        const boxed = () => {
          const value = JSON.parse(fs.readFileSync(box, "utf8"));
          return value.reports.length + value.inFlight.length;
        };
        ok("штатное выключение с ждущим отчётом: в carry разговора его нет, он лежит в ящике на диске один раз", () => {
          assert.equal(j.carry.filter((c) => c.includes("Альфа готова.")).length, 0);
          assert.equal(boxed(), 1);
        });
        const restart = () => {
          const again = multiSdk();
          const c2 = new Control({
            emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
            settings: () => fakeSettings({ reportWaitMin: 5 }), query: again.q, persist: false, reportGapMs: 0, outboxFile: box,
          });
          c2.restoreAll(crashed);
          return { again, c2 };
        };
        const { again, c2 } = restart();
        const back = c2.jarvis();
        ok("после перезапуска отчёт из ящика лежит в ленте один раз без пометки, ждёт владельца, модель не зовётся", () => {
          assert.ok(crashed.some((s: any) => s.items.some((x: any) => x.k === "report" && x.wait)));
          assert.deepEqual(reports(back).map((r) => !!r.wait), [false]);
          assert.equal(c2.leads.senior.waitingReports, 1);
          assert.equal(again.sessions.length, 0);
          assert.ok(back.items.some((x) => x.k === "note" && x.text.includes("получит их с твоим следующим сообщением")));
        });
        c2.sendJarvis("Что там?");
        await tick();
        ok("первая реплика после перезапуска отдаёт отчёт один раз, до подтверждения запись остаётся", () => {
          const p = again.sessions[0]!.prompts.at(-1) ?? "";
          assert.equal(p.split("Альфа готова.").length - 1, 1);
          assert.match(p, /До перезапуска ядра закончили исполнители, их отчёты ты ещё не разбирал:/);
          assert.equal(boxed(), 1);
        });
        await endTurn(again.sessions[0]!);
        ok("итог с UUID сообщения подтверждает доставку и завершает разбор", () => assert.equal(boxed(), 0));
        const { again: third, c2: c3 } = restart();
        ok("второй перезапуск с теми же журналами отчёта не возвращает: доставлен один раз", () => {
          assert.equal(c3.leads.senior.waitingReports, 0);
          assert.equal(third.sessions.length, 0);
        });
        for (const r of [...t.c.runs.values(), ...c2.runs.values(), ...c3.runs.values()]) r.stop();
      }

      ok("ожидание пачки отчётов — целые минуты от 0 до 30: ноль выключает, дробное, отрицательное и больше потолка не принимаются", () => {
        for (const good of [0, 1, 5, REPORT_WAIT_MAX]) assert.ok(validReportWait(good));
        for (const bad of [-1, 2.5, REPORT_WAIT_MAX + 1, "5", null, undefined, Number.NaN]) assert.ok(!validReportWait(bad));
        assert.equal(DEFAULT_SETTINGS.reportWaitMin, 0);
      });
      // self_config поле не меняет: правка настроек от Джарвиса его не несёт
      {
        const patches: any[] = [];
        const { sessions, q } = multiSdk();
        const c = new Control({
          emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
          settings: () => fakeSettings(), applySettings: async (p: any) => (patches.push(p), fakeSettings()), query: q, persist: false, reportGapMs: 0,
        });
        c.sendJarvis("Настрой себя");
        await tick();
        init(sessions[0]!, "j-cfg");
        await jarvisTools(sessions[0]!).self_config.handler({ autoChainLimit: 1, reportWaitMin: 20 } as any, {});
        ok("self_config: ожидание пачки отчётов Джарвис не меняет — поля в правке настроек нет", () => assert.deepEqual(patches.at(-1), { autoChainLimit: 1 }));
        // предел шагов исполнителя — тоже только владелец: поднять себе предел Джарвис не может (docs/boundaries/workers.md)
        await jarvisTools(sessions[0]!).self_config.handler({ autoChainLimit: 1, workerTurns: 1000 } as any, {});
        ok("self_config: предел шагов исполнителя Джарвис не меняет — поля в правке настроек нет", () => assert.deepEqual(patches.at(-1), { autoChainLimit: 1 }));
        for (const r of c.runs.values()) r.stop();
      }
    }

    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Штатное выключение ядра, пока отчёт ждёт Джарвиса; ожидание сброса лимита и таймер сброса ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-off-"));
    const projs = [{ id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned" }] as any[];
    const deps = (q: any) => ({
      emit: () => undefined,
      projects: () => projs,
      liveState: () => ({}),
      searchSessions: () => "",
      buildPages: async () => "",
      onRateLimit: () => undefined,
      settings: () => fakeSettings(),
      query: q,
      persist: false, reportGapMs: 0, outboxFile: path.join(dir, "outbox.json"),
    });
    const { sessions, q } = multiSdk();
    const c = new Control(deps(q));
    const j = c.sendJarvis("Запусти пять задач");
    await tick();
    const js = sessions[0]!;
    init(js, "j-1");
    for (let i = 1; i <= 5; i++) await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role: "inspect", task: `Задача номер ${i} для разведки` }, {});
    reply(js, say("Отправил."));
    await tick();
    const workers = [...c.runs.values()].filter((r) => r.kind === "worker");
    // первый закончил, пока Джарвис ещё не закончил свой ход: отчёт ждёт его. Потом лимит подписки исчерпан, и владелец
    // пишет первому — тот ждёт сброса; остальные четверо работают
    init(sessions[1]!, "w-1");
    reply(sessions[1]!, say("Итог первого: готово."));
    await endTurn(sessions[1]!);
    c.quota.set("claude", Date.now() + 3600e3);
    c.sendRun(workers[0]!.id, "Ещё шаг");
    const before = sessions.length;
    c.shutdown();
    await tick();
    ok("штатное выключение не отпускает ждущих старта и не шлёт отчёты в умирающий разговор", () => {
      assert.equal(sessions.length, before);
      assert.deepEqual(workers.map((w) => w.status), ["queued", "stopped", "stopped", "stopped", "stopped"]);
      assert.equal(js.prompts.length, 1);
      assert.equal(snap(workers[0]!).held, "Ещё шаг");
    });
    const again = multiSdk();
    const c2 = new Control(deps(again.q));
    c2.restoreAll([snap(j), ...workers.map(snap)]);
    ok("после перезапуска Джарвис знает, кого прервали, чей отчёт не разобран и кто ждал старта и не стартовал", () => {
      const note = c2.jarvis().carry.join("\n");
      assert.match(note, /остановило исполнителей посреди работы/);
      assert.ok(note.includes(`#/r/${workers[1]!.id}`) && note.includes(`#/r/${workers[4]!.id}`));
      // неразобранный отчёт — в ящике, а не в carry: уйдёт с первой репликой владельца (доставку проверяет блок пачки отчётов)
      assert.ok(!note.includes("Итог первого: готово."));
      assert.equal(c2.leads.senior.waitingReports, 1);
      assert.match(note, /ждали старта и не стартовали — #\/r\/\w+ «Задача номер 1/);
      assert.equal(again.sessions.length, 0);
    });
    c2.sendRun(workers[0]!.id, "Запускайся");
    await tick();
    ok("сообщение, ждавшее старта, не теряется: уходит исполнителю вместе с первым сообщением после перезапуска", () =>
      assert.equal(again.sessions.at(-1)!.prompts.at(-1), "Ещё шаг\n\nЗапускайся"));

    // Ожидание сброса лимита: продолжение стоит, новый запуск — отказ; в момент сброса таймер отпускает ждущего сам
    const m = multiSdk();
    const c3 = new Control(deps(m.q));
    const pair = [1, 2].map((i) => c3.startWorker({ projectId: "doc:orion", task: `Работа ${i}`, model: "claude-haiku-5-5", mode: "default" }));
    await tick();
    init(m.sessions[1]!, "x-2");
    reply(m.sessions[1]!, say("Готово."));
    await endTurn(m.sessions[1]!);
    c3.quota.set("claude", Date.now() + 1500); // запас: на занятой машине проверки ниже должны успеть до сброса
    c3.sendRun(pair[1]!.id, "Ещё шаг");
    await tick();
    const view = c3.list().find((v) => v.id === pair[1]!.id)!;
    const refused = (() => {
      try {
        c3.startWorker({ projectId: "doc:orion", task: "Новая работа", model: "claude-haiku-5-5", mode: "default" });
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    })();
    ok("лимит подписки исчерпан: сообщение свободному исполнителю ставит его ждать сброса с причиной, новый запуск — отказ", () => {
      assert.deepEqual(pair.map((w) => w.status), ["working", "queued"]);
      assert.ok(!m.sessions[1]!.prompts.includes("Ещё шаг"));
      assert.match(view.queuedWhy ?? "", /^ждёт сброса лимита \(Лимит подписки .+ исчерпан\): ядро запустит его само сразу после сброса$/);
      assert.equal(view.blockedBy, undefined);
      assert.ok(pair[1]!.items.some((x) => x.k === "note" && x.text.startsWith("Ещё не стартовал: ждёт сброса лимита")));
      assert.match(refused, /исчерпан — запуски на её моделях до сброса не стартуют/);
    });
    // Пока ждёт сброса — владелец дописывает: сообщение копится к ждущему, процесс его не получает
    c3.sendRun(pair[1]!.id, "и ещё уточнение");
    await tick();
    ok("ждущий сброса лимита принимает сообщение владельца и не стартует", () => {
      assert.equal(pair[1]!.status, "queued");
      assert.ok(!m.sessions[1]!.prompts.some((p) => p.includes("уточнение")));
    });
    // Ни одной смены состояния после сброса: стартует только по таймеру сброса
    await until(() => pair[1]!.status === "working", 6000);
    await tick();
    ok("в момент сброса лимита ждущий стартует сам, без смены состояния других запусков: оба сообщения дошли одним в тот же процесс", () => {
      assert.equal(pair[1]!.status, "working");
      assert.equal(m.sessions.length, 2);
      assert.equal(m.sessions[1]!.prompts.at(-1), "Ещё шаг\n\nи ещё уточнение");
      assert.equal(c3.list().find((v) => v.id === pair[1]!.id)!.queuedWhy, undefined);
    });
    // Обратная сторона: лимит не исчерпан — таймера нет, свободный исполнитель стартует сразу
    reply(m.sessions[1]!, say("Сделал."));
    await endTurn(m.sessions[1]!);
    c3.sendRun(pair[1]!.id, "И ещё");
    await tick();
    ok("без исчерпанного лимита свободный исполнитель стартует сразу и таймера сброса нет", () => {
      assert.equal(pair[1]!.status, "working");
      assert.equal((c3 as any).wakeTimer, null);
    });

    for (const r of [...c.runs.values(), ...c2.runs.values(), ...c3.runs.values()]) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Основной отчёт посреди хода и отчёт в ленте ведущего (план автопересменки, шаг 2) ----------
  // #/r/22b3d873, 02.12: отчёт на 4071 знак, реплика на 169, две команды и финал на 822 со ссылкой «выше» — ведущему
  // ушёл только финал. Отчёт уходил модели сообщением без следа в ленте: «прошлый отчёт» владелец не находил.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-report-body-"));
    const projs = [{ id: "doc:lab", name: "Lab", path: dir, kind: "documents", status: "active" }] as any[];
    const { sessions, q } = multiSdk();
    const SECRET = "ЗНАЧЕНИЕ-ХРАНИЛИЩА-4471";
    setVaultSecrets([SECRET]);
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ autoChainLimit: 10 }), query: q, persist: false, reportGapMs: 0,
    });
    const j = c.sendJarvis("Проверь мастерскую");
    await tick();
    const js = sessions[0]!;
    init(js, "rb-j1");
    const turn = async (task: string, parts: [string, ...string[]][]) => {
      await jarvisTools(js).dispatch_worker.handler({ project: "Lab", role: "work", task }, {});
      reply(js, say("Отправил."));
      await endTurn(js);
      const ws = sessions.at(-1)!;
      init(ws, `rb-${task.length}`);
      let n = 0;
      for (const [text, ...tools] of parts) {
        reply(ws, say(text), ...tools.map((id) => use(id)));
        for (const id of tools) ws.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `${id}`, content: "ok" }] } });
        n++;
      }
      await endTurn(ws);
      await tick();
      const p = js.prompts.at(-1)!;
      reply(js, say("Принял."));
      await endTurn(js);
      return { p, n };
    };
    const main = `ОСНОВНОЙ-ОТЧЁТ: три теста прошли. ${words("подробность", 4000)} ключ ${SECRET}`;
    const a = await turn("Три теста мастерской", [[main], ["Коммичу и проверяю сборку.", "b1", "b2"], [`ИТОГ: ${words("коротко", 800)} Подробности — выше.`]]);
    ok("отчёт с длинной репликой посреди хода и коротким финалом несёт обе части: основной текст, потом финал", () => {
      const i = a.p.indexOf("ОСНОВНОЙ-ОТЧЁТ");
      assert.ok(i > 0 && i < a.p.indexOf("ИТОГ:"));
      assert.ok(!a.p.includes("Коммичу и проверяю сборку"), "короткая промежуточная реплика не входит");
      assert.ok(!a.p.includes(SECRET) && a.p.includes("ключ [ключ]"), "маскировка — как у отчёта");
      assert.ok(!a.p.includes("середина сокращена"), "вместе — меньше предела 6000");
    });
    const b = await turn("Мелкая правка мастерской", [[`ПРОМЕЖУТОК: ${words("смотрю", 500)}`, "c1"], [`ФИНАЛ: ${words("готово", 400)}`]]);
    ok("короткий финал без длинной реплики посреди хода — как раньше: только финал", () => {
      assert.match(b.p, /ФИНАЛ:/);
      assert.ok(!b.p.includes("ПРОМЕЖУТОК"));
    });
    const reports = j.items.filter((x) => x.k === "report") as Extract<RunItem, { k: "report" }>[];
    const workers = [...c.runs.values()].filter((r) => r.kind === "worker");
    ok("отчёт исполнителя виден в ленте ведущего отдельным элементом: тот же текст, что ушёл модели, ссылка на запуск", () => {
      assert.equal(reports.length, 2);
      assert.deepEqual(reports.map((r) => r.from), workers.map((w) => w.id));
      assert.equal(reports[0]!.title, "Lab: Три теста мастерской");
      assert.ok(a.p.startsWith(reports[0]!.text) && b.p.startsWith(reports[1]!.text));
      assert.match(reports[0]!.text, /^\[Отчёт исполнителя #\/r\/\w+ · Lab · «Три теста мастерской»[\s\S]*ОСНОВНОЙ-ОТЧЁТ[\s\S]*ИТОГ:/);
      assert.ok(!reports[0]!.text.includes(SECRET));
    });
    // Отчёт, который едет с репликой владельца, тоже виден в ленте — перед репликой
    await jarvisTools(js).dispatch_worker.handler({ project: "Lab", role: "inspect", task: "Посмотри журнал мастерской" }, {});
    reply(js, say("Отправил разведку."));
    const ws = sessions.at(-1)!;
    init(ws, "rb-w3");
    reply(ws, say("ЖУРНАЛ: чисто."));
    await endTurn(ws);
    await tick();
    c.sendJarvis("Что там?");
    await endTurn(js);
    await tick();
    const items = j.items;
    const at = items.findIndex((x) => x.k === "report" && x.text.includes("ЖУРНАЛ: чисто."));
    ok("отчёт, который уехал с репликой владельца, — в ленте перед этой репликой", () => {
      assert.ok(at > 0);
      assert.ok(items.findIndex((x, i) => i > at && x.k === "user" && x.text === "Что там?") > at);
    });
    for (const r of c.runs.values()) r.stop();
    setVaultSecrets([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
