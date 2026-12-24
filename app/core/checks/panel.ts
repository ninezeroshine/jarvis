// Меню запуска и выделение в панели, Проводник, полный шаг запуска.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { maskVault, setVaultSecrets } from "../redact.ts";
import { MESSAGE_MAX } from "../control.ts";
import { appendQuote } from "../../web/src/lib/insert.ts";
import * as sel from "../../web/src/lib/selection.ts";
import * as menu from "../../web/src/lib/menu.ts";
import { SENIOR, ctxWindowOf, diffRuns, heavyTalk, leadName, queueAnn, sessionWindow, shownAnn } from "../../web/src/lib/derive.ts";
import { STEP, savedOutputFile, stepFor } from "../transcript.ts";
import { openProjectFolder, projectDirProblem, setPlaces, type Launch } from "../folders.ts";
import { paths } from "../paths.ts";
import path from "node:path";
import { ok } from "./kit.ts";

export async function panel() {
  ok("имя ведущего: без снимка ядра помощник — просто «Помощник»; закрытым он назван, только когда ядро его не прислало", () => {
    const leads = [{ id: "a1", name: "Лев" }] as unknown as Parameters<typeof leadName>[1];
    assert.deepEqual([leadName("a1", leads), leadName("b2", leads), leadName("a1", null)], ["Лев", "закрытый помощник", "Помощник"]);
    for (const l of [leads, null]) assert.equal(leadName(SENIOR, l), "Джарвис");
  });

  ok("остров без ядра зовёт открыть ярлык под тем именем, под которым его создаёт установщик", () => {
    const link = /Join-Path \$root "(.+)\.lnk"/.exec(fs.readFileSync(path.join(paths.code, "install.ps1"), "utf8"))![1];
    assert.ok(fs.readFileSync(path.join(paths.code, "app", "web", "src", "shell.tsx"), "utf8").includes(`Открой ярлык «${link}»`), link);
  });

  // ---------- объявления острова (web/src/lib/derive.ts): что показано и что вытесняется ----------
  {
    type A = Parameters<typeof queueAnn>[1] & { t: string };
    const put = (...list: A[]) => list.reduce<A[]>((acc, a) => queueAnn(acc, a), []);
    const names = (list: A[]) => list.map((x) => x.t);
    const fail: A = { t: "не сохранилось", tone: "coral" };
    const plain = (n: number): A => ({ t: `событие ${n}`, tone: "lime" });
    ok("остров: ошибка действия видна, пока жива, и обычные события её не вытесняют; тревога памяти ответы не закрывает", () => {
      assert.equal(shownAnn(put(fail, plain(1)))!.t, "не сохранилось");
      assert.equal(shownAnn(put(plain(1), plain(2)))!.t, "событие 2");
      const heavy: A = { t: "память", tone: "coral", action: "pause-heavy" };
      assert.equal(shownAnn(put(heavy, plain(1)))!.t, "событие 1");
      assert.equal(shownAnn(put(heavy))!.t, "память");
      assert.deepEqual(names(put(fail, plain(1), plain(2), plain(3), plain(4), plain(5))), ["не сохранилось", "событие 2", "событие 3", "событие 4", "событие 5"]);
      assert.equal(shownAnn([]), undefined);
    });
    ok("остров: об одном падении — одно объявление, от ядра (с проектом), в любом порядке прихода; без слов ядра остаётся своё", () => {
      const core: A = { t: "упал · Проект", tone: "coral", href: "#/r/1" };
      const own: A = { t: "упал", tone: "coral", href: "#/r/1", brief: true };
      assert.deepEqual(names(put(core, own)), ["упал · Проект"]);
      assert.deepEqual(names(put(own, core)), ["упал · Проект"]);
      assert.deepEqual(names(put(own)), ["упал"]);
      // другой запуск и другой повод того же запуска — отдельные объявления
      assert.deepEqual(names(put(core, { ...own, href: "#/r/2" }, { ...own, tone: "amber" })), ["упал · Проект", "упал", "упал"]);
    });
    ok("остров: карточку вытесняет только слово ядра о ней же: будильник на вкладке помощника и опрос того же запуска её не снимают", () => {
      const view = (o: object) => ({ id: "r", kind: "worker", title: "Разведка", lead: "h", parentRunId: null, status: "working", pending: 0, survey: null, error: null, ...o }) as any;
      const news = (was: object, now: object) => diffRuns([view(was)], [view(now)], [{ id: "h", name: "Пятница" }] as any).map((a): A => ({ ...a, t: a.title }));
      const both = (a: A, b: A) => [names(put(a, b)), names(put(b, a)).reverse()];
      const lead = { kind: "jarvis" };
      const [card] = news(lead, { ...lead, pending: 1 }) as [A];
      const alarm: A = { t: "Будильник: остановлено 2 · Пятница", tone: "amber", href: "#/a/h" };
      assert.equal(card.href, alarm.href);
      for (const q of both(alarm, card)) assert.deepEqual(q, [alarm.t, "Нужно твоё решение"]);
      const [fell] = news(lead, { ...lead, status: "error" }) as [A];
      const lost: A = { t: "Отчёт агента не разобран · Пятница", tone: "coral", href: "#/a/h" };
      for (const q of both(lost, fell)) assert.deepEqual(q, [lost.t, "Запуск упал"]);
      // запуск владельца: о его карточке ядро молчит, а опрос даёт тот же адрес и тон
      const [own] = news({}, { pending: 1 }) as [A];
      const [sheet] = news({}, { survey: { id: "s", title: "Вид", count: 2 } }) as [A];
      for (const q of both(sheet, own)) assert.deepEqual(q, ["Опрос ждёт твоих ответов", "Нужно твоё решение"]);
      // обратная сторона: о карточке порученного исполнителя и о падении любого ядро говорит само — остаётся одно
      const [asked] = news({ parentRunId: "j" }, { parentRunId: "j", pending: 1 }) as [A];
      const core: A = { t: "Агент ждёт решения · Проект", tone: "amber", href: "#/r/r" };
      for (const q of both(core, asked)) assert.deepEqual(q, [core.t]);
      const [down] = news({}, { status: "error" }) as [A];
      const coreDown: A = { t: "Запуск упал · Проект", tone: "coral", href: "#/r/r" };
      for (const q of both(coreDown, down)) assert.deepEqual(q, [coreDown.t]);
    });
  }

  // ---------- окно контекста и тяжёлый разговор (web/src/lib/derive.ts) ----------
  {
    const snap = { contextWindow: 1000, runs: [{ sessionId: "s1", ctxWindow: 400 }, { sessionId: "s2", ctxWindow: null }] } as any;
    const heavy = (heavyCtx?: number) => ({ settings: { autoHandoff: { enabled: true, minCtx: 1, heavyCtx } } }) as any;
    ok("окно контекста — модели запуска, без него общее из снимка, без снимка неизвестно; тяжёлый разговор — по порогу владельца, 0 — не подсвечивать", () => {
      assert.deepEqual([ctxWindowOf(snap.runs[0], snap), ctxWindowOf(snap.runs[1], snap), ctxWindowOf(null, null)], [400, 1000, null]);
      assert.deepEqual([sessionWindow("s1", snap), sessionWindow("s2", snap), sessionWindow("чужая", snap)], [400, 1000, 1000]);
      assert.deepEqual([heavyTalk(450, heavy(450)), heavyTalk(449, heavy(450)), heavyTalk(900, heavy(0)), heavyTalk(900, heavy()), heavyTalk(900, null)], [true, false, false, false, false]);
    });
  }

  // ---------- меню элемента (web/src/lib/menu.ts): состав по состоянию, второе нажатие, родное меню ----------
  {
    const calls: string[] = [];
    const env = (over: Partial<menu.MenuEnv> = {}): menu.MenuEnv => ({
      here: "#/",
      go: (h) => calls.push(`go ${h}`),
      newTab: (h) => calls.push(`tab ${h}`),
      url: (h) => `http://127.0.0.1:4780/${h}`,
      projectName: (id) => (id === "doc:jarvis" ? "Jarvis" : String(id)),
      stop: (id) => calls.push(`stop ${id}`),
      interrupt: (id) => calls.push(`interrupt ${id}`),
      writeTo: (id) => calls.push(`write ${id}`),
      openJarvis: () => calls.push("jarvis"),
      ask: (t) => calls.push(`ask ${t}`),
      setStatus: (id, s) => calls.push(`status ${id} ${s}`),
      newSession: (id) => calls.push(`new ${id}`),
      addWaiting: (t) => calls.push(`wait ${t}`),
      sessions: () => [1, 2, 3, 4].map((i) => ({ id: `s${i}`, title: `Сессия ${i}`, when: "час назад" })),
      reply: () => "Готово: сборка зелёная.",
      ...over,
    });
    const items = (es: menu.MenuEntry[]) => es.filter((x): x is menu.MenuItem => x.kind === "item");
    const ids = (es: menu.MenuEntry[]) => items(es).map((x) => x.id);
    const pick = (es: menu.MenuEntry[], id: string) => items(es).find((x) => x.id === id)!;
    const run = (o: Record<string, unknown> = {}) =>
      ({ id: "r1", kind: "worker", title: "Разведка", cwd: "C:\\Users\\me\\Documents\\Jarvis", projectId: "doc:jarvis", status: "idle", pending: 0, survey: null, sessionId: "sess-1", ...o }) as any;

    ok("меню запуска: у остановленного нет «Остановить» и «Прервать», остальное на месте", () => {
      const m = menu.MENUS.run(run({ status: "stopped" }), env());
      assert.ok(!ids(m).includes("stop") && !ids(m).includes("interrupt"));
      for (const id of ["open", "newtab", "write", "copy-reply", "copy-link", "copy-cwd", "project", "history", "ask"]) assert.ok(ids(m).includes(id), id);
      assert.equal(pick(m, "copy-link").copy, "http://127.0.0.1:4780/#/r/r1");
    });
    ok("меню запуска: «Остановить» у работающего и ждущего, только со вторым нажатием", () => {
      for (const status of ["working", "waiting", "idle", "queued", "error"]) assert.ok(ids(menu.MENUS.run(run({ status }), env())).includes("stop"), status);
      assert.ok(ids(menu.MENUS.run(run({ status: "working" }), env())).includes("interrupt"));
      assert.ok(!ids(menu.MENUS.run(run({ status: "idle" }), env())).includes("interrupt"));
      const stop = pick(menu.MENUS.run(run({ status: "working" }), env()), "stop");
      assert.ok(stop.confirm && stop.danger);
      const first = menu.press(null, stop);
      assert.deepEqual(first, { armed: "stop", fire: false });
      assert.deepEqual(menu.press(first.armed, stop), { armed: null, fire: true });
      // взведённый «Остановить» не срабатывает от другого пункта, а обычный пункт идёт с первого нажатия
      const copy = pick(menu.MENUS.run(run(), env()), "copy-cwd");
      assert.deepEqual(menu.press("stop", copy), { armed: null, fire: true });
    });
    ok("меню запуска: «Ответить на опрос» у стоящего с листом, «Открыть решение» при карточке", () => {
      const sheetRun = run({ status: "stopped", survey: { id: "sv", title: "Пункты", count: 3 } });
      assert.ok(ids(menu.MENUS.run(sheetRun, env())).includes("survey"));
      assert.ok(!ids(menu.MENUS.run({ ...sheetRun, status: "working" }, env())).includes("survey"));
      assert.ok(ids(menu.MENUS.run(run({ pending: 1, status: "waiting" }), env())).includes("decision"));
      assert.ok(!ids(menu.MENUS.run(run(), env())).includes("decision"));
    });
    ok("меню запуска: на своей странице нет «Открыть»; отчёт грузится — пункт без действия, отчёта нет — пункта нет", () => {
      const m = menu.MENUS.run(run(), env({ here: "#/r/r1" }));
      assert.ok(!ids(m).includes("open") && !ids(m).includes("newtab"));
      const loading = pick(menu.MENUS.run(run(), env({ reply: () => undefined })), "copy-reply");
      assert.ok(loading.copy === undefined && !loading.run && /загружаю/.test(loading.note!));
      assert.ok(!ids(menu.MENUS.run(run(), env({ reply: () => null }))).includes("copy-reply"));
    });
    ok("меню разговора Джарвиса: открыть и скопировать ответ — без остановки, «написать исполнителю» и ссылки", () => {
      const m = menu.MENUS.run(run({ kind: "jarvis", status: "working" }), env());
      assert.deepEqual(ids(m), ["open", "copy-reply"]);
    });
    ok("пункты запуска зовут те же действия владельца", () => {
      calls.length = 0;
      const m = menu.MENUS.run(run({ status: "working" }), env());
      for (const id of ["open", "write", "interrupt", "stop", "project", "history"]) pick(m, id).run!();
      assert.deepEqual(calls, ["go #/r/r1", "write r1", "interrupt r1", "stop r1", "go #/p/doc%3Ajarvis", "go #/s/sess-1"]);
    });

    const proj = (o: Record<string, unknown> = {}) => ({ id: "doc:jarvis", name: "Jarvis", path: "C:\\Users\\me\\Documents\\Jarvis", kind: "documents", status: "active", ...o }) as any;
    ok("меню проекта: статус группой с одной отметкой, три последние сессии, клик по своему статусу ничего не шлёт", () => {
      calls.length = 0;
      const m = menu.MENUS.project(proj({ status: "paused" }), env());
      const radio = items(m).filter((x) => x.checked !== undefined);
      assert.deepEqual(radio.map((x) => `${x.id}:${x.checked}`), ["status-pinned:false", "status-active:false", "status-paused:true", "status-archived:false"]);
      assert.equal(items(m).filter((x) => x.id.startsWith("session-")).length, 3);
      pick(m, "status-paused").run!();
      pick(m, "status-archived").run!();
      pick(m, "new").run!();
      assert.deepEqual(calls, ["status doc:jarvis archived", "new doc:jarvis"]);
      assert.ok(m.some((x) => x.kind === "group" && x.label === "Статус"));
    });
    ok("меню проекта: у группы нет новой сессии, без папки нет пути, на странице проекта нет «Открыть»", () => {
      assert.ok(!ids(menu.MENUS.project(proj({ kind: "group" }), env())).includes("new"));
      assert.ok(!ids(menu.MENUS.project(proj({ path: null }), env())).includes("copy-path"));
      assert.ok(!ids(menu.MENUS.project(proj(), env({ here: "#/p/doc%3Ajarvis" }))).includes("open"));
      assert.ok(!menu.MENUS.project(proj(), env({ sessions: () => [] })).some((x) => x.kind === "group" && x.label === "Последние сессии"));
    });

    ok("меню сообщения: «вернуть в поле» только у реплики с возвратом, «процитировать» — только когда на экране есть поле этой ленты", () => {
      const user = menu.MENUS.message({ k: "user", id: "u", runId: "r1", text: "Сделай меню. Потом проверь.", reuse: () => calls.push("reuse") }, env());
      assert.ok(ids(user).includes("reuse") && !ids(user).includes("quote"));
      const quoted: string[] = [];
      const reply = menu.MENUS.message({ k: "text", id: "x", runId: "r1", text: "Строка 1\nСтрока 2" }, env({ quote: (id) => (id === "r1" ? (t) => quoted.push(t) : undefined) }));
      assert.ok(!ids(reply).includes("reuse"));
      pick(reply, "quote").run!();
      assert.deepEqual(quoted, ["> Строка 1\n> Строка 2"]);
      assert.equal(pick(reply, "copy-quote").copy, "> Строка 1\n> Строка 2");
      assert.ok(!ids(menu.MENUS.message({ k: "text", id: "x", runId: "r2", text: "a" }, env({ quote: (id) => (id === "r1" ? () => undefined : undefined) }))).includes("quote"));
    });
    ok("«Задачей в «От тебя»»: первая фраза в раздел «Жду», не длиннее 120 знаков", () => {
      calls.length = 0;
      pick(menu.MENUS.message({ k: "user", id: "u", runId: "r1", text: "Сделай **меню**. Потом проверь." }, env()), "task").run!();
      assert.deepEqual(calls, ["wait Сделай меню."]);
      const long = menu.taskText("а".repeat(300));
      assert.equal(long.length, 120);
      assert.ok(long.endsWith("…"));
    });
    ok("выделенный текст: свои пункты над пунктами элемента, цитата — только при поле ленты", () => {
      assert.deepEqual(menu.selectionItems("кусок", "r1", env()).map((x) => x.id), ["sel-copy", "sel-task"]);
      assert.deepEqual(menu.selectionItems("кусок", "r1", env({ quote: () => () => undefined })).map((x) => x.id), ["sel-copy", "sel-quote", "sel-task"]);
      // длинное выделение копируется целиком, цитата выключена со словами, а не обрезана
      const big = "а".repeat(sel.QUOTE_MAX + 1);
      const items = menu.selectionItems(big, "r1", env({ quote: () => () => undefined }));
      assert.equal(items.find((x) => x.id === "sel-copy")!.copy, big);
      const q = items.find((x) => x.id === "sel-quote")!;
      assert.equal(q.run, undefined);
      assert.match(q.note!, /Выделено 6001 знаков, для цитаты — до 6000/);
    });

    // ---------- плашка выделенного текста (web/src/lib/selection.ts) ----------
    ok("плашка выделения: цитата — каждая строка с «> », абзацы в одной цитате, отступ кода цел, переводы строк Windows", () => {
      assert.equal(sel.quoteText("одна строка"), "> одна строка");
      assert.equal(sel.quoteText("\n\nпервый абзац\n\nвторой\n  - пункт\n\n"), "> первый абзац\n>\n> второй\n>   - пункт");
      assert.equal(sel.quoteText("    const x = 1;\r\n    return x;"), ">     const x = 1;\n>     return x;");
    });
    ok("плашка выделения: набор по месту — с полем ленты три действия, без поля только «Копировать»; новое действие — запись в списке", () => {
      assert.deepEqual(sel.selectionActions("кусок", { reply: true }).map((x) => x.action.id), ["reply", "explain", "copy"]);
      assert.deepEqual(sel.selectionActions("кусок", { reply: false }).map((x) => x.action.id), ["copy"]);
      assert.ok(sel.selectionActions("кусок", { reply: true }).every((x) => !x.off));
      assert.deepEqual(sel.SELECTION_ACTIONS.map((a) => a.label), ["Ответить", "Объясни проще", "Копировать"]);
    });
    ok("плашка выделения: тексты действий — цитата, просьба объяснить под цитатой, копия как выделено", () => {
      const by = (id: string) => sel.SELECTION_ACTIONS.find((a) => a.id === id)!;
      const s = "выдача блока в материале\nпревышает 50 тыс. знаков";
      assert.equal(by("reply").text(s), "> выдача блока в материале\n> превышает 50 тыс. знаков");
      assert.equal(by("explain").text(s), "> выдача блока в материале\n> превышает 50 тыс. знаков\n\nОбъясни простыми словами, что здесь имеется в виду.");
      assert.equal(by("copy").text(s), s);
    });
    ok("плашка выделения: сверх предела «Ответить» и «Объясни проще» выключены со словами, «Копировать» работает; на пределе — всё", () => {
      const over = sel.selectionActions("я".repeat(sel.QUOTE_MAX + 1), { reply: true });
      assert.deepEqual(over.map((x) => [x.action.id, !!x.off]), [["reply", true], ["explain", true], ["copy", false]]);
      assert.match(over[0]!.off!, /Выдели меньше или скопируй/);
      assert.ok(sel.selectionActions("я".repeat(sel.QUOTE_MAX), { reply: true }).every((x) => !x.off));
      // самое длинное сообщение «Объясни проще» укладывается в предел ядра на сообщение владельца
      const worst = sel.SELECTION_ACTIONS.find((a) => a.id === "explain")!.text("я\n".repeat(sel.QUOTE_MAX / 2));
      assert.ok(worst.length < MESSAGE_MAX, String(worst.length));
    });
    ok("плашка выделения: место — над выделением, у верха — под ним, выше окна — у строки конца, у края прижата, вне ленты — нет", () => {
      const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
      const base = { view: box(0, 0, 1000, 800), w: 200, h: 36, vw: 1000, vh: 800 };
      assert.deepEqual(sel.placeBar({ ...base, whole: box(400, 300, 600, 340), end: box(400, 320, 600, 340) }), { left: 400, top: 256, side: "above" });
      assert.deepEqual(sel.placeBar({ ...base, whole: box(400, 20, 600, 60), end: box(400, 40, 600, 60) }), { left: 400, top: 68, side: "below" });
      // выделение выше окна: опора — строка конца, под ней
      assert.deepEqual(sel.placeBar({ ...base, whole: box(100, -500, 900, 760), end: box(100, 400, 300, 420) }), { left: 100, top: 428, side: "below" });
      // строка конца у самого низа: над ней
      assert.deepEqual(sel.placeBar({ ...base, whole: box(100, -500, 900, 790), end: box(100, 770, 300, 790) }), { left: 100, top: 726, side: "above" });
      // у края окна прижата внутрь, не ближе 8 px
      assert.equal(sel.placeBar({ ...base, whole: box(0, 300, 40, 320), end: box(0, 300, 40, 320) })!.left, 8);
      assert.equal(sel.placeBar({ ...base, whole: box(960, 300, 1000, 320), end: box(960, 300, 1000, 320) })!.left, 792);
      // верх ленты ниже верха окна (шапка): «над» считается от ленты
      assert.equal(sel.placeBar({ ...base, view: box(0, 100, 1000, 800), whole: box(400, 120, 600, 140), end: box(400, 120, 600, 140) })!.side, "below");
      // выделение прокручено за пределы ленты — плашки нет
      assert.equal(sel.placeBar({ ...base, view: box(0, 100, 1000, 800), whole: box(400, 20, 600, 90), end: box(400, 70, 600, 90) }), null);
    });
    ok("поле ввода: цитата дописывается после набранного через пустую строку, после неё пустая строка и курсор", () => {
      assert.deepEqual(appendQuote("", "> a"), { value: "> a\n\n", caret: 5 });
      assert.deepEqual(appendQuote("уже набрал  \n", "> a"), { value: "уже набрал\n\n> a\n\n", caret: 17 });
      assert.equal(appendQuote(appendQuote("", "> a").value, "> b").value, "> a\n\n> b\n\n");
    });

    const tool = (t: Record<string, unknown>, o: Record<string, unknown> = {}) =>
      ({ t: { k: "tool", id: "s", t: 0, name: "Bash", target: "npm run check", status: "ok", ...t }, runId: "r1", label: "команда", sessionId: "sess-1", open: false, ...o }) as menu.ToolSubject;
    ok("меню шага: команду и путь копирует только целыми, вывод — с пометкой, когда он обрезан", () => {
      assert.equal(pick(menu.MENUS.tool(tool({}), env()), "copy-cmd").copy, "npm run check");
      assert.ok(!ids(menu.MENUS.tool(tool({ target: "x".repeat(menu.TARGET_CUT) }), env())).includes("copy-cmd"));
      assert.ok(!ids(menu.MENUS.tool(tool({ name: "Read", target: "src/a.ts" }), env())).includes("copy-path"));
      assert.equal(pick(menu.MENUS.tool(tool({ name: "Read", target: "src/a.ts", origin: { kind: "file", text: "C:\\p\\src\\a.ts" } }), env()), "copy-path").copy, "C:\\p\\src\\a.ts");
      assert.equal(pick(menu.MENUS.tool(tool({ preview: "ok" }), env()), "copy-out").note, undefined);
      assert.match(pick(menu.MENUS.tool(tool({ preview: "x".repeat(menu.PREVIEW_CUT) }), env()), "copy-out").note!, /начало/);
      assert.equal(pick(menu.MENUS.tool(tool({}), env()), "copy-step").copy, "команда · npm run check");
    });
    ok("меню шага: вывод и картинка — только когда они есть", () => {
      const bare = ids(menu.MENUS.tool(tool({}), env()));
      assert.ok(!bare.includes("preview") && !bare.includes("image") && !bare.includes("copy-out"));
      const full = menu.MENUS.tool(tool({ preview: "ok", images: [{ id: "a" }] }, { toggle: () => undefined, showImage: () => undefined, open: true }), env());
      assert.equal(pick(full, "preview").label, "Свернуть вывод");
      assert.ok(ids(full).includes("image"));
    });
    ok("меню шага 2.2: полный шаг загружен — команда, путь и вывод целиком; грузится — пункт без действия; данных нет — как в ленте с пометкой", () => {
      const multi = "cd app &&\n  npm run check";
      const stepEnv = (d: unknown) => env({ step: (r, s) => (r === "r1" && s === "s" ? (d as never) : undefined) });
      const got = menu.MENUS.tool(tool({ preview: "x".repeat(menu.PREVIEW_CUT) }), stepEnv({ state: "ok", command: multi, output: "весь вывод", total: 10 }));
      assert.equal(pick(got, "copy-cmd").copy, multi);
      assert.deepEqual([pick(got, "copy-out").copy, pick(got, "copy-out").note], ["весь вывод", "целиком"]);
      const loading = menu.MENUS.tool(tool({ preview: "начало" }), stepEnv(undefined));
      assert.ok(pick(loading, "copy-cmd").copy === undefined && /загружаю/.test(pick(loading, "copy-cmd").note!));
      assert.deepEqual([pick(loading, "copy-out").copy, /загружаю/.test(pick(loading, "copy-out").note!)], ["начало", true]);
      const gone = menu.MENUS.tool(tool({}), stepEnv({ state: "gone", why: "нет" }));
      assert.deepEqual([pick(gone, "copy-cmd").copy, pick(gone, "copy-cmd").note], ["npm run check", "как в ленте: пробелы схлопнуты"]);
      assert.ok(!ids(menu.MENUS.tool(tool({ target: "x".repeat(menu.TARGET_CUT) }), stepEnv({ state: "gone", why: "нет" }))).includes("copy-cmd"));
      // путь: полный из транскрипта у любого файлового инструмента, пока грузится — пункт ждёт
      assert.equal(pick(menu.MENUS.tool(tool({ name: "Read", target: "src/a.ts" }), stepEnv({ state: "ok", path: "C:\\p\\deep\\src\\a.ts", output: "" })), "copy-path").copy, "C:\\p\\deep\\src\\a.ts");
      assert.ok(/загружаю/.test(pick(menu.MENUS.tool(tool({ name: "Read", target: "src/a.ts" }), stepEnv(undefined)), "copy-path").note!));
      // вывод с вырезанной серединой копируется началом и концом с пометкой
      const cut = { state: "ok", output: "НАЧАЛО", outputTail: "КОНЕЦ", total: 100 } as never;
      assert.equal(menu.outputText(cut), "НАЧАЛО\n\n… середина вырезана: 89 знаков …\n\nКОНЕЦ");
      assert.match(pick(menu.MENUS.tool(tool({}), stepEnv(cut)), "copy-out").note!, /начало и конец/);
    });
    ok("меню шага 2.2: «Весь вывод» у законченного шага; переход и ссылка на шаг — страница запуска у исполнителя, главная страница у Джарвиса; там, где шаг и так виден, перехода нет", () => {
      const worker = env({ runKind: () => "worker" });
      const m = menu.MENUS.tool(tool({}, { showOutput: () => calls.push("output") }), worker);
      assert.ok(ids(m).includes("output"));
      assert.ok(!ids(menu.MENUS.tool(tool({ status: "run" }, { showOutput: () => undefined }), worker)).includes("output"));
      calls.length = 0;
      pick(m, "goto").run!();
      pick(m, "output").run!();
      assert.deepEqual(calls, ["go #/r/r1?at=s", "output"]);
      assert.equal(pick(m, "copy-step-link").copy, "http://127.0.0.1:4780/#/r/r1?at=s");
      assert.ok(!ids(menu.MENUS.tool(tool({}), env({ runKind: () => "worker", here: "#/r/r1?at=other" }))).includes("goto"));
      // шаг Джарвиса в боковой панели на чужой странице — переход на главную; на главной перехода нет, ссылка есть
      calls.length = 0;
      const drawer = menu.MENUS.tool(tool({}), env({ runKind: () => "jarvis", here: "#/projects" }));
      pick(drawer, "goto").run!();
      assert.deepEqual(calls, ["go #/?at=s"]);
      const home = menu.MENUS.tool(tool({}), env({ runKind: () => "jarvis", here: "#/?at=x" }));
      assert.ok(!ids(home).includes("goto"));
      assert.equal(pick(home, "copy-step-link").copy, "http://127.0.0.1:4780/#/?at=s");
      // вид запуска неизвестен (запуска нет в снимке) — ни перехода, ни ссылки
      const unknown = ids(menu.MENUS.tool(tool({}), env({ runKind: () => null })));
      assert.ok(!unknown.includes("goto") && !unknown.includes("copy-step-link"));
    });
    ok("меню 2.2: «Открыть в Проводнике» — у проекта из Documents и у запуска в нём; у внешнего проекта, группы и запуска без проекта — нет", () => {
      calls.length = 0;
      const withOpen = env({ openFolder: (id) => calls.push(`explorer ${id}`) });
      pick(menu.MENUS.project(proj(), withOpen), "explorer").run!();
      pick(menu.MENUS.run(run(), withOpen), "explorer").run!();
      assert.deepEqual(calls, ["explorer doc:jarvis", "explorer doc:jarvis"]);
      assert.ok(!ids(menu.MENUS.project(proj({ id: "ext:c:\\work\\x", kind: "external" }), withOpen)).includes("explorer"));
      assert.ok(!ids(menu.MENUS.project(proj({ kind: "group", path: null }), withOpen)).includes("explorer"));
      assert.ok(!ids(menu.MENUS.run(run({ projectId: null }), withOpen)).includes("explorer"));
      assert.ok(!ids(menu.MENUS.run(run({ projectId: "ext:c:\\work\\x" }), withOpen)).includes("explorer"));
    });
    ok("меню проекта 2.2: разделы страницы — карта только с PROJECT.md, сессии только когда были, «что ждёт от тебя» всегда", () => {
      calls.length = 0;
      const m = menu.MENUS.project(proj({ hasProjectMd: true, sessions: 12 }), env());
      for (const id of ["to-map", "to-sessions", "to-tasks"]) pick(m, id).run!();
      assert.deepEqual(calls, ["go #/p/doc%3Ajarvis?to=map", "go #/p/doc%3Ajarvis?to=sessions", "go #/p/doc%3Ajarvis?to=tasks"]);
      const bare = ids(menu.MENUS.project(proj({ hasProjectMd: false, sessions: 0 }), env()));
      assert.ok(!bare.includes("to-map") && !bare.includes("to-sessions") && bare.includes("to-tasks"));
    });

    ok("родное меню: Shift + правая кнопка и поля ввода; клавиша меню и Shift+F10 — своё", () => {
      const el = (hit: boolean) => ({ closest: () => (hit ? {} : null) });
      assert.equal(menu.wantsNative({ shiftKey: true, target: el(false) }), true);
      assert.equal(menu.wantsNative({ shiftKey: false, target: el(true) }), true);
      assert.equal(menu.wantsNative({ shiftKey: false, target: el(false) }), false);
      assert.equal(menu.wantsNative({ shiftKey: false, target: null }), false);
      assert.equal(menu.isMenuKey({ key: "ContextMenu", shiftKey: false }), true);
      assert.equal(menu.isMenuKey({ key: "F10", shiftKey: true }), true);
      assert.equal(menu.isMenuKey({ key: "F10", shiftKey: false }), false);
      assert.equal(menu.isMenuKey({ key: "F10", shiftKey: true, ctrlKey: true }), false);
    });
    ok("место меню: у курсора, у края окна — по другую сторону, никогда за краем; «⋯» — правым краем к кнопке", () => {
      assert.deepEqual(menu.placeMenu({ x: 100, y: 100, w: 272, h: 300, vw: 1440, vh: 900 }), { left: 100, top: 100, origin: "left top" });
      assert.deepEqual(menu.placeMenu({ x: 1400, y: 800, w: 272, h: 300, vw: 1440, vh: 900 }), { left: 1128, top: 500, origin: "right bottom" });
      const tall = menu.placeMenu({ x: 10, y: 10, w: 272, h: 2000, vw: 1440, vh: 900 });
      assert.equal(tall.top, 8);
      assert.deepEqual(menu.placeMenu({ x: 500, y: 40, w: 272, h: 200, vw: 1440, vh: 900, align: "end" }), { left: 228, top: 40, origin: "right top" });
    });
    ok("переход по первой букве идёт по кругу и пропускает текущий пункт", () => {
      assert.equal(menu.byLetter(["Открыть", "Скопировать", "Остановить"], 0, "о"), 2);
      assert.equal(menu.byLetter(["Открыть", "Скопировать", "Остановить"], 2, "О"), 0);
      assert.equal(menu.byLetter(["Открыть"], 0, "я"), -1);
    });
  }

  // ---------- «Открыть в Проводнике» (core/folders.ts): только папка проекта ----------
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-open-"));
    const docs = path.join(root, "Documents");
    for (const d of ["Shop/inner", "Comma, Inc", "Proc%PATH%"]) fs.mkdirSync(path.join(docs, d), { recursive: true });
    fs.mkdirSync(path.join(root, "Elsewhere"));
    fs.writeFileSync(path.join(docs, "notes.txt"), "файл, не папка");
    let linked = true;
    try {
      fs.symlinkSync(path.join(root, "Elsewhere"), path.join(docs, "Link"), "junction");
    } catch {
      linked = false;
    }
    const P = (id: string, p: string | null, kind = "documents") => ({ id, name: id.slice(4), kind, path: p });
    const list = [
      P("doc:shop", path.join(docs, "Shop")),
      P("doc:inner", path.join(docs, "Shop", "inner")),
      P("doc:elsewhere", path.join(root, "Elsewhere")),
      P("doc:link", path.join(docs, "Link")),
      P("doc:notes.txt", path.join(docs, "notes.txt")),
      P("doc:ghost", path.join(docs, "Ghost")),
      P("doc:comma, inc", path.join(docs, "Comma, Inc")),
      P("doc:proc%path%", path.join(docs, "Proc%PATH%")),
      P("ext:shop", path.join(docs, "Shop"), "external"),
      P("doc:nopath", null),
    ];
    setPlaces({ projectRoots: [docs] });
    const launched: [string, string[]][] = [];
    const fake: Launch = async (file, args) => void launched.push([file, args]);
    const opened = await openProjectFolder(list, "doc:shop", fake);
    const refuse = async (id: unknown) => {
      try {
        await openProjectFolder(list, id, fake);
        return "открыл";
      } catch (e) {
        return `${(e as { code?: number }).code} ${(e as Error).message}`;
      }
    };
    const bad: Record<string, string> = {};
    for (const id of ["doc:inner", "doc:elsewhere", "doc:link", "doc:notes.txt", "doc:ghost", "doc:comma, inc", "doc:proc%path%", "ext:shop", "doc:nopath", "doc:$(calc)", "doc:..\\..\\Windows", "doc:a/b", "C:\\Windows", "", 42, null])
      bad[String(id)] = await refuse(id);
    const failing: Launch = async () => {
      throw Object.assign(new Error("spawn C:\\Windows\\explorer.exe ENOENT"), { code: "ENOENT" });
    };
    let launchErr = "";
    try {
      await openProjectFolder(list, "doc:shop", failing);
    } catch (e) {
      launchErr = `${(e as { code?: number }).code} ${(e as Error).message}`;
    }
    ok("Проводник: папка проекта — explorer.exe по полному пути, один аргумент, настоящий путь папки", () => {
      assert.deepEqual(launched, [[path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe"), [path.join(docs, "Shop")]]]);
      assert.equal(opened.name, "shop");
      assert.ok(path.isAbsolute(launched[0]![0]));
    });
    ok("Проводник: вложенная, вне папок проектов, соединение наружу, файл, несуществующая, запятая и % в пути, внешний проект, без папки — отказ без запуска", () => {
      assert.match(bad["doc:inner"]!, /^400 .*не лежит прямо в папках проектов/);
      assert.match(bad["doc:elsewhere"]!, /^400 .*не лежит прямо в папках проектов/);
      if (linked) assert.match(bad["doc:link"]!, /^400 .*не лежит прямо в папках проектов/);
      assert.match(bad["doc:notes.txt"]!, /файл, а не папка/);
      assert.match(bad["doc:ghost"]!, /нет на диске/);
      assert.match(bad["doc:comma, inc"]!, /^400 .*Проводник разберёт иначе/);
      assert.match(bad["doc:proc%path%"]!, /^400 .*Проводник разберёт иначе/);
      for (const id of ["ext:shop", "doc:nopath"]) assert.match(bad[id]!, /^40[04] /, id);
      assert.equal(launched.length, 1);
    });
    ok("Проводник: id с подстановкой, путём, знаками пути, пустой и не строка — отказ по виду id, до поиска проекта", () => {
      for (const id of ["doc:a/b", "doc:..\\..\\Windows", "C:\\Windows", "", "42", "null"]) assert.match(bad[id]!, /^400 Открыть в Проводнике можно только папку проекта/, id);
      // «doc:$(calc)» проходит вид id (такое имя папки допустимо), но проекта с ним нет: оболочки нет, подставлять некому
      assert.match(bad["doc:$(calc)"]!, /^404 /);
    });
    ok("Проводник: сбой запуска программы — 500 с кодом ошибки, без пути", () => {
      assert.equal(launchErr, "500 Проводник не запустился: ENOENT");
    });
    ok("общая проверка папки: та же у консультанта и у Проводника", () => {
      assert.equal(projectDirProblem(path.join(docs, "Shop"), "Shop"), null);
      assert.match(projectDirProblem(path.join(docs, "Shop", "inner"), "inner")!, /не лежит прямо в папках проектов/);
      assert.match(projectDirProblem(docs, "Documents")!, /не лежит прямо в папках проектов/);
    });
    setPlaces({});
    fs.rmSync(root, { recursive: true, force: true });
  }

  // ---------- полный шаг из транскрипта (core/transcript.ts): по id вызова, с сохранённым выводом и пределами ----------
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-step-"));
    const sid = "11111111-2222-3333-4444-555555555555";
    const file = path.join(root, `${sid}.jsonl`);
    const savedDir = path.join(root, sid, "tool-results");
    const subDir = path.join(root, sid, "subagents");
    fs.mkdirSync(savedDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    const secret = "VAULT-SECRET-0123456789"; // gitleaks:allow
    setVaultSecrets([secret]);
    const use = (id: string, name: string, input: Record<string, unknown>) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
    const res = (id: string, content: unknown) => JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
    const multi = "cd app &&\n  npm run check \\\n    --silent   &&   echo готово";
    const long = "a".repeat(STEP.head) + secret + "b".repeat(STEP.tail + 10);
    fs.writeFileSync(path.join(savedDir, "big1.txt"), `полный вывод ${secret} конец`);
    fs.writeFileSync(path.join(root, "outside.txt"), "чужой файл");
    const lines = [
      use("toolu_cmd", "Bash", { command: multi, description: "проверка" }),
      res("toolu_cmd", [{ type: "text", text: `вывод с ключом ${secret}` }, { type: "image", source: { data: "AAAA" } }]),
      // служебная копия запроса к API после ответа: тот же id, другой вход — не вызов
      JSON.stringify({ type: "api-request-blob", message: { content: [{ type: "tool_use", id: "toolu_cmd", name: "Bash", input: { command: "копия запроса" } }] } }),
      use("toolu_long", "Bash", { command: "cat big.log" }),
      res("toolu_long", long),
      use("toolu_saved", "Bash", { command: "npm test" }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_saved", content: "<persisted-output>\nOutput too large. Preview…" }] }, toolUseResult: { persistedOutputPath: path.join(savedDir, "big1.txt") } }),
      // путь сохранённого вывода ведёт наружу: файл не читается, остаётся текст из транскрипта
      use("toolu_escape", "Bash", { command: "ls" }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_escape", content: "превью" }] }, toolUseResult: { persistedOutputPath: "..\\..\\outside.txt" } }),
      // тег в самом тексте вывода без структурного поля — не ссылка на файл
      use("toolu_tag", "Bash", { command: "cat old.jsonl" }),
      res("toolu_tag", `<persisted-output>\nFull output saved to: ${path.join(savedDir, "big1.txt")}\n</persisted-output>`),
      use("toolu_file", "Read", { file_path: "C:\\Users\\me\\Documents\\Shop\\src\\deep\\very\\long\\path\\index.ts" }),
      res("toolu_file", "1\tconst x = 1;"),
      use("toolu_open", "Bash", { command: "npm run dev" }),
    ];
    fs.writeFileSync(file, lines.join("\n") + "\n");
    fs.writeFileSync(path.join(subDir, "agent-a1.jsonl"), [use("toolu_sub", "Grep", { pattern: "foo  bar" }), res("toolu_sub", "src/a.ts:1")].map((l) => l.replace('"type":"assistant"', '"isSidechain":true,"type":"assistant"')).join("\n") + "\n");
    const step = (id: string, done: boolean | undefined = true) => stepFor(sid, file, id, done, maskVault);
    const cmd = await step("toolu_cmd");
    const lng = await step("toolu_long");
    const sav = await step("toolu_saved");
    const esc = await step("toolu_escape");
    const tag = await step("toolu_tag");
    const rd = await step("toolu_file");
    const sub = await step("toolu_sub");
    const running = await step("toolu_open", false);
    const cut = await step("toolu_open", true);
    const missing = await step("toolu_none");
    const noSession = await stepFor(null, null, "toolu_cmd", true, maskVault);
    const noFile = await stepFor(sid, null, "toolu_cmd", true, maskVault);
    const badId = await stepFor(sid, file, "../etc", true, maskVault);
    ok("полный шаг: многострочная команда целиком из записи вызова (служебная копия запроса не в счёт), вывод целиком, значение хранилища закрыто, картинка словом", () => {
      assert.equal(cmd.state, "ok");
      assert.equal(cmd.command, multi);
      assert.equal(cmd.output, "вывод с ключом [ключ][изображение]");
      assert.deepEqual([cmd.images, cmd.err, cmd.source, cmd.outputTail], [1, false, "transcript", undefined]);
    });
    ok("полный шаг: длинный вывод — начало и конец, маскировка до обрезки, всего знаков названо", () => {
      assert.equal(lng.output!.length, STEP.head);
      assert.equal(lng.outputTail!.length, STEP.tail);
      assert.equal(lng.total, long.length - secret.length + "[ключ]".length);
      assert.ok(!JSON.stringify(lng).includes(secret));
    });
    ok("полный шаг: сохранённый Claude Code вывод читается из <сессия>/tool-results по структурному полю; путь наружу и тег в тексте — нет", () => {
      assert.deepEqual([sav.source, sav.output], ["saved", "полный вывод [ключ] конец"]);
      assert.deepEqual([esc.source, esc.output], ["transcript", "превью"]);
      assert.equal(tag.source, "transcript");
      assert.match(tag.output!, /^<persisted-output>/);
      assert.equal(savedOutputFile(file, sid, path.join(root, "outside.txt")), null);
      assert.equal(savedOutputFile(file, "../x", "big1.txt"), null);
      assert.equal(savedOutputFile(file, sid, "big1.txt"), fs.realpathSync(path.join(savedDir, "big1.txt")));
    });
    ok("полный шаг: полный путь файла; шаг субагента — из его разговора с пометкой", () => {
      assert.equal(rd.path, "C:\\Users\\me\\Documents\\Shop\\src\\deep\\very\\long\\path\\index.ts");
      assert.deepEqual([sub.state, sub.sub, sub.output], ["ok", true, "src/a.ts:1"]);
    });
    ok("полный шаг: идёт — «running» с входом; закончен без ответа, нет в транскрипте, нет сессии, нет файла, неверный id — «gone» со словами", () => {
      assert.deepEqual([running.state, running.command], ["running", "npm run dev"]);
      assert.equal(cut.state, "gone");
      assert.match(cut.why!, /оборвался/);
      assert.equal(cut.command, "npm run dev");
      assert.match(missing.why!, /нет в транскрипте/);
      assert.match(noSession.why!, /нет сессии/);
      assert.match(noFile.why!, /Транскрипта сессии уже нет/);
      assert.match(badId.why!, /Неверный id/);
    });
    setVaultSecrets([]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
