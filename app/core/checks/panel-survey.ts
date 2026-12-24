// Лист опроса, мини-ТЗ, лист у исполнителей.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { maskDeep, maskVault, setVaultSecrets } from "../redact.ts";
import { Control } from "../control.ts";
import { PROBLEMS_MAX } from "../tools/worker.ts";
import * as tasks from "../tasks.ts";
import * as sheet from "../../web/src/lib/survey.ts";
import { SURVEY, checkReply, normalizeSurvey, specText, surveyAnswerText, surveyShown } from "../survey.ts";
import { agentRows, awayNews, liveGroups } from "../../web/src/lib/derive.ts";
import { Run } from "../runner.ts";
import { OWNER_PROBLEM, OWNER_SURVEY, ownProblem, ownerGateReason } from "../policy.ts";
import path from "node:path";
import { endTurn, type FakeSession, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, snap, tick, tidiedToday } from "./kit.ts";

export async function panelSurvey() {
  // ---------- Лист опроса Джарвиса (core/survey.ts, инструмент survey, ответ и закрытие, перезапуск) ----------
  {
    const SECRET = "survey-secret-value-123456";
    setVaultSecrets([SECRET]);
    const raw = {
      title: "Новый главный экран",
      intro: "Понял так: переделать главный экран под мобильный",
      questions: [
        { text: "Что увидит посетитель первым?", why: "от этого зависит порядок блоков", kind: "single", options: [{ label: "Каталог" }, { label: "Другое" }, { label: "Акции", detail: "нужен баннер" }, { label: "Не знаю" }], recommended: 3, recommendedWhy: "акции продают" },
        { text: "Какие разделы оставить?", kind: "multi", options: [{ label: "Блог" }, { label: "Отзывы" }, { label: "Контакты" }] },
        { text: `Ключ для теста ${SECRET}?`, kind: "single", options: [{ label: "Только один" }] },
        { text: "  " },
        { text: "Что ещё важно?", kind: "text", options: [{ label: "x" }, { label: "y" }], recommended: 1 },
        ...Array.from({ length: 12 }, (_, i) => ({ text: `Лишний вопрос ${i}`, kind: "text" })),
      ],
    };
    const norm = normalizeSurvey(raw, maskVault);
    ok("лист: номера q1…, «Другое / Не знаю» выброшены, «рекомендую» в нумерации модели, вариант один — открытый вопрос, пределы", () => {
      assert.ok(typeof norm !== "string");
      const qs = norm.questions;
      assert.equal(qs.length, SURVEY.questions);
      assert.deepEqual(qs.slice(0, 4).map((q) => q.id), ["q1", "q2", "q3", "q4"]);
      assert.deepEqual(qs[0]!.options.map((o) => `${o.id}:${o.label}`), ["a:Каталог", "b:Акции"]);
      assert.deepEqual([qs[0]!.recommended, qs[0]!.recommendedWhy], ["b", "акции продают"]);
      assert.deepEqual([qs[1]!.kind, qs[1]!.options.length], ["multi", 3]);
      assert.deepEqual([qs[2]!.kind, qs[2]!.options.length], ["text", 0], "один вариант — вопрос открытый");
      assert.ok(!qs[2]!.text.includes(SECRET) && qs[2]!.text.includes("[ключ]"), "значение хранилища в вопросе модели закрыто");
      assert.deepEqual([qs[3]!.text, qs[3]!.kind, qs[3]!.options.length, qs[3]!.recommended], ["Что ещё важно?", "text", 0, undefined], "пустой вопрос пропущен, у открытого нет «рекомендую»");
      assert.equal((normalizeSurvey({ title: "x".repeat(200), questions: [{ text: "Да?" }] }) as any).title.length, SURVEY.title);
      assert.equal(typeof normalizeSurvey({ title: "Пусто", questions: [{ text: " " }] }), "string");
      assert.equal(typeof normalizeSurvey({ title: "", questions: [{ text: "Да?" }] }), "string");
    });
    const qs = (norm as Exclude<typeof norm, string>).questions;
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as { code?: number }).code;
      }
      return 0;
    };
    ok("ответ на лист: неизвестный вопрос и вариант, два у выбора одного, вариант у открытого, длинный текст, пустой ответ — 400", () => {
      assert.equal(code(() => checkReply(qs, { answers: [{ q: "q99", picked: [] , own: "x"}] })), 400);
      assert.equal(code(() => checkReply(qs, { answers: [{ q: "q1", picked: ["z"] }] })), 400);
      assert.equal(code(() => checkReply(qs, { answers: [{ q: "q1", picked: ["a", "b"] }] })), 400);
      assert.equal(code(() => checkReply(qs, { answers: [{ q: "q3", picked: ["a"] }] })), 400);
      assert.equal(code(() => checkReply(qs, { answers: [{ q: "q1", picked: ["a"] }, { q: "q1", picked: ["b"] }] })), 400);
      assert.equal(code(() => checkReply(qs, { answers: [{ q: "q4", picked: [], own: "я".repeat(SURVEY.own + 1) }] })), 400);
      assert.equal(code(() => checkReply(qs, { answers: [] })), 400);
      assert.equal(code(() => checkReply(qs, { answers: [{ q: "q2", picked: [] }] })), 400, "вопрос без ответа не считается ответом");
      assert.equal(code(() => checkReply(qs, { answers: [], finish: true })), 0, "«Остальное реши сам» без ответов — годный ответ");
      assert.deepEqual(checkReply(qs, { answers: [{ q: "q2", picked: ["a"], own: "текст", delegated: true }] }).answers, [{ q: "q2", picked: [], delegated: true }]);
    });
    const answered = checkReply(qs, { answers: [{ q: "q1", picked: ["b"], own: "  но без баннера на мобильном " }, { q: "q2", picked: ["a", "c"] }, { q: "q4", picked: [], delegated: true }], extra: "Сделай к пятнице", finish: true });
    const full = surveyAnswerText(norm as any, answered);
    ok("текст ответов Джарвису: вопрос — выбранное — свои слова дословно, «РЕШИ САМ», неотвеченное, дополнение, «вопросов больше не задавай»", () => {
      assert.match(full, /отвечено 3 из 10/);
      assert.match(full, /1\. Что увидит посетитель первым\?\n {3}Выбрано: Акции \(твой рекомендованный\)\n {3}Своими словами: «но без баннера на мобильном»/);
      assert.match(full, /2\. Какие разделы оставить\?\n {3}Выбрано: Блог; Контакты\n/);
      assert.match(full, /3\. Ключ для теста \[ключ\]\?\n {3}\(не ответил\) — реши сам и пометь решение «додумал Джарвис»/);
      assert.match(full, /4\. Что ещё важно\?\n {3}РЕШИ САМ/);
      assert.match(full, /Владелец добавил своими словами: «Сделай к пятнице»/);
      assert.match(full, /новых вопросов по этой задаче не задавай/);
      assert.equal(surveyShown(norm as any, answered),"Ответы на опрос «Новый главный экран» · 3 из 10 · остальное реши сам");
    });

    // Панель: черновик и тело запроса
    const q1 = qs[0]!, q2 = qs[1]!, q4 = qs[3]!;
    let d = sheet.emptyDraft();
    d = sheet.togglePick(q1, d, "a");
    d = sheet.togglePick(q1, d, "b");
    d = sheet.togglePick(q2, d, "a");
    d = sheet.togglePick(q2, d, "c");
    d = sheet.setOwn(q4, d, "только тёмная тема");
    ok("панель: у выбора одного клик заменяет, у нескольких — добавляет; счёт отвеченных; «Реши сам» гасит отметки, отметка снимает «Реши сам»", () => {
      assert.deepEqual([d.picked.q1, d.picked.q2], [["b"], ["a", "c"]]);
      assert.equal(sheet.answeredCount(qs, d), 3);
      const del = sheet.toggleDelegate(q2, d);
      assert.deepEqual([del.picked.q2, del.delegated.q2, sheet.answeredCount(qs, del)], [[], true, 3]);
      const back = sheet.togglePick(q2, del, "b");
      assert.deepEqual([back.picked.q2, back.delegated.q2], [["b"], false]);
      assert.deepEqual(sheet.togglePick(q1, d, "b").picked.q1, [], "повторный клик снимает");
    });
    ok("панель: «Принять рекомендованное» — только в неотвеченных; тело ответа ядро принимает как есть", () => {
      const fresh = sheet.emptyDraft();
      assert.equal(sheet.recommendable(qs, fresh), 1);
      assert.deepEqual(sheet.acceptRecommended(qs, fresh).picked.q1, ["b"]);
      assert.deepEqual(sheet.acceptRecommended(qs, sheet.togglePick(q1, fresh, "a")).picked.q1, ["a"], "отвеченное не трогается");
      assert.equal(sheet.canSend(qs, fresh), false);
      assert.equal(sheet.canSend(qs, { ...fresh, extra: " дополнение " }), true);
      const body = sheet.replyBody(qs, sheet.toggleDelegate(q2, d), true);
      assert.deepEqual(body, { answers: [{ q: "q1", picked: ["b"] }, { q: "q2", picked: [], delegated: true }, { q: "q4", picked: [], own: "только тёмная тема" }], finish: true });
      assert.equal(checkReply(qs, body as any).answers.length, 3);
    });
    ok("панель: черновик из localStorage — чужие варианты и битая запись не роняют лист", () => {
      const back = sheet.readDraft(JSON.stringify({ picked: { q1: ["a", "b", "zz"], q2: ["a", "zz"] }, own: { q4: "текст" }, delegated: { q3: true }, extra: "x" }), qs);
      assert.deepEqual([back.picked.q1, back.picked.q2, back.own.q4, back.delegated.q3, back.extra], [["a"], ["a"], "текст", true, "x"]);
      assert.deepEqual(sheet.readDraft("{не json", qs), sheet.emptyDraft());
      assert.equal(sheet.draftEmpty(sheet.emptyDraft()), true);
      assert.equal(sheet.draftEmpty(d), false);
    });

    // Ядро: инструмент, ответ, закрытие, перезапуск
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-survey-"));
    const projs = [{ id: "doc:site", name: "Site", path: dir, kind: "documents", status: "pinned" }] as any[];
    const { sessions, q: multiQuery } = multiSdk();
    let settings = fakeSettings({ autoChainLimit: 1 });
    const notices: any[] = [];
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, weeklyLimitPct: () => 10, onNotice: (x) => void notices.push(x), query: multiQuery, persist: false, reportGapMs: 0,
    });
    const j = c.sendJarvis("Прежде чем приступишь, опроси меня: переделай главный экран сайта");
    await tick();
    const js = sessions[0]!;
    init(js, "sv-1");
    const tools = jarvisTools(js);
    const viaGate = await js.options.canUseTool("mcp__jarvis__survey", { title: "Порт панели", questions: [{ text: "Оставить панель на 127.0.0.1:4780?" }] }, { signal: new AbortController().signal });
    // разведку до листа запустить можно — её отчёт придёт, пока лист открыт
    const scout = await tools.dispatch_worker.handler({ project: "Site", role: "inspect", task: "Посмотри, как устроен главный экран сайта" }, {});
    const opened = await tools.survey.handler(raw, {});
    ok("инструмент survey: без карточки (текст вопроса правилами ядра не режется), лист в ленте, вызов вернулся сразу, pending — ноль, view.survey заполнен", () => {
      assert.equal(viaGate.behavior, "allow");
      assert.match(scout.content[0].text, /запущен/);
      assert.match(opened.content[0].text, /показан владельцу.*Закончи ход/s);
      const it = j.items.findLast((x) => x.k === "survey") as any;
      assert.equal(it.state, "open");
      assert.equal(it.questions.length, SURVEY.questions);
      assert.equal(j.view().pending, 0);
      assert.deepEqual(j.view().survey, { id: it.id, title: "Новый главный экран", count: SURVEY.questions });
      assert.ok(!JSON.stringify(j.items).includes(SECRET));
    });
    const second = await tools.survey.handler({ title: "Ещё", questions: [{ text: "Да?" }] }, {});
    const work = await tools.dispatch_worker.handler({ project: "Site", role: "work", task: "Переделай главный экран сайта" }, {});
    const plan = await tools.dispatch_worker.handler({ project: "Site", role: "plan", task: "План главного экрана сайта" }, {});
    const prop = await tools.propose_session.handler({ project: "Site", task: "Переделай главный экран сайта", why: "по опросу" }, {});
    const morning = (c as any).jarvisServer(() => j, true).instance._registeredTools.survey;
    const inMorning = await morning.handler(raw, {});
    ok("в ходе с листом: второй лист, работа, план и карточка запуска — отказ; утренний обход — отказ", () => {
      assert.match(second.content[0].text, /уже открыт твой опрос/);
      assert.match(work.content[0].text, /открыл лист опроса/);
      assert.match(plan.content[0].text, /открыл лист опроса/);
      assert.match(prop.content[0].text, /открыл лист опроса/);
      assert.match(inMorning.content[0].text, /утреннем обходе опрос не открывается/);
      assert.equal(j.items.filter((x) => x.k === "survey").length, 1);
      assert.ok(!j.items.some((x) => x.k === "proposal"));
    });
    reply(js, say("Спросил про экран, жду ответов."));
    await endTurn(js);
    // Отчёт разведки при открытом листе: ход разбора начинается, в сообщении — строка об открытом листе
    const ws = sessions[1]!;
    init(ws, "sv-w1");
    reply(ws, say("Главный экран — src/Home.tsx."));
    await endTurn(ws);
    await tick();
    ok("отчёт исполнителя при открытом листе: ход разбора начался, Джарвис знает, что опрос ждёт ответов", () => {
      assert.equal(j.status, "working");
      assert.match(js.prompts.at(-1)!, /У владельца открыт твой опрос «Новый главный экран»/);
      assert.match(js.prompts.at(-1)!, /Главный экран — src\/Home\.tsx/);
    });
    const workAfter = await tools.dispatch_worker.handler({ project: "Site", role: "work", task: "Другая задача без опроса в этом проекте" }, {});
    ok("в следующем ходе отказа по листу нет: работу по другой задаче ядро не держит", () => assert.doesNotMatch(workAfter.content[0].text, /открыл лист опроса/));
    for (const w of [...c.runs.values()]) if (w.kind === "worker") w.stop();
    reply(js, say("Разобрал отчёт."));
    await endTurn(js);
    assert.throws(() => c.handoffJarvis(), /Открыт опрос/);
    ok("пересменка при открытом листе — отказ", () => undefined);

    const item = j.items.findLast((x) => x.k === "survey") as any;
    assert.equal(code(() => c.answerSurvey(item.id, { answers: [{ q: "q1", picked: ["zz"] }] })), 400);
    assert.equal(code(() => c.answerSurvey("нет-такого-листа", { answers: [] })), 404);
    (c as any).turnDepth = 3;
    const before = js.prompts.length;
    c.answerSurvey(item.id, { answers: [{ q: "q1", picked: ["b"], own: `пароль ${SECRET}` }, { q: "q2", picked: ["a"] }] });
    await tick();
    ok("ответ на лист: Джарвису — полный текст обычным сообщением, в ленте — короткая строка, лист отвечен, автоцепочка обнулена", () => {
      assert.equal(js.prompts.length, before + 1);
      assert.match(js.prompts.at(-1)!, /Ответы владельца на твой опрос «Новый главный экран» \(отвечено 2 из 10\)/);
      assert.match(js.prompts.at(-1)!, /Выбрано: Акции/);
      assert.doesNotMatch(js.prompts.at(-1)!, /У владельца открыт твой опрос/);
      const user = j.items.findLast((x) => x.k === "user") as any;
      assert.equal(user.text, "Ответы на опрос «Новый главный экран» · 2 из 10");
      const after = j.items.find((x) => x.id === item.id) as any;
      assert.equal(after.state, "answered");
      assert.equal(after.answers.length, 2);
      assert.equal(j.view().survey, null);
      assert.equal((c as any).turnDepth, 0);
      // ответ владельца в событиях и журнале закрывает маскировка ответа ядра
      assert.ok(!JSON.stringify(maskDeep(snap(j))).includes(SECRET));
    });
    assert.equal(code(() => c.answerSurvey(item.id, { answers: [{ q: "q1", picked: ["a"] }] })), 409);
    assert.equal(code(() => c.closeSurvey(item.id)), 409);
    ok("ответ на закрытый лист и закрытие отвеченного — 409", () => undefined);
    // ---------- Мини-ТЗ после ответов (фаза 1.2) ----------
    settings = fakeSettings({ autoChainLimit: 1, autonomy: "inspect" });
    const nag = await tools.dispatch_worker.handler({ project: "Site", role: "work", task: "Переделай главный экран сайта по ответам опроса" }, {});
    const nagProp = await tools.propose_session.handler({ project: "Site", task: "Переделай главный экран сайта по ответам опроса", why: "по опросу" }, {});
    ok("после ответов запуск работы без мини-ТЗ — один отказ на задачу опроса со словами, карточки нет", () => {
      assert.match(nag.content[0].text, /мини-ТЗ ещё нет[\s\S]*mcp__jarvis__spec/);
      assert.doesNotMatch(nagProp.content[0].text, /мини-ТЗ ещё нет/, "второй вызов уже проходит: запуск может быть не про опрос");
      assert.match(nagProp.content[0].text, /Карточка предложения показана/);
    });
    const nagCard = j.items.findLast((x) => x.k === "proposal") as any;
    c.answerProposal(j.id, nagCard.id, false);
    const specRaw = (decisions: unknown[]) => ({ title: "Главный экран", project: "Site", goal: `Главный экран под мобильный, ключ ${SECRET}`, decisions, out: ["блог не трогаем"], done: ["экран открывается на телефоне без прокрутки вбок"] });
    const badQuote = await tools.spec.handler(specRaw([{ text: "Баннеров нет", source: "said", quote: "никаких баннеров вообще" }]), {});
    const noQuote = await tools.spec.handler(specRaw([{ text: "Баннеров нет", source: "said" }]), {});
    const noDone = await tools.spec.handler({ ...specRaw([{ text: "Первым — акции", source: "chose" }]), done: [] }, {});
    ok("мини-ТЗ: цитата «твои слова», которой нет в словах владельца, отсутствие цитаты и признака готовности — отказ со словами, ТЗ в ленте нет", () => {
      assert.match(badQuote.content[0].text, /не нашлись[\s\S]*«никаких баннеров вообще»/);
      assert.match(noQuote.content[0].text, /без quote/);
      assert.match(noDone.content[0].text, /признака готовности/);
      assert.ok(!j.items.some((x) => x.k === "spec"));
    });
    const made = await tools.spec.handler(
      specRaw([
        { text: "Первым — акции", source: "chose" },
        { text: "Пароль на экран не выводить", source: "said", quote: `«Пароль ${SECRET}»` },
        { text: "Разделы — как в исходной просьбе", source: "said", quote: "переделай  главный экран сайта." },
        { text: "Цвета оставить как сейчас", source: "assumed" },
      ]),
      {},
    );
    const specId = /id ([\w-]{36})/.exec(made.content[0].text)?.[1] ?? "";
    const specItem = j.items.findLast((x) => x.k === "spec") as any;
    ok("мини-ТЗ: цитаты сверены с ответом листа и с исходной репликой (регистр, кавычки и пробелы не в счёт), пометки происхождения, ответы дописаны кодом, ключ закрыт", () => {
      assert.match(made.content[0].text, /Мини-ТЗ «Главный экран» в ленте[\s\S]*dispatch_worker\(spec:/);
      assert.equal(specItem.id, specId);
      assert.deepEqual(specItem.decisions.map((d: any) => d.source), ["chose", "said", "said", "assumed"]);
      assert.equal(specItem.chain, item.id, "задача опроса — первый лист");
      assert.deepEqual(specItem.sheets, [{ id: item.id, title: "Новый главный экран", answered: 2, count: SURVEY.questions }]);
      assert.match(specItem.answers, /Опрос «Новый главный экран», отвечено 2 из 10:\n1\. Что увидит посетитель первым\?\n {3}Выбрано: Акции \(рекомендовал Джарвис\)/);
      assert.match(specItem.answers, /3\. Ключ для теста \[ключ\]\?\n {3}\(не ответил\) — решил Джарвис\./);
      assert.ok(!specItem.goal.includes(SECRET) && !specItem.decisions[1].quote.includes(SECRET), "строки модели проходят маскировку");
      assert.ok(!JSON.stringify(maskDeep(snap(j))).includes(SECRET), "в журнале и событиях — маскировка ответа ядра");
    });
    // Аудит 12.12, ошибка 1: второе ТЗ по той же цепочке (уже собранной) — без её листов и ответов, со словами почему
    const respec = await tools.spec.handler(specRaw([{ text: "Другая задача", source: "assumed" }]), {});
    const respecItem = j.items.findLast((x) => x.k === "spec") as any;
    ok("мини-ТЗ: цепочка, по которой ТЗ уже собрано, к новому ТЗ не прикладывается — ни листов, ни ответов", () => {
      assert.match(respec.content[0].text, /Ответов опроса к нему ядро не приложило: последний опрос в ленте — из другой задачи/);
      assert.deepEqual([respecItem.chain, respecItem.sheets, respecItem.answers], ["", [], ""]);
      assert.ok(!specText(respecItem, "задача").includes("Ответы владельца дословно"));
      assert.match(specText(specItem, "задача"), /Ответы владельца дословно/);
    });
    j.items.splice(j.items.indexOf(respecItem), 1);
    const viaCard = await tools.dispatch_worker.handler({ project: "Site", role: "work", task: "Начни с мобильной вёрстки, отчитайся списком файлов", spec: specId }, {});
    const lostSpec = await tools.dispatch_worker.handler({ project: "Site", role: "work", task: "Задача по несуществующему ТЗ", spec: "нет-такого-тз" }, {});
    const card = j.items.findLast((x) => x.k === "proposal") as any;
    ok("режим «только разведка»: запуск по мини-ТЗ ложится карточкой, на карточке — копия ТЗ; неизвестный id — отказ", () => {
      assert.match(viaCard.content[0].text, /только разведка[\s\S]*карточку предложения/);
      assert.equal(card.state, "open");
      assert.equal(card.task, "Начни с мобильной вёрстки, отчитайся списком файлов");
      assert.deepEqual([card.spec.id, card.spec.title, card.spec.decisions.length], [specId, "Главный экран", 4]);
      assert.match(card.spec.answers, /Выбрано: Акции/);
      assert.match(lostSpec.content[0].text, /не найдено/);
    });
    c.answerProposal(j.id, card.id, false);
    settings = fakeSettings({ autoChainLimit: 1, autonomy: "propose" });
    const askAll = await tools.dispatch_worker.handler({ project: "Site", role: "work", task: "Сверстай мобильный главный экран по ТЗ", spec: specId }, {});
    const askCard = j.items.findLast((x) => x.k === "proposal") as any;
    ok("режим «спрашивать всё»: запуск по мини-ТЗ — карточка с текстом ТЗ", () => {
      assert.match(askAll.content[0].text, /спрашивать всё/);
      assert.deepEqual([askCard.state, askCard.spec?.id, askCard.spec?.goal], ["open", specId, "Главный экран под мобильный, ключ [ключ]"]);
    });
    const nSessions = sessions.length;
    const fromCard = c.answerProposal(j.id, askCard.id, true, { task: "Сверстай мобильный главный экран, задачу владелец поправил" })!;
    await tick();
    const firstPrompt = sessions[nSessions]!.prompts[0]!;
    ok("клик по карточке: первое сообщение исполнителя — ТЗ с пометками, ответы владельца дословно, задача последней; ключ закрыт; в ленте — карточка ТЗ и задача", () => {
      assert.match(firstPrompt, /^Мини-ТЗ «Главный экран»\. Собрал Джарвис/);
      assert.match(firstPrompt, /- Пароль на экран не выводить \[слова владельца: «Пароль \[ключ\]»\]/);
      assert.match(firstPrompt, /- Первым — акции \[выбор владельца\]\n/);
      assert.match(firstPrompt, /- Цвета оставить как сейчас \[додумал Джарвис\]/);
      assert.match(firstPrompt, /Не делаем:\n- блог не трогаем\n\nГотово, когда:\n- экран открывается на телефоне/);
      assert.match(firstPrompt, /Ответы владельца дословно\n\nОпрос «Новый главный экран»[\s\S]*Своими словами: «пароль \[ключ\]»/);
      assert.ok(firstPrompt.endsWith("Задача от Джарвиса:\nСверстай мобильный главный экран, задачу владелец поправил"));
      assert.ok(!firstPrompt.includes(SECRET), "слова владельца уходят исполнителю через маскировку значений хранилища");
      assert.equal(fromCard.title, "Сверстай мобильный главный экран по ТЗ", "заголовок запуска — с карточки, а не шапка ТЗ");
      const kinds = fromCard.items.map((x) => x.k);
      assert.ok(kinds.indexOf("spec") < kinds.indexOf("user"), "карточка ТЗ — раньше задачи");
      assert.equal((fromCard.items.find((x) => x.k === "user") as any).text, "Сверстай мобильный главный экран, задачу владелец поправил");
      assert.deepEqual((j.items.find((x) => x.id === specId) as any).runs, [fromCard.id]);
    });
    // Несколько исполнителей по одному ТЗ: слотов нет, все стартуют сразу
    settings = fakeSettings({ autoChainLimit: 1 });
    const parts = ["Подвал сайта по тому же ТЗ", "Шапка сайта по тому же ТЗ", "Иконки сайта по тому же ТЗ"];
    const outs: string[] = [];
    for (const task of parts) outs.push((await tools.dispatch_worker.handler({ project: "Site", role: "work", task, spec: specId }, {})).content[0].text);
    await tick();
    const third = [...c.runs.values()].find((r) => r.title === parts[2])!;
    ok("режим «делегирует сам»: по одному ТЗ запущено несколько исполнителей, все сразу; каждый получил ТЗ первым сообщением; на ТЗ в ленте Джарвиса — все запуски", () => {
      for (const o of outs) assert.match(o, /^Агент-исполнитель запущен/);
      assert.equal(third.status, "working");
      assert.equal((j.items.find((x) => x.id === specId) as any).runs.length, 4);
      assert.equal(sessions.length, nSessions + 4);
      for (const s of sessions.slice(nSessions + 1)) assert.match(s.prompts[0]!, /^Мини-ТЗ «Главный экран»/);
      assert.match(sessions.at(-1)!.prompts[0]!, /^Мини-ТЗ «Главный экран»[\s\S]*Задача от Джарвиса:\nИконки сайта по тому же ТЗ$/);
    });
    const savedWorker = snap(third);
    ok("ТЗ в журнале исполнителя переживает сохранение: первый элемент ленты после заметки запуска", () => {
      const sp = savedWorker.items.find((x: any) => x.k === "spec");
      assert.deepEqual([sp.id, sp.title, sp.runs], [specId, "Главный экран", undefined]);
      assert.ok(!JSON.stringify(maskDeep(savedWorker)).includes(SECRET));
    });
    for (const w of [...c.runs.values()]) if (w.kind === "worker") w.stop();
    reply(js, say("Принял ответы."));
    await endTurn(js);

    // «Остальное реши сам» и закрытие
    await tools.survey.handler({ title: "Цвета", questions: [{ text: "Тёмная тема?", options: [{ label: "Да" }, { label: "Нет" }] }] }, {});
    reply(js, say("Спросил."));
    await endTurn(js);
    const colors = j.items.findLast((x) => x.k === "survey") as any;
    c.answerSurvey(colors.id, { answers: [], finish: true });
    await tick();
    const again = await tools.survey.handler({ title: "Ещё вопрос", questions: [{ text: "Шрифт?" }] }, {});
    ok("«Остальное реши сам»: ответ ушёл, новый лист — отказ до обычной реплики владельца", () => {
      assert.match(js.prompts.at(-1)!, /\(не ответил\)[\s\S]*новых вопросов по этой задаче не задавай/);
      assert.match(again.content[0].text, /Остальное реши сам/);
    });
    reply(js, say("Решу сам."));
    await endTurn(js);
    c.sendJarvis("Теперь спроси про шрифты");
    await tick();
    const fonts = await tools.survey.handler({ title: "Шрифты", questions: [{ text: "Шрифт?" }] }, {});
    reply(js, say("Спросил."));
    await endTurn(js);
    const fontsItem = j.items.findLast((x) => x.k === "survey") as any;
    const promptsBefore = js.prompts.length;
    c.closeSurvey(fontsItem.id);
    await tick();
    ok("после реплики владельца лист снова можно; «Закрыть опрос» хода не начинает, Джарвис узнаёт со следующим сообщением", () => {
      assert.match(fonts.content[0].text, /показан владельцу/);
      assert.equal((j.items.find((x) => x.id === fontsItem.id) as any).state, "closed");
      assert.equal(js.prompts.length, promptsBefore);
      assert.equal(j.status, "idle");
      assert.ok(j.carry.some((s) => s.includes("закрыл твой опрос «Шрифты»")));
    });

    // Перезапуск ядра: открытый лист не истекает, ответ после восстановления поднимает тот же разговор
    await tools.survey.handler({ title: "После перезапуска", questions: [{ text: "Мобильный первым?", options: [{ label: "Да" }, { label: "Нет" }] }] }, {});
    reply(js, say("Спросил."));
    await endTurn(js);
    const saved = snap(j);
    for (const r of [...c.runs.values()]) r.stop();
    const { sessions: s2, q: q2fake } = multiSdk();
    const c2 = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, query: q2fake, persist: false, reportGapMs: 0,
    });
    c2.restoreAll([saved]);
    const j2 = c2.jarvis();
    const restored = j2.items.findLast((x) => x.k === "survey") as any;
    ok("перезапуск: лист остался открытым, view.survey на месте", () => {
      assert.equal(j2.id, j.id);
      assert.equal(restored.state, "open");
      assert.equal(j2.view().survey?.title, "После перезапуска");
    });
    c2.answerSurvey(restored.id, { answers: [{ q: "q1", picked: ["a"] }] });
    await tick();
    ok("перезапуск: ответ ушёл в прежнюю сессию через resume", () => {
      assert.equal(s2[0]!.options.resume, "sv-1");
      assert.match(s2[0]!.prompts.at(-1)!, /Мобильный первым\?\n {3}Выбрано: Да/);
    });
    reply(s2[0]!, say("Ок."));
    await endTurn(s2[0]!);

    // Новый разговор закрывает лист прежнего; подъём упавшего разговора с той же сессией — нет
    await jarvisTools(s2[0]!).survey.handler({ title: "Лист старого разговора", questions: [{ text: "Да?" }] }, {});
    reply(s2[0]!, say("Спросил."));
    await endTurn(s2[0]!);
    const oldSheet = j2.items.findLast((x) => x.k === "survey") as any;
    (c2 as any).newJarvis("sv-1");
    ok("подъём разговора с той же сессией лист не закрывает", () => assert.equal((j2.items.find((x) => x.id === oldSheet.id) as any).state, "open"));
    const prevRun = (c2 as any).runs.get((c2 as any).jarvisId) as Run;
    // лист лежит в j2, а текущим стал подъём того же разговора — ответ на лист по-прежнему доходит
    (c2 as any).jarvisId = j2.id;
    (c2 as any).runs.delete(prevRun.id);
    prevRun.stop();
    c2.newJarvis();
    ok("новый разговор закрывает лист прежнего со словами", () => {
      const it = j2.items.find((x) => x.id === oldSheet.id) as any;
      assert.deepEqual([it.state, it.closedWhy], ["closed", "начат новый разговор"]);
    });
    for (const r of [...c2.runs.values()]) r.stop();
    setVaultSecrets([]);
    void settings;
    settings = fakeSettings();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Потолок листов на задачу и мини-ТЗ без опроса (фаза 1.2) ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-waves-"));
    const projs = [{ id: "doc:site", name: "Site", path: dir, kind: "documents", status: "pinned" }] as any[];
    const { sessions, q } = multiSdk();
    const ctl = (query: any) =>
      new Control({
        emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
        settings: () => fakeSettings(), weeklyLimitPct: () => 10, query, persist: false, reportGapMs: 0,
      });
    const c = ctl(q);
    const j = c.sendJarvis("Сделай раздел отзывов");
    await tick();
    const js = sessions[0]!;
    init(js, "wv-1");
    const tools = jarvisTools(js);
    const sheet = (title: string) => ({ title, questions: [{ text: `${title}: да или нет?`, options: [{ label: "Да" }, { label: "Нет" }] }] });
    const lastSheet = () => j.items.findLast((x) => x.k === "survey") as any;
    const noSurvey = await tools.spec.handler({ title: "Отзывы", goal: "Раздел отзывов", decisions: [{ text: "Карточками", source: "assumed" }], done: ["раздел виден"] }, {});
    const first = await tools.survey.handler(sheet("Отзывы"), {});
    const whileOpen = await tools.spec.handler({ title: "Отзывы", goal: "Раздел отзывов", decisions: [{ text: "Карточками", source: "assumed" }], done: ["раздел виден"] }, {});
    ok("мини-ТЗ без опроса — без ответов, при открытом листе — отказ со словами", () => {
      assert.match(noSurvey.content[0].text, /Опроса в этом разговоре не было: ТЗ идёт без ответов/);
      assert.match(whileOpen.content[0].text, /ещё ждёт ответов/);
      assert.match(first.content[0].text, /показан владельцу/);
      assert.deepEqual([lastSheet().wave, lastSheet().chain], [1, lastSheet().id]);
    });
    reply(js, say("Спросил."));
    await endTurn(js);
    c.answerSurvey(lastSheet().id, { answers: [{ q: "q1", picked: ["a"] }] });
    await tick();
    const afterFirst = js.prompts.at(-1)!;
    const second = await tools.survey.handler(sheet("Модерация"), {});
    const secondItem = lastSheet();
    ok("второй лист сразу после ответов — уточнение той же задачи: лист 2 из 2, Джарвису сказано, что он последний", () => {
      assert.match(afterFirst, /второй лист — только если ответы противоречат/);
      assert.match(second.content[0].text, /уточнение задачи «Отзывы», лист 2 из 2: он последний/);
      assert.deepEqual([secondItem.wave, secondItem.chain], [2, j.items.find((x) => x.k === "survey")!.id]);
    });
    reply(js, say("Уточнил."));
    await endTurn(js);
    c.answerSurvey(secondItem.id, { answers: [{ q: "q1", picked: ["b"] }] });
    await tick();
    const afterSecond = js.prompts.at(-1)!;
    const third = await tools.survey.handler(sheet("Сортировка"), {});
    ok("третий лист по той же задаче — отказ ядра со словами; ответы на второй лист говорят, что третьего не будет", () => {
      assert.match(afterSecond, /второй лист по задаче, третьего не будет/);
      assert.match(third.content[0].text, /Третий лист по задаче «Отзывы» не кладу/);
      assert.equal(j.items.filter((x) => x.k === "survey").length, 2);
    });
    // Перезапуск ядра: номер листа лежит на самом листе — счёт не сбрасывается
    const saved = snap(j);
    reply(js, say("Решу сам."));
    await endTurn(js);
    const { q: q2 } = multiSdk();
    const c2 = ctl(q2);
    c2.restoreAll([saved]);
    const j2 = c2.jarvis();
    const thirdAfter = await (c2 as any).jarvisServer(() => j2, false).instance._registeredTools.survey.handler(sheet("Сортировка"), {});
    ok("перезапуск ядра: третий лист по той же задаче — по-прежнему отказ", () => assert.match(thirdAfter.content[0].text, /Третий лист/));
    const specAfter = await (c2 as any).jarvisServer(() => j2, false).instance._registeredTools.spec.handler(
      { title: "Отзывы", goal: "Раздел отзывов", decisions: [{ text: "Без модерации", source: "chose" }], done: ["раздел виден"] },
      {},
    );
    ok("мини-ТЗ собирается из обоих листов задачи, ответы — по листам", () => {
      assert.match(specAfter.content[0].text, /в ленте/);
      const sp = j2.items.findLast((x) => x.k === "spec") as any;
      assert.deepEqual(sp.sheets.map((s: any) => s.title), ["Отзывы", "Модерация"]);
      assert.match(sp.answers, /Опрос «Отзывы» \(лист 1 из 2\)[\s\S]*Опрос «Модерация» \(лист 2 из 2\)/);
    });
    const afterSpec = await (c2 as any).jarvisServer(() => j2, false).instance._registeredTools.survey.handler(sheet("Логотип"), {});
    ok("после мини-ТЗ новый лист — новая задача, лист 1", () => {
      assert.match(afterSpec.content[0].text, /показан владельцу/);
      assert.doesNotMatch(afterSpec.content[0].text, /уточнение/);
      assert.equal((j2.items.findLast((x) => x.k === "survey") as any).wave, 1);
    });
    for (const r of [...c2.runs.values()]) r.stop();

    // Обычная реплика владельца после ответов кончает задачу опроса: следующий лист — новая задача
    // тот же разговор c: два листа отвечены, ТЗ нет
    c.sendJarvis("Теперь другое: спроси про логотип");
    await tick();
    const fresh = await tools.survey.handler(sheet("Логотип"), {});
    const morning = await (c as any).jarvisServer(() => j, true).instance._registeredTools.spec.handler({ title: "x", goal: "xxxxx", decisions: [{ text: "x", source: "assumed" }], done: ["x"] }, {});
    ok("после обычной реплики владельца лист открывается как первый; в утреннем обходе мини-ТЗ — отказ", () => {
      assert.match(fresh.content[0].text, /показан владельцу/);
      assert.equal(lastSheet().wave, 1);
      assert.equal((j.items.filter((x) => x.k === "survey")[1] as any).ownerSpoke, true, "отметка на листе — переживает перезапуск");
      assert.match(morning.content[0].text, /утреннем обходе/);
    });
    for (const r of [...c.runs.values()]) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Лист опроса у исполнителя (фаза 1.3): сервер owner, ожидание без отчёта, ответ владельца продолжает работу ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-wsurvey-"));
    const projs = [{ id: "doc:site", name: "Site", path: dir, kind: "documents", status: "pinned" }] as any[];
    const { sessions, q: multiQuery } = multiSdk();
    const settings = fakeSettings({ autoChainLimit: 2 });
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, weeklyLimitPct: () => 10, query: multiQuery, persist: false, reportGapMs: 0,
    });
    const signal = () => ({ signal: new AbortController().signal });
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as { code?: number }).code;
      }
      return 0;
    };
    const owner2 = (s: FakeSession) => s.options.mcpServers.owner.instance._registeredTools;
    const j = c.sendJarvis("Сделай отзывы на сайте");
    await tick();
    const js = sessions[0]!;
    init(js, "wsv-j");
    await jarvisTools(js).dispatch_worker.handler({ project: "Site", role: "work", task: "Сделай раздел отзывов на сайте" }, {});
    await tick();
    reply(js, say("Запустил исполнителя."));
    await endTurn(js);
    const ws = sessions[1]!;
    init(ws, "wsv-w");
    const w = [...c.runs.values()].find((r) => r.kind === "worker")!;
    const owner = () => ws.options.mcpServers.owner.instance._registeredTools;
    const gate = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ws.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: OWNER_SURVEY, tool_input: input, ...extra });
    const viaCard = await ws.options.canUseTool(OWNER_SURVEY, { title: "Порт", questions: [{ text: "Оставить панель на 127.0.0.1:4780 с x-jarvis?" }] }, signal());
    const fromMain = await gate({ title: "Порт", questions: [{ text: "Оставить панель на 127.0.0.1:4780?" }] });
    const fromSub = await gate({ title: "Порт", questions: [{ text: "Да?" }] }, { agent_id: "a1" });
    ok("исполнитель с правками получает сервер owner и строку о листе в рамке; лист — без карточки в любом режиме, текст вопроса правилами ядра не режется; субагенту — отказ", () => {
      assert.ok(owner().survey);
      assert.match(ws.options.systemPrompt.append, /mcp__owner__survey/);
      assert.ok(!js.options.mcpServers.owner, "у Джарвиса свой инструмент листа");
      assert.equal(viaCard.behavior, "allow");
      assert.deepEqual(fromMain, {});
      assert.equal(fromSub.hookSpecificOutput.permissionDecision, "deny");
      // исключение — у запуска, которому сервер дало ядро, а не у имени: по одному имени вход ищется правилами ядра
      assert.ok(ownerGateReason(OWNER_SURVEY, { questions: [{ text: "127.0.0.1:4780 и x-jarvis" }] }));
    });

    const v0 = c.list();
    const opened = await owner().survey.handler({ title: "Отзывы", project: "Чужой проект", questions: [{ text: "Кто проверяет отзывы?", options: [{ label: "Вручную" }, { label: "Без модерации" }] }, { text: "Звёзды у отзыва?", options: [{ label: "Да" }, { label: "Нет" }] }] }, {});
    const v1 = c.list();
    const second = await owner().survey.handler({ title: "Ещё", questions: [{ text: "Да?" }] }, {});
    const jPrompts = js.prompts.length;
    reply(ws, say("Жду ответов владельца."));
    await endTurn(ws);
    await tick();
    const v2 = c.list();
    const sheet = w.items.findLast((x) => x.k === "survey") as any;
    const del = () => j.items.find((x) => x.k === "delegation" && x.runId === w.id) as any;
    ok("исполнитель открыл лист и закончил ход: отчёта Джарвису нет, слот свободен, карточка делегирования «ждёт твоих ответов», лист в его ленте с проектом запуска", () => {
      assert.match(opened.content[0].text, /показан владельцу\. Закончи ход/);
      assert.match(second.content[0].text, /уже открыт твой опрос/);
      assert.deepEqual([sheet.state, sheet.project, sheet.questions.length], ["open", "Site", 2]);
      assert.equal(w.status, "idle");
      assert.equal(w.isActive, false);
      assert.equal(w.view().pending, 0);
      assert.deepEqual(w.view().survey, { id: sheet.id, title: "Отзывы", count: 2 });
      assert.equal(js.prompts.length, jPrompts, "Джарвис отдельным ходом не просыпается");
      assert.equal(j.status, "idle");
      assert.equal(del().state, "waiting");
      assert.match(del().summary, /ждёт твоих ответов на опрос «Отзывы» \(2 вопр\.\)/);
    });
    const name = (id: string | null) => (id === "doc:site" ? "Site" : "проект");
    ok("панель: лист — одно уведомление вне вкладки (проект и название, без вопросов); конец хода с листом — не «закончил»; в «Агентах» и «Ждут тебя» запуск ждёт", () => {
      const news = awayNews(v0 as any, v1 as any, name);
      assert.deepEqual(news, [{ tag: "card", who: "Site", title: "Опрос ждёт твоих ответов · Site", body: "«Отзывы» · 2 вопр.", href: `#/r/${w.id}` }]);
      assert.ok(!JSON.stringify(news).includes("Кто проверяет"));
      assert.deepEqual(awayNews(v1 as any, v2 as any, name), []);
      assert.deepEqual(agentRows(undefined, v2 as any).rows.map((x) => `${x.key}:${x.state}`), [`${w.id}:waiting`]);
      assert.deepEqual(liveGroups(undefined, Date.now(), v2 as any).decisions.map((r) => r.id), [w.id]);
      // лист Джарвиса: уведомление о листе, а не «Джарвис ответил», когда его ход кончится следующим снимком
      const jv = (status: string, survey: unknown) => ({ id: "j1", kind: "jarvis", status, pending: 0, projectId: null, parentRunId: null, title: "Джарвис", survey }) as any;
      const s = { id: "s1", title: "Экран", count: 4 };
      assert.deepEqual(awayNews([jv("working", null)], [jv("working", s)], name).map((x) => x.title), ["Опрос ждёт твоих ответов · Джарвис"]);
      assert.deepEqual(awayNews([jv("working", s)], [jv("idle", s)], name), []);
      assert.deepEqual(awayNews([jv("idle", s)], [jv("idle", null)], name), [], "лист закрыт или отвечен — событий нет");
    });

    const told = await jarvisTools(js).message_worker.handler({ runId: w.id, text: "Делай с ручной модерацией" }, {});
    const listed = await jarvisTools(js).list_workers.handler({}, {});
    const wPrompts = ws.prompts.length;
    ok("Джарвис за владельца не отвечает: message_worker исполнителю с открытым листом — отказ, сообщение не ушло; автопродолжения нет; list_workers называет лист, а не «итог»", () => {
      assert.match(told.content[0].text, /отвечает только владелец/);
      assert.match(listed.content[0].text, /ждёт ответов владельца на свой опрос «Отзывы»/);
      assert.doesNotMatch(listed.content[0].text, /итог: Жду ответов/);
      assert.equal(ws.prompts.length, wPrompts);
      // открытый лист: ни продолжения, ни просьбы об отчёте — исполнитель ждёт владельца
      assert.deepEqual((c as any).cutPlan(w, null, 0), { act: "report", why: "исполнитель ждёт владельца" });
    });
    c.sendJarvis("Как там отзывы?");
    await tick();
    ok("Джарвис узнаёт о ждущем листе строкой в сообщении ядра", () => assert.match(js.prompts.at(-1)!, new RegExp(`#/r/${w.id} \\(Site, «.*»\\) ждёт ответов владельца на свой опрос «Отзывы» \\(2 вопр\\.\\)`)));
    reply(js, say("Ждём ответов владельца."));
    await endTurn(js);

    // Ответ владельца: сообщение в запуск исполнителя, короткая строка в ленте, автоцепочка обнулена
    assert.equal(code(() => c.answerSurvey(sheet.id, { answers: [{ q: "q1", picked: ["zz"] }] })), 400);
    (c as any).turnDepth = 2;
    (c as any).chainOf.set(w.id, 2);
    const jBefore = js.prompts.length;
    c.answerSurvey(sheet.id, { answers: [{ q: "q1", picked: ["a"] }, { q: "q2", delegated: true }] });
    await tick();
    ok("ответ на лист исполнителя продолжает его работу: полный текст ему, в ленте короткая строка, Джарвис не будится, глубина цепочки — ноль", () => {
      const got = ws.prompts.at(-1)!;
      assert.match(got, /Ответы владельца на твой опрос «Отзывы» \(отвечено 2 из 2\)/);
      assert.match(got, /Выбрано: Вручную/);
      assert.match(got, /РЕШИ САМ — владелец оставил этот вопрос тебе: реши и назови решение в отчёте/);
      assert.match(got, /Продолжай работу/);
      assert.doesNotMatch(got, /mcp__jarvis__spec|додумал Джарвис/);
      assert.equal((w.items.findLast((x) => x.k === "user") as any).text, "Ответы на опрос «Отзывы» · 2 из 2");
      assert.equal(w.status, "working");
      assert.equal(w.view().survey, null);
      assert.equal(del().state, "running");
      assert.equal(js.prompts.length, jBefore);
      assert.equal((c as any).turnDepth, 0);
      assert.equal((c as any).chainOf.has(w.id), false);
    });
    reply(ws, say("Сделал отзывы с ручной модерацией, звёзды добавил."));
    await endTurn(ws);
    await tick();
    ok("итог исполнителя после ответов уходит Джарвису обычным отчётом", () => {
      assert.match(js.prompts.at(-1)!, /Сделал отзывы с ручной модерацией/);
      assert.equal(del().state, "done");
    });
    reply(js, say("Готово."));
    await endTurn(js);

    // «Остальное реши сам», потолок двух листов, реплика владельца, остановка и закрытие
    await owner().survey.handler({ title: "Фото", questions: [{ text: "Фото в отзывах?" }] }, {});
    reply(ws, say("Жду ответов владельца."));
    await endTurn(ws);
    const photo = w.items.findLast((x) => x.k === "survey") as any;
    c.answerSurvey(photo.id, { answers: [], finish: true });
    await tick();
    const afterFinish = await owner().survey.handler({ title: "Ещё фото", questions: [{ text: "Размер?" }] }, {});
    ok("«Остальное реши сам» на листе исполнителя: новый лист — отказ; общий признак Джарвиса не тронут", () => {
      assert.match(afterFinish.content[0].text, /Остальное реши сам/);
      assert.equal((c as any).surveyDone, false);
    });
    reply(ws, say("Решил сам."));
    await endTurn(ws);
    c.sendRun(w.id, "Теперь про сортировку");
    await tick();
    const fresh = await owner().survey.handler({ title: "Сортировка", questions: [{ text: "Новые сверху?" }] }, {});
    ok("после обычной реплики владельца в запуске лист открывается снова, как первый", () => {
      assert.match(fresh.content[0].text, /показан владельцу/);
      assert.equal((w.items.findLast((x) => x.k === "survey") as any).wave, 1);
    });
    reply(ws, say("Жду ответов владельца."));
    await endTurn(ws);

    // Перезапуск ядра: лист остаётся открытым, сервер owner у восстановленного исполнителя есть, ответ поднимает его через resume
    const saved = [snap(j), snap(w)];
    for (const r of [...c.runs.values()]) r.stop();
    const { sessions: s2, q: q2fake } = multiSdk();
    const c2 = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, query: q2fake, persist: false, reportGapMs: 0,
    });
    // снимок сделан до остановки: лист открыт
    c2.restoreAll(saved as any);
    const w2 = c2.get(w.id);
    const restored = w2.items.findLast((x) => x.k === "survey") as any;
    ok("перезапуск: лист исполнителя открыт, запуск «остановлен», но ждёт владельца", () => {
      assert.equal(restored.state, "open");
      assert.equal(w2.status, "stopped");
      assert.equal(w2.view().survey?.title, "Сортировка");
      assert.deepEqual(agentRows(undefined, c2.list() as any).rows.map((x) => `${x.key}:${x.state}`), [`${w.id}:waiting`]);
    });
    c2.answerSurvey(restored.id, { answers: [{ q: "q1", own: "да, новые сверху" }] });
    await tick();
    // отчёт исполнителя поднимет разговор Джарвиса новой сессией: сессию исполнителя берём сразу
    const ws2 = s2.at(-1)!;
    ok("перезапуск: ответ поднял исполнителя через resume, с сервером owner", () => {
      assert.equal(ws2.options.resume, "wsv-w");
      assert.ok(ws2.options.mcpServers.owner);
      assert.match(ws2.prompts.at(-1)!, /Своими словами: «да, новые сверху»/);
    });
    reply(ws2, say("Сделал."));
    await endTurn(ws2);
    await owner2(ws2).survey.handler({ title: "Пагинация", questions: [{ text: "По 10?" }] }, {});
    c2.stopRun(w2.id);
    ok("остановка закрывает лист исполнителя со словами", () => {
      const it = w2.items.findLast((x) => x.k === "survey") as any;
      assert.deepEqual([it.state, it.closedWhy], ["closed", "запуск остановлен"]);
      assert.equal(w2.view().survey, null);
    });
    for (const r of [...c2.runs.values()]) r.stop();

    // Кому лист: ручная сессия — да; разведка, утренний планировщик (роль без родителя) — нет; закрытие владельцем
    const manual = c.startWorker({ projectId: "doc:site", task: "Посмотри отзывы", model: "claude-haiku-5-5", mode: "plan" });
    await tick();
    const ms = sessions.at(-1)!;
    const morningPlan = c.startWorker({ projectId: "doc:site", task: "План отзывов утром", model: "claude-haiku-5-5", mode: "plan", role: "plan" });
    await tick();
    const mp = sessions.at(-1)!;
    // слоты нужны разведке и планировщику Джарвиса ниже
    manual.stop();
    morningPlan.stop();
    const jNow = c.jarvis();
    await jarvisTools(js).dispatch_worker.handler({ project: "Site", role: "inspect", task: "Разведка отзывов на сайте" }, {});
    await jarvisTools(js).dispatch_worker.handler({ project: "Site", role: "plan", task: "План раздела отзывов на сайте" }, {});
    await tick();
    const runs = [...c.runs.values()].filter((r) => r.kind === "worker" && r.parentRunId === jNow.id);
    const scout = runs.find((r) => r.role === "inspect")!;
    const planner = runs.find((r) => r.role === "plan")!;
    const optsOf = (r: Run) => sessions.find((s) => s.options.title === r.title)!.options;
    // Что дал встроенный сервер owner: лист — тем, у кого владелец рядом; сообщение о проблеме среды — каждому исполнителю ведущего
    const given = (o: any) => Object.keys(o.mcpServers?.owner?.instance?._registeredTools ?? {});
    ok("лист у ручной сессии и планировщика Джарвиса есть; у разведки и у планировщика без Джарвиса (утренний обход) — нет, им сервер owner даёт сообщение о проблеме; будильник для себя — только исполнителям ведущего", () => {
      assert.deepEqual(given(ms.options), ["survey"], "ручная сессия");
      assert.deepEqual(given(mp.options), ["report_problem"], "планировщик без родителя — утренний обход");
      assert.deepEqual(given(optsOf(scout)), ["report_problem", "wake_me"], "разведка");
      assert.deepEqual(given(optsOf(planner)), ["survey", "report_problem", "wake_me"], "планировщик Джарвиса");
      assert.match(optsOf(planner).systemPrompt.append, /mcp__owner__survey/);
      assert.doesNotMatch(optsOf(scout).systemPrompt.append, /mcp__owner__survey/);
      assert.match(optsOf(scout).systemPrompt.append, /mcp__owner__report_problem/);
    });
    // Сервер проекта с тем же именем (из .mcp.json) у разведки: послабления листа нет — правила ядра и политика разведки
    const so = optsOf(scout);
    const scoutHook = await so.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: OWNER_SURVEY, tool_input: { title: "x", questions: [{ text: "открой 127.0.0.1:4780" }] } });
    const scoutCall = await so.canUseTool(OWNER_SURVEY, { title: "x", questions: [{ text: "Да?" }] }, signal());
    ok("чужой сервер owner у запуска без листа ядра: вход ищется правилами ядра, без карточки не проходит", () => {
      assert.equal(scoutHook.hookSpecificOutput?.permissionDecision, "ask");
      assert.notEqual(scoutCall.behavior, "allow");
    });
    // Закрытие листа планировщика владельцем: хода нет, карточка выходит из «ждёт», Джарвис узнаёт строкой
    const ps = sessions.find((s) => s.options.title === planner.title)!;
    init(ps, "wsv-p");
    await ps.options.mcpServers.owner.instance._registeredTools.survey.handler({ title: "Модерация в плане", questions: [{ text: "Нужна модерация?" }] }, {});
    reply(ps, say("Жду ответов владельца."));
    await endTurn(ps);
    const pSheet = planner.items.findLast((x) => x.k === "survey") as any;
    const psPrompts = ps.prompts.length;
    c.closeSurvey(pSheet.id);
    await tick();
    ok("лист исполнителя закрыт владельцем без ответов: исполнитель стоит, карточка делегирования «остановлен» со словами, Джарвису — строка", () => {
      assert.equal(ps.prompts.length, psPrompts);
      assert.equal(planner.view().survey, null);
      const d = jNow.items.find((x) => x.k === "delegation" && x.runId === planner.id) as any;
      assert.equal(d.state, "stopped");
      assert.match(d.summary, /закрыт без ответов/);
      assert.ok(jNow.carry.some((s) => s.includes(`опрос исполнителя #/r/${planner.id}`)));
    });
    for (const r of [...c.runs.values()]) r.stop();
    void manual;
    void morningPlan;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Сообщение о проблеме среды (report_problem на сервере owner): правило без карточки и что ядро делает с текстом ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-problem-"));
    const agentDir = path.join(dir, "agent");
    fs.mkdirSync(agentDir);
    const file = path.join(agentDir, "TASKS.md");
    fs.writeFileSync(file, "# Задачи\n\n## В работе\n\n## Жду\n\n## Когда-нибудь\n\n## Сделано\n");
    const projs = [{ id: "doc:site", name: "Site", path: dir, kind: "documents", status: "pinned", hasProjectMd: true }] as any[];
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ autoChainLimit: 2 }), weeklyLimitPct: () => 10, query: q, persist: false, reportGapMs: 0, agentDir,
    });
    tidiedToday(c);
    const signal = () => ({ signal: new AbortController().signal });
    const j = c.sendJarvis("Разведай сайт");
    await tick();
    const js = sessions[0]!;
    init(js, "pb-j");
    await jarvisTools(js).dispatch_worker.handler({ project: "Site", role: "inspect", task: "Разведай раздел отзывов на сайте" }, {});
    await tick();
    reply(js, say("Запустил разведку."));
    await endTurn(js);
    const scout = [...c.runs.values()].find((r) => r.kind === "worker")!;
    const ss = sessions[1]!;
    init(ss, "pb-s");
    // Ручная сессия владельца: сообщения о проблеме ядро ей не давало — то же имя придёт только от сервера проекта (.mcp.json)
    const manual = c.startWorker({ projectId: "doc:site", task: "Посмотри отзывы", model: "claude-haiku-5-5", mode: "default" });
    await tick();
    const ms = sessions.at(-1)!;
    const hook = (s: FakeSession, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => s.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: OWNER_PROBLEM, tool_input: input, ...extra });
    // в тексте по делу — адрес ядра и имя ключа: правила ядра его не ищут, как и вопросы листа
    const about = { what: "Ключ OPENAI_API_KEY из .env не принимает сервис, а страница http://127.0.0.1:4780 из проекта не открывается", blocks: false };
    const own = await hook(ss, about);
    const ownCall = await ss.options.canUseTool(OWNER_PROBLEM, about, signal());
    const sub = await hook(ss, about, { agent_id: "sub-1" });
    const foreign = await hook(ms, about);
    ok("report_problem — разведке без карточки и без поиска правилами ядра, субагенту — отказ; то же имя от сервера проекта у запуска, которому ядро его не давало, идёт по общим правилам", () => {
      assert.deepEqual(own, {});
      assert.equal(ownCall.behavior, "allow");
      assert.equal(sub.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(sub.hookSpecificOutput?.permissionDecisionReason ?? "", /О проблеме среды сообщает сам исполнитель/);
      assert.equal(foreign.hookSpecificOutput?.permissionDecision, "ask");
      // чистые функции политики: факт ownerProblem решает, а не одно имя инструмента
      assert.equal(ownProblem(OWNER_PROBLEM, { kind: "worker", ownerProblem: true }), true);
      assert.deepEqual([ownProblem(OWNER_PROBLEM, { kind: "worker" }), ownProblem(OWNER_PROBLEM, { kind: "jarvis", ownerProblem: true }), ownProblem(OWNER_SURVEY, { kind: "worker", ownerProblem: true })], [false, false, false]);
    });

    const tool = ss.options.mcpServers.owner.instance._registeredTools.report_problem;
    const said = async (a: Record<string, unknown>) => (await tool.handler(a, {})).content[0].text as string;
    const SECRET = "sk-problem-secret-0123456789";
    setVaultSecrets([SECRET]);
    const light = await said({ what: `Файла docs/reviews.md, на который ссылается задача, нет; ключ ${SECRET} в .env устарел`, tried: "Искал по всему проекту", blocks: false });
    const waitingAfterLight = tasks.list(file).filter((t) => t.section === "Жду").length;
    const lightCarry = j.carry.at(-1) ?? "";
    const hard = await said({ what: "Сервис отзывов отвечает 401: ключ REVIEWS_KEY не работает", blocks: true });
    const hardAgain = await said({ what: "Тот же ключ REVIEWS_KEY не работает и на второй странице", blocks: true });
    const waiting = tasks.list(file).filter((t) => t.section === "Жду" && !t.done);
    const short = await said({ what: "плохо" });
    for (let i = 0; i < 2; i++) await said({ what: `Ещё одна проблема среды номер ${i}` });
    const over = await said({ what: "Шестое сообщение о проблеме среды" });
    setVaultSecrets([]);
    ok("report_problem: обойдённая проблема — заметка в ленте запуска и строка ведущему с его ближайшим ходом (в рамке, без значения ключа), пункта «Жду» нет", () => {
      assert.match(light, /^Принято: ведущий увидит сообщение со своим ближайшим ходом\. Продолжай задачу\.$/);
      assert.equal(waitingAfterLight, 0);
      const note = scout.items.find((x) => x.k === "note" && x.text.startsWith("Исполнитель сообщил о проблеме среды: ")) as any;
      assert.ok(note && note.tone === "amber" && note.text.includes("Пробовал: Искал по всему проекту"));
      assert.match(lightCarry, new RegExp(`^Исполнитель #/r/${scout.id} \\(Site, «[^»]+»\\) сообщил о проблеме среды; работу он продолжает:\\n\\[Начало сообщения исполнителя · метка [0-9a-f]{12}\\.`));
      assert.ok(!lightCarry.includes(SECRET) && !note.text.includes(SECRET));
      // ведущего сообщение не будит: нового хода у него нет
      assert.equal(js.prompts.length, 1);
    });
    ok("report_problem: блокирующая проблема — ещё и пункт «Жду» с пометкой «от исполнителя», один на запуск; пустое сообщение и шестое подряд — отказ", () => {
      assert.match(hard, /Владельцу добавлен пункт «Жду» с пометкой «от исполнителя»\. Доделай то, что от проблемы не зависит/);
      assert.equal(waiting.length, 1);
      assert.match(waiting[0]!.title, new RegExp(`^От исполнителя #/r/${scout.id} \\(Site\\): Сервис отзывов отвечает 401`));
      assert.ok(!/добавлен пункт «Жду»/.test(hardAgain));
      assert.ok(j.carry.some((s) => s.includes("Пункт «Жду» с пометкой «от исполнителя» ядро уже добавило")));
      assert.ok(scout.items.some((x) => x.k === "note" && x.tone === "coral" && x.text.includes("блокирует задачу")));
      assert.match(short, /^Опиши проблему/);
      assert.match(over, new RegExp(`^Сообщений о проблемах в этом запуске уже ${PROBLEMS_MAX}`));
    });

    // Слова исполнителя в строке задачи: знаки формата (тире, [[проект]], «срок дата») не меняют название, проект и срок
    const second = c.startWorker({ projectId: "doc:site", task: "Проверь раздел цен", model: "claude-haiku-5-5", mode: "default", role: "inspect", parentRunId: j.id });
    await tick();
    const s2 = sessions.at(-1)!;
    const tool2 = s2.options.mcpServers.owner.instance._registeredTools.report_problem;
    await tool2.handler({ what: "Ключ PRICES_KEY в .env — сервис отдаёт 401, см. [[orion]], срок 2026-01-01", blocks: true }, {});
    const tricky = tasks.list(file).find((t) => t.text.includes(`#/r/${second.id} `));
    // Счёт — по заметкам ленты, а не в памяти ядра: запуск, поднятый после перезапуска с теми же заметками, шестого не отправит
    for (let i = 0; i < PROBLEMS_MAX - 1; i++) second.note(`Исполнитель сообщил о проблеме среды: восстановлено из журнала ${i}`, "amber");
    const afterRestart = (await tool2.handler({ what: "Шестое сообщение после перезапуска ядра" }, {})).content[0].text as string;
    ok("report_problem: тире, [[проект]] и «срок дата» в словах исполнителя не режут название пункта «Жду» и не меняют его проект и срок; потолок сообщений считается по ленте запуска", () => {
      assert.deepEqual(tasks.plainTitle("Ключ X в .env — сервис отдаёт 401, см. [[orion]], срок 2026-01-01"), "Ключ X в .env: сервис отдаёт 401, см. orion, до 2026-01-01");
      assert.equal(tasks.plainTitle("Обычный текст без знаков формата"), "Обычный текст без знаков формата");
      assert.ok(tricky);
      assert.equal(tricky!.title, `От исполнителя #/r/${second.id} (Site): Ключ PRICES_KEY в .env: сервис отдаёт 401, см. orion, до 2026-01-01`);
      assert.deepEqual([tricky!.project, tricky!.due, tricky!.since], [waiting[0]!.project, null, tasks.today()]);
      assert.match(afterRestart, new RegExp(`^Сообщений о проблемах в этом запуске уже ${PROBLEMS_MAX}`));
    });
    for (const r of [...c.runs.values()]) r.stop();
    void manual;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
