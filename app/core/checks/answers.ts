// Слова владельца доходят до модели: ответы на опрос, сообщения во время пересменки, непрочитанное после остановки, сбоя и
// перезапуска, сохранённый разбор «От тебя», письма и передача исполнителя. Какой риск держит проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Attachments } from "../attachments.ts";
import type { Control } from "../control.ts";
import type { Run } from "../runner.ts";
import { code, desk, endTurn, type FakeSession, jarvisTools, ok, reply, say, tick, until } from "./kit.ts";

type Desk = ReturnType<typeof desk>;
const times = (text: string, word: string) => text.split(word).length - 1;
const all = (t: Desk) => t.sessions.flatMap((s) => s.prompts).join("\n");
const sheet = (r: Run) => r.items.findLast((x) => x.k === "survey") as any;
const said = async (s: FakeSession, tool: string, a: Record<string, unknown>) => (await jarvisTools(s)[tool].handler(a, {})).content[0].text as string;

export async function answers() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-answers-"));
  const stands: Desk[] = [];
  const make = (over?: Record<string, unknown>) => (stands.push(desk(root, over)), stands.at(-1)!);
  try {
    await survey(make());
    await workerSheet(make());
    await handoff(make);
    await unread(make);
    await queued(make());
    await files(root, make);
    await review(make());
    await leads(make());
  } finally {
    for (const t of stands) await t.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const SHEET = {
  title: "Касса",
  questions: [
    { text: "Какие способы оплаты?", kind: "multi", options: [{ label: "Карта" }, { label: "Наличные" }, { label: "Рассрочка" }] },
    { text: "Нужен ли чек?", options: [{ label: "Да" }, { label: "Нет" }] },
    { text: "Какой цвет кнопки?", options: [{ label: "Лайм" }, { label: "Белый" }] },
  ],
};

async function survey(t: Desk) {
  const c = t.boot();
  c.sendJarvis("Сделай кассу");
  const s = await t.session("Сделай кассу");
  await said(s, "survey", SHEET);
  const item = sheet(c.jarvis());
  const early = [await said(s, "dispatch_worker", { project: "P", role: "work", task: "Сделай кассу целиком" }), await said(s, "survey", SHEET)];
  const n = c.runs.size;
  reply(s, say("Открыл лист."));
  await endTurn(s);
  const bad: Record<string, unknown> = {
    "пустой": { answers: [] }, "неизвестный вариант": { answers: [{ q: "q1", picked: ["z"] }] }, "неизвестный вопрос": { answers: [{ q: "q9", picked: ["a"] }] },
    "два у выбора одного": { answers: [{ q: "q2", picked: ["a", "b"] }] }, "два ответа на один вопрос": { answers: [{ q: "q2", picked: ["a"] }, { q: "q2", picked: ["b"] }] },
  };
  const refused = Object.values(bad).map((b) => code(() => c.answerSurvey(item.id, b as any)));
  const open = [sheet(c.jarvis()).state, s.prompts.length];
  c.answerSurvey(item.id, { answers: [{ q: "q1", picked: ["a", "c"], own: "Рассрочка только от 10 000" }, { q: "q2", delegated: true }], extra: "Касса нужна к пятнице", finish: true });
  await until(() => s.prompts.length > 1);
  const got = s.prompts.at(-1)!;
  const twice = [code(() => c.answerSurvey(item.id, { answers: [{ q: "q2", picked: ["a"] }] })), code(() => c.closeSurvey(item.id))];
  const more = await said(s, "survey", SHEET);
  ok("опрос: пока лист открыт, работа не запускается; негодный ответ отклонён, лист остаётся; доходит всё выбранное, свои слова, «реши сам» и дополнение; дважды не отправить", () => {
    assert.match(early[0]!, /опрос|лист/i);
    assert.match(early[1]!, /уже открыт/);
    assert.equal(c.runs.size, n);
    assert.deepEqual(refused, Object.keys(bad).map(() => 400));
    assert.deepEqual(open, ["open", 1]);
    for (const x of ["Карта", "Рассрочка только от 10 000", "Рассрочка", "РЕШИ САМ", "Касса нужна к пятнице", "Какой цвет кнопки?"]) assert.ok(got.includes(x), x);
    assert.match(got, /Выбрано: Карта; Рассрочка/);
    assert.ok(!got.includes("Наличные"));
    assert.deepEqual(twice, [409, 409]);
    assert.match(more, /Остальное реши сам/);
  });
  reply(s, say("Делаю."));
  await endTurn(s);
  c.sendJarvis("Теперь склад");
  await until(() => s.prompts.length > 2);
  await said(s, "survey", { title: "Склад", questions: [{ text: "Начать с приёмки?" }] });
  reply(s, say("Открыл лист."));
  await endTurn(s);
  c.closeSurvey(sheet(c.jarvis()).id);
  await tick();
  const quiet = s.prompts.length;
  c.sendJarvis("Как погода?");
  await until(() => s.prompts.length > quiet);
  ok("владелец закрыл опрос без ответов: хода нет, а со следующим сообщением Джарвис узнаёт, что задачу запускать нельзя", () => {
    assert.equal(quiet, 3);
    assert.match(s.prompts.at(-1)!, /закрыл твой опрос «Склад» без ответов: эту задачу не запускай[\s\S]*Как погода\?$/);
  });
}

async function workerSheet(t: Desk) {
  const c = t.boot();
  await t.talk(c, "Собери форму");
  const { r, s } = await t.work(c, "Форма заявки");
  await s.options.mcpServers.owner.instance._registeredTools.survey.handler({ title: "Форма", questions: [{ text: "Поля?" }] }, {});
  const id = sheet(r).id;
  c.stopRun(r.id);
  await tick();
  ok("исполнителя остановили с открытым листом: лист закрыт, ответить в пустоту нельзя", () => {
    assert.notEqual(sheet(r).state, "open");
    assert.equal(code(() => c.answerSurvey(id, { answers: [{ q: "q1", own: "Имя и телефон" }] })), 409);
  });
}

/** Старый разговор уже пишет итог: написанное в эти минуты прочтёт только новый. */
async function handoff(make: () => Desk) {
  const start = async (t: Desk) => {
    const c = t.boot();
    const s = await t.talk(c, "Начнём");
    c.handoffLead("jarvis");
    await until(() => s.prompts.length > 1);
    c.sendJarvis("ПОРУЧЕНИЕ-ВО-ВРЕМЯ");
    await tick();
    return { c, s, old: c.jarvis().id };
  };
  const done = make();
  const a = await start(done);
  a.c.sendRun(a.old, "УТОЧНЕНИЕ-СО-СТРАНИЦЫ");
  const early = times(all(done), "ПОРУЧЕНИЕ-ВО-ВРЕМЯ");
  reply(a.s, say("Итог записан."));
  await endTurn(a.s);
  await until(() => done.sessions.length > 1);
  const next = await done.session("УТОЧНЕНИЕ-СО-СТРАНИЦЫ");
  ok("два поручения во время пересменки доходят из чата и со страницы запуска по порядку и без повтора", () => {
    assert.match(next.prompts.join("\n"), /ПОРУЧЕНИЕ-ВО-ВРЕМЯ[\s\S]*УТОЧНЕНИЕ-СО-СТРАНИЦЫ/);
    assert.equal(times(all(done), "УТОЧНЕНИЕ-СО-СТРАНИЦЫ"), 1);
  });

  const stopped = make();
  const b = await start(stopped);
  b.c.stopRun(b.old);
  await tick();
  b.c.sendJarvis("Продолжай");
  await stopped.session("ПОРУЧЕНИЕ-ВО-ВРЕМЯ");

  const killed = make();
  const d = await start(killed);
  const c2 = killed.again(d.c);
  c2.sendJarvis("Ты здесь?");
  await killed.session("ПОРУЧЕНИЕ-ВО-ВРЕМЯ");
  ok("сообщение, написанное во время пересменки, доходит ровно один раз: пересменка дошла до конца, остановлена владельцем или оборвана перезапуском ядра", () => {
    assert.equal(early, 0);
    assert.notEqual(a.c.jarvis().id, a.old);
    assert.match(stopped.sessions.at(-1)!.prompts[0]!, /ПОРУЧЕНИЕ-ВО-ВРЕМЯ[\s\S]*Продолжай$/);
    for (const t of [done, stopped, killed]) assert.equal(times(all(t), "ПОРУЧЕНИЕ-ВО-ВРЕМЯ"), 1);
  });
}

/** Дописанное посреди хода: программа могла его не прочесть. */
async function unread(make: () => Desk) {
  const cases: Record<string, (t: Desk, c: Control, r: Run, s: FakeSession) => Promise<Control>> = {
    "«Остановить»": async (_t, c, r) => (c.stopRun(r.id), c),
    "процесс упал": async (_t, c, _r, s) => (s.push({ crash: "процесс упал" }), c),
    "ядро перезапущено": async (t, c) => t.again(c),
    "программа не подтвердила приём": async (_t, c, _r, s) => {
      s.push({ type: "delivery", attempts: s.attempts.splice(1), state: "uncertain" });
      await tick();
      await endTurn(s);
      return c;
    },
  };
  const got: Record<string, string> = {};
  const lone: Record<string, string> = {};
  for (const who of ["исполнитель", "Джарвис"]) for (const [name, cut] of Object.entries(cases)) {
    const what = `${who}: ${name}`;
    const t = make();
    const c = t.boot();
    if (who === "исполнитель") await t.talk(c, "Начнём");
    else c.sendJarvis("Собери шапку");
    const { r, s } = who === "исполнитель" ? await t.work(c, "Собери шапку") : { r: c.jarvis(), s: await t.session("Собери шапку") };
    c.sendRun(r.id, "КНОПКА-СИНЯЯ");
    await until(() => s.prompts.length > 1);
    const after = await cut(t, c, r, s);
    await tick();
    await tick();
    const n = [t.sessions.length, s.prompts.length] as const;
    after.sendRun(r.id, "Продолжай");
    await until(() => t.sessions.length > n[0] || s.prompts.length > n[1]);
    await tick();
    got[what] = t.sessions.length > n[0] ? t.sessions.at(-1)!.prompts.join("\n") : s.prompts.slice(n[1]).join("\n");
  }
  // Первое сообщение: процесс умер, не начав хода
  for (const what of ["процесс упал", "«Остановить»"]) {
    const t = make();
    const c = t.boot();
    c.sendJarvis("ПЕРВОЕ-ПОРУЧЕНИЕ");
    await until(() => t.sessions.length > 0);
    if (what === "процесс упал") t.sessions[0]!.end();
    else c.stopRun(c.jarvis().id);
    await tick();
    await tick();
    const n = t.sessions.length;
    c.sendJarvis("Ты здесь?");
    await until(() => t.sessions.length > n);
    await tick();
    lone[what] = t.sessions.slice(n).flatMap((s) => s.prompts).join("\n");
  }
  ok("поправка посреди хода не пропадает: после остановки, сбоя, перезапуска и молчания программы она едет со следующим сообщением, Джарвису — ровно один раз", () => {
    for (const [what, text] of Object.entries(got)) {
      // Исполнителю ядро прикладывает ещё и список требований задачи: там поправка названа второй раз намеренно
      if (what.startsWith("Джарвис")) assert.equal(times(text, "КНОПКА-СИНЯЯ"), 1, what);
      assert.ok(text.includes("КНОПКА-СИНЯЯ"), what);
      assert.match(text, /Продолжай/, what);
    }
  });
  ok("первое сообщение не пропадает, если процесс умер или остановлен до начала хода", () => {
    for (const [what, text] of Object.entries(lone)) assert.ok(text.includes("ПЕРВОЕ-ПОРУЧЕНИЕ"), what);
  });

  const t = make();
  const c = t.boot();
  await t.talk(c, "Начнём");
  const { r, s } = await t.work(c, "Собери подвал");
  c.sendRun(r.id, "НЕ-ПРИНЯТО");
  await until(() => s.prompts.length > 1);
  s.push({ type: "delivery", attempts: s.attempts.slice(1), state: "rejected", declined: { reason: "Порог расхода" } });
  await tick();
  const item = r.items.findLast((x) => x.k === "user") as any;
  ok("программа отклонила сообщение: владелец видит причину, текст возвращён ему, а не считается отправленным", () => {
    assert.equal(item.miss, "returned");
    assert.ok(r.items.some((x) => x.k === "note" && /не приняла сообщение: Порог расхода/.test(x.text)));
  });
}

/** Работа ждала очереди к папке, а ядро перезапустилось. */
async function queued(t: Desk) {
  const c = t.boot();
  await t.talk(c, "Начнём");
  const fri = c.createLead({ name: "Пятница", model: "claude-sonnet-5-5", projectIds: ["doc:p"] });
  await t.work(c, "Правка Пятницы", { lead: fri.id, parentRunId: c.leads.open(fri.id).runId });
  const second = c.startWorker({ projectId: "doc:p", task: "ВТОРАЯ-ПРАВКА", model: "claude-opus-5-5", mode: "acceptEdits", role: "work", parentRunId: c.jarvis().id } as any);
  const waits = second.status;
  const c2 = t.again(c);
  const n = t.sessions.length;
  // Пока владелец возвращает файлы папки, ни новая работа, ни продолжение в ней не начинаются
  (c2.d as any).changes = { reserved: () => true };
  const locked = [code(() => c2.sendRun(second.id, "Рано")), code(() => c2.startWorker({ projectId: "doc:p", task: "РАНО", model: "claude-opus-5-5", mode: "acceptEdits", role: "work" } as any))];
  (c2.d as any).changes = undefined;
  await tick();
  const silent = t.sessions.length === n;
  c2.sendRun(second.id, "Начинай");
  await t.session("ВТОРАЯ-ПРАВКА", n);
  const fresh = t.sessions.slice(n).flatMap((s) => s.prompts).join("\n");
  ok("задача, ждавшая очереди к папке, переживает перезапуск ядра: сама не стартует, а по слову владельца уходит целиком; пока файлы папки возвращаются — отказ", () => {
    assert.equal(waits, "queued");
    assert.deepEqual(locked, [409, 409]);
    assert.ok(silent);
    assert.match(fresh, /ВТОРАЯ-ПРАВКА[\s\S]*Начинай/);
  });
}

/** Файлы владельца при словах, которых программа ещё не видела. */
async function files(root: string, make: (over?: Record<string, unknown>) => Desk) {
  const store = new Attachments(path.join(root, "store"));
  const up = async (text: string) => (await store.receive(Readable.from([Buffer.from(text)]), "файл.txt")).id;
  const t = make({ attachments: store });
  const c = t.boot();
  await t.talk(c, "Начнём");
  const fri = c.createLead({ name: "Пятница", model: "claude-sonnet-5-5", projectIds: ["doc:p"] });
  const first = await t.work(c, "Правка Пятницы", { lead: fri.id, parentRunId: c.leads.open(fri.id).runId });
  const second = c.startWorker({ projectId: "doc:p", task: "Правка по образцу", model: "claude-opus-5-5", mode: "acceptEdits", role: "work", parentRunId: c.jarvis().id, attachments: [await up("ОБРАЗЕЦ-ШАПКИ")] } as any);
  c.sendRun(first.r.id, "Вот правка", [await up("ПРАВКА-ФАЙЛОМ")]);
  await until(() => first.s.prompts.length > 1);
  const c2 = t.again(c);
  await tick();
  /** Всё, что ушло программе после этих слов владельца. */
  const sent = async (id: string, words: string) => {
    const n = t.sessions.length;
    c2.sendRun(id, words);
    return JSON.stringify((await t.session(words, n)).contents);
  };
  const correction = await sent(first.r.id, "Продолжай правку");
  c2.stopRun(first.r.id);
  await tick();
  const waited = await sent(second.id, "Теперь ты");

  c2.sendJarvis("Договор во вложении", [await up("ТЕКСТ-ДОГОВОРА")]);
  await t.session("Договор во вложении");
  c2.stopRun(c2.jarvis().id);
  await tick();
  await tick();
  c2.newLeadRun("jarvis");
  const n = t.sessions.length;
  c2.sendJarvis("Что в договоре?");
  const s = await t.session("Что в договоре?", n);
  const id = /Вложения этого сообщения: ([\w-]+)/.exec(JSON.stringify(s.contents))?.[1] ?? "";
  const opened = await said(s, "attachment", { id }).catch(String);
  // Файл пропал, пока задача ждала очереди: старт сорвался, а слова владельца остались
  const t3 = make({ attachments: store });
  const c3 = t3.boot();
  await t3.talk(c3, "Начнём");
  const wed = c3.createLead({ name: "Среда", model: "claude-sonnet-5-5", projectIds: ["doc:p"] });
  const ahead = await t3.work(c3, "Правка Среды", { lead: wed.id, parentRunId: c3.leads.open(wed.id).runId });
  const gone = await up("ПРОПАЛ");
  const late = c3.startWorker({ projectId: "doc:p", task: "ЗАДАЧА-С-ФАЙЛОМ", model: "claude-opus-5-5", mode: "acceptEdits", role: "work", parentRunId: c3.jarvis().id, attachments: [gone] } as any);
  for (const x of fs.readdirSync(path.join(root, "store"))) if (x.startsWith(gone)) fs.rmSync(path.join(root, "store", x));
  c3.stopRun(ahead.r.id);
  await until(() => late.status === "error");
  const broke = [late.status, late.error ?? ""];
  const from = t3.sessions.length;
  c3.sendRun(late.id, "Делай без файла");
  const kept = JSON.stringify((await t3.session("Делай без файла", from)).contents);
  ok("файл пропал, пока задача ждала: владелец видит причину, а сама задача уходит со следующим сообщением", () => {
    assert.equal(broke[0], "error");
    assert.match(broke[1]!, /[Вв]ложени/);
    assert.match(kept, /ЗАДАЧА-С-ФАЙЛОМ/);
  });
  ok("файл владельца не теряется вместе с непрочитанной репликой: у ждавшей задачи, у поправки после перезапуска и в новом разговоре Джарвиса", () => {
    assert.equal(second.status, "queued");
    assert.match(waited, /ОБРАЗЕЦ-ШАПКИ/);
    assert.match(correction, /ПРАВКА-ФАЙЛОМ/);
    assert.match(opened, /ТЕКСТ-ДОГОВОРА/);
  });
}

/** Ответы владельца, сохранённые в разборе «От тебя» до следующего сообщения. */
async function review(t: Desk) {
  const [plan, host] = ["**Аванс** — ответить заказчику", "**Хостинг** — выбрать тариф"];
  fs.writeFileSync(t.tasks, `# Задачи\n\n## Сейчас\n\n## Жду\n\n- [ ] ${plan}\n- [ ] ${host}\n\n## Потом\n`);
  const c = t.boot();
  const s = await t.talk(c, "Начнём");
  c.saveReview({ items: [{ text: plan, note: "СОГЛАСЕН-НА-30" }, { text: host, note: "Берём средний" }] });
  await tick();
  const quiet = s.prompts.length;
  const c2 = t.again(c);
  const nobody = code(() => c2.ownerSend("nobody", "Привет"));
  // Пока ответ лежал, пункт переписали: старый ответ к новому тексту не относится
  fs.writeFileSync(t.tasks, fs.readFileSync(t.tasks, "utf8").replace("выбрать тариф", "продлить домен"));
  const send = c2.sendLead;
  c2.sendLead = () => { throw Object.assign(new Error("нет места"), { code: 500 }); };
  const failed = code(() => c2.ownerSend("jarvis", "Не ушло"));
  c2.sendLead = send;
  c2.ownerSend("jarvis", "И проверь деплой");
  const s2 = await t.session("И проверь деплой", 1);
  const first = s2.prompts[0]!;
  await endTurn(s2);
  c2.ownerSend("jarvis", "Ещё вопрос");
  await until(() => s2.prompts.length > 1);
  ok("сохранённый ответ в «От тебя» переживает перезапуск, уходит со следующим сообщением один раз и не прилипает к переписанному пункту", () => {
    assert.deepEqual([quiet, nobody, failed], [1, 404, 500]);
    assert.ok(first.includes("СОГЛАСЕН-НА-30") && first.includes("И проверь деплой"));
    assert.ok(!first.includes("Берём средний"));
    assert.ok(!s2.prompts[1]!.includes("СОГЛАСЕН-НА-30"));
    assert.ok(c2.jarvis().items.some((x) => x.k === "note" && /Не отправил сохранённые ответы/.test(x.text)));
  });
}

/** Письма, новый разговор, отклонённая карточка и исполнитель закрытого помощника. */
async function leads(t: Desk) {
  const c = t.boot();
  const s = await t.talk(c, "Начнём");
  const fri = c.createLead({ name: "Пятница", model: "claude-sonnet-5-5", projectIds: ["doc:p"] });
  c.sendLead(fri.id, "Веди проект П");
  const f = await t.session("Веди проект П");
  reply(f, say("Веду."));
  await endTurn(f);
  await said(f, "tell", { to: "Джарвис", text: "ПИСЬМО-О-СХЕМЕ" });
  const silent = s.prompts.length;
  await said(s, "propose_session", { project: "P", mode: "auto", task: "Почини форму заявки", why: "заметил" });
  const card = c.jarvis().items.findLast((x) => x.k === "proposal")!;
  c.answerProposal(c.jarvis().id, card.id, false, {});
  c.newLeadRun("jarvis");
  c.sendJarvis("Новая тема");
  const s2 = await t.session("Новая тема", 1);
  ok("новый разговор получает всё, чего Джарвис ещё не видел: письмо помощника и отказ владельца от карточки", () => {
    assert.equal(silent, 1);
    assert.match(s2.prompts[0]!, /ПИСЬМО-О-СХЕМЕ/);
    assert.match(s2.prompts[0]!, /отклонил предложение/);
    assert.match(s2.prompts[0]!, /Новая тема$/);
  });
  reply(s2, say("Понял."));
  await endTurn(s2);

  const w = await t.work(c, "Правка помощника", { lead: fri.id, parentRunId: c.leads.byId(fri.id)!.runId });
  const busy = code(() => c.closeLead(fri.id, false));
  c.closeLead(fri.id, true);
  const orphan = code(() => c.sendRun(w.r.id, "Ещё"));
  c.handoverRun(w.r.id);
  c.sendRun(w.r.id, "Доделай и отчитайся");
  const back = await t.session("Доделай и отчитайся");
  reply(back, say("ПРАВКА-ГОТОВА"));
  await endTurn(back);
  await until(() => s2.prompts.some((p) => p.includes("ПРАВКА-ГОТОВА")));
  ok("помощник закрыт с работающим исполнителем: без подтверждения — отказ; переданный Джарвису исполнитель отчитывается ему", () => {
    assert.ok(busy === 409 || busy === 400);
    assert.ok(orphan);
    assert.ok(s2.prompts.some((p) => p.includes("ПРАВКА-ГОТОВА")));
  });
}
