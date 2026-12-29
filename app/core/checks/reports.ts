// Отчёт исполнителя у ведущего: доходит весь и один раз, сбой не выдан за успех, остановленный и ждущий владельца не будят.
// Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Attachments } from "../attachments.ts";
import type { Control } from "../control.ts";
import { failureOf } from "../engines/codex/translate.ts";
import type { Run } from "../runner.ts";
import { desk, endTurn, type FakeSession, jarvisTools, ok, reply, say, tick, until, use, words } from "./kit.ts";

type Desk = ReturnType<typeof desk>;
const owner = (s: FakeSession) => s.options.mcpServers.owner.instance._registeredTools;
const text = (r: any) => r.content[0].text as string;
const delegation = (c: Control, r: Run) => c.jarvis().items.findLast((x) => x.k === "delegation" && x.runId === r.id) as any;
/** Джарвис сам поручил работу инструментом и закончил ход: у запуска есть карточка в его ленте. */
const hire = async (t: Desk, c: Control, task: string) => {
  c.sendJarvis("Начнём");
  const js = await t.session("Начнём");
  await jarvisTools(js).dispatch_worker.handler({ project: "P", role: "work", task }, {});
  const s = await t.session(task);
  reply(js, say("Поручил."));
  await endTurn(js);
  return { js, s, r: [...c.runs.values()].find((x) => x.kind === "worker")! };
};
const result = async (s: FakeSession, over: Record<string, unknown>) => {
  s.push({ type: "result", subtype: "success", duration_ms: 10, num_turns: 1, user_message_uuids: s.attempts.splice(0), ...over });
  await tick();
};

export async function reports() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-reports-"));
  const stands: Desk[] = [];
  const make = (over?: Record<string, unknown>) => (stands.push(desk(root, over)), stands.at(-1)!);
  try {
    await body(make({ attachments: new Attachments(path.join(root, "attachments")) }));
    await outcomes(make);
    await quiet(make);
    await alarm(make());
    await batch(make());
  } finally {
    for (const t of stands) await t.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Содержание: длинный отчёт не теряет ни конца, ни середины; итог, сказанный посреди хода, доходит. */
async function body(t: Desk) {
  const c = t.boot();
  const js = await t.talk(c, "Начнём");
  const next = async (n: number) => {
    await until(() => js.prompts.length > n);
    return js.prompts.at(-1) ?? "";
  };
  const a = await t.work(c, "Большой разбор");
  reply(a.s, say(`НАЧАЛО-ОТЧЁТА ${words("первая", 6000)} СЕРЕДИНА-ОТЧЁТА ${words("вторая", 6000)} КОНЕЦ-ОТЧЁТА`));
  await endTurn(a.s);
  const long = await next(1);
  const id = /mcp__jarvis__attachment, id ([\w-]+)/.exec(long)?.[1] ?? "";
  let full = "";
  for (let page = 1; page < 9; page++) full += text(await jarvisTools(js).attachment.handler({ id, page }, {}));
  reply(js, say("Понял."));
  await endTurn(js);
  const b = await t.work(c, "Разбор с проверкой");
  for (const [id, said] of [["t1", `ГЛАВНЫЙ-ВЫВОД ${words("подробно", 1500)}`], ["t2", "НУЖНО-РЕШЕНИЕ владельца по цене"]] as const) {
    reply(b.s, say(said), use(id));
    b.s.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ок" }] } });
  }
  reply(b.s, say("Готово."));
  await endTurn(b.s);
  const mid = await next(2);
  ok("длинный отчёт приходит началом и концом, середину Джарвис дочитывает вложением; вывод, сказанный до последнего действия, не пропадает", () => {
    for (const w of ["НАЧАЛО-ОТЧЁТА", "КОНЕЦ-ОТЧЁТА"]) assert.ok(long.includes(w), w);
    assert.ok(!long.includes("СЕРЕДИНА-ОТЧЁТА") && long.length < 12_000);
    assert.ok(full.includes("СЕРЕДИНА-ОТЧЁТА"));
    assert.ok(mid.includes("ГЛАВНЫЙ-ВЫВОД") && mid.includes("НУЖНО-РЕШЕНИЕ") && mid.includes("Готово."));
  });
}

/** Слова OpenAI из журнала Codex (запуск 1d314aad, 28.12): ядро приняло их за сбой сервера и посоветовало повторить. */
const FLAGGED = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.";
const KEY = `sk-proj-${"A1b2C3d4".repeat(5)}`;

/** Чем кончился ход — тем словом и отчёт: ни один сбой не приходит готовым, и виноватым назван тот, кто виноват. */
async function outcomes(make: (over?: Record<string, unknown>) => Desk) {
  const error = { subtype: "success", is_error: true };
  /** Сбой запроса в том виде, в каком его шлёт любой адаптер: реплика «API Error» и итог с тем же текстом. */
  const fault = async (s: FakeSession, words: string) => {
    s.push({ type: "assistant", isApiErrorMessage: true, message: { id: "e1", content: [{ type: "text", text: `API Error: ${words}` }] } });
    await result(s, { ...error, result: `API Error: ${words}` });
  };
  const cases: Record<string, [RegExp, (s: FakeSession) => Promise<void>]> = {
    "модель отказалась": [/оборван, не закончил[\s\S]*отказалась отвечать/, async (s) => {
      s.push({ type: "system", subtype: "model_refusal_no_fallback", original_model: "claude-opus-5-5" });
      await result(s, {});
    }],
    "действия некому было проверить": [/оборван, не закончил[\s\S]*не выполнено действий: 1/, (s) => result(s, { ...error, result: "Сделал.", permission_denials: [{ tool_name: "Bash", auto_mode_unchecked: true }] })],
    "нет входа": [/оборван, не закончил[\s\S]*войти может только владелец/, async (s) => {
      s.push({ type: "failure", kind: "auth", text: "Not logged in" });
      await result(s, { ...error, result: "API Error: 401 Not logged in", api_error_status: 401 });
    }],
    "квота": [/оборван, не закончил[\s\S]*лимит подписки исчерпан/, async (s) => {
      s.push({ type: "failure", kind: "quota", text: "You've hit your limit" });
      await result(s, { ...error, result: "API Error: 429 limit", api_error_status: 429 });
    }],
    "вложения не влезли": [/оборван, не закончил/, (s) => result(s, { terminal_reason: "prompt_too_long" })],
    "поставщик отклонил по правилам": [/оборван, не закончил[\s\S]*поставщик модели отклонил задание по своим правилам \(кибербезопасность\)[\s\S]*Это отказ, а не сбой[\s\S]*This content was flagged[\s\S]*before retrying/, async (s) => {
      const { code: _, ...failure } = failureOf({ message: FLAGGED, codexErrorInfo: "cyber_policy" });
      s.push(failure);
      await fault(s, failure.text);
    }],
    "программа не приняла сообщение": [/оборван, не закончил[\s\S]*причину ядро не распознало[\s\S]*ядро не знает[\s\S]*Can't add this prompt to session/, (s) => fault(s, `Can't add this prompt to session 7601c289: the running prompt is waiting for a permission or question answer. ${KEY}`)],
    "ошибка без слов": [/оборван, не закончил[\s\S]*без объяснения[\s\S]*Причину программа не назвала/, (s) => result(s, error)],
    "программа прервала ход сама": [/оборван, не закончил[\s\S]*программа прервала ход сама[\s\S]*ядро не знает[\s\S]*tool host is gone/, (s) => result(s, { subtype: "error_during_execution", is_error: true, errors: ["tool host is gone"] })],
    "сбой сервера назвал адаптер": [/оборван, не закончил[\s\S]*Это сбой сервера модели или связи с ним[\s\S]*internalServerError/, async (s) => {
      const { code: _, ...failure } = failureOf({ message: "try later", codexErrorInfo: "internalServerError" });
      s.push(failure);
      await fault(s, failure.text);
    }],
    "процесс упал": [/статус: error[\s\S]*порвалась труба/, async (s) => void s.push({ crash: "порвалась труба" })],
    "программа вышла молча": [/статус: error[\s\S]*до итога хода/, async (s) => s.end()],
  };
  const got: Record<string, { sent: string; state: string; notices: any[] }> = {};
  for (const [name, [, end]] of Object.entries(cases)) {
    const t = make();
    const c = t.boot();
    const { js, r, s } = await hire(t, c, "Собери форму целиком");
    reply(s, say("Почти готово."));
    await end(s);
    await until(() => js.prompts.length > 1);
    got[name] = { sent: js.prompts.at(-1)!, state: delegation(c, r)?.state, notices: t.notices.map((n) => ({ ...n, mine: (n as any).href === `#/r/${r.id}` })) };
  }
  ok("сбой не выдаётся за успех: отказ модели, непроверенные действия, вход, квота, размер, обрыв и падение приходят Джарвису сбоем с причиной", () => {
    for (const [name, [want]] of Object.entries(cases)) {
      const g = got[name]!;
      assert.match(g.sent, want, name);
      // Упавший процесс реплику оставляет в ленте запуска, на неё ведёт ссылка отчёта
      if (!/^(процесс упал|программа вышла)/.test(name)) assert.ok(g.sent.includes("Почти готово."), `${name}: сказанное до сбоя потеряно`);
      assert.equal(g.state, "error", name);
    }
  });
  ok("причина обрыва честная: сервер модели обвинён, только когда виноват он; отказ по правилам не советуют повторить, ключ из ответа программы скрыт", () => {
    for (const [name, g] of Object.entries(got)) if (name !== "сбой сервера назвал адаптер") assert.doesNotMatch(g.sent, /сбой сервера модели|когда сервер ответит/, name);
    const refused = got["поставщик отклонил по правилам"]!.sent;
    assert.match(refused, /простое «продолжай» не поможет/);
    assert.doesNotMatch(refused, /Продолжить можно/);
    assert.ok(!got["программа не приняла сообщение"]!.sent.includes(KEY));
  });
  ok("исполнитель упал: владелец сразу получает уведомление с причиной и ссылкой на запуск", () => {
    const n = got["процесс упал"]!.notices.find((x) => x.title.startsWith("Запуск упал"));
    assert.ok(n?.mine);
    assert.match(n.detail, /порвалась труба/);
  });
}

/** Кого Джарвис слышать не должен: остановленного, ждущего владельца, исполнителя закрытого помощника. И дважды — никого. */
async function quiet(make: () => Desk) {
  const t = make();
  const c = t.boot();
  const b = await hire(t, c, "Спроси владельца о цвете");
  const js = b.js;
  const a = await t.work(c, "Остановят");
  reply(a.s, say("Начал."));
  c.stopRun(a.r.id);
  a.s.push({ type: "result", subtype: "success", duration_ms: 1, num_turns: 1 });
  await tick();
  await tick();
  const stopped = [js.prompts.length, a.r.status];

  await owner(b.s).survey.handler({ title: "Цвет", questions: [{ text: "Какой?" }] }, {});
  reply(b.s, say("Жду ответов владельца."));
  await endTurn(b.s);
  await tick();
  const asked = [js.prompts.length, delegation(c, b.r)?.state];
  const sheet = b.r.items.findLast((x) => x.k === "survey")!;
  c.answerSurvey(sheet.id, { answers: [{ q: "q1", own: "Лайм" }] });
  await until(() => b.s.prompts.length > 1);
  reply(b.s, say("ПОКРАСИЛ-В-ЛАЙМ"));
  await endTurn(b.s);
  await until(() => js.prompts.length > 1);
  const answered = js.prompts.at(-1)!;
  // Программа прислала итог того же хода ещё раз
  b.s.push({ type: "result", subtype: "success", duration_ms: 1, num_turns: 1 });
  reply(js, say("Принял."));
  await endTurn(js);
  await tick();
  await tick();
  const once = js.prompts.filter((p) => p.includes("ПОКРАСИЛ-В-ЛАЙМ")).length;
  ok("остановленный владельцем Джарвиса не будит; с открытым опросом ход — не отчёт, а ожидание; после ответа отчёт приходит один раз", () => {
    assert.deepEqual(stopped, [1, "stopped"]);
    assert.deepEqual(asked, [1, "waiting"]);
    assert.match(answered, /ПОКРАСИЛ-В-ЛАЙМ/);
    assert.equal(once, 1);
  });

  const u = make();
  const c2 = u.boot();
  const js2 = await u.talk(c2, "Начнём");
  const fri = c2.createLead({ name: "Пятница", model: "claude-sonnet-5-5", projectIds: ["doc:p"] });
  const f = await u.work(c2, "Правка помощника", { lead: fri.id, parentRunId: c2.leads.byId(fri.id)!.runId });
  const n = u.sessions.length;
  c2.closeLead(fri.id, true);
  f.s.push({ crash: "упал после закрытия" });
  await tick();
  await tick();
  ok("исполнитель закрытого помощника никого не будит: ни помощника, ни Джарвиса", () => {
    assert.equal(u.sessions.length, n);
    assert.equal(js2.prompts.length, 1);
  });
}

/** Исполнитель уснул до срока: его текст не теряется, что бы с будильником ни стало. */
async function alarm(t: Desk) {
  const c = t.boot();
  const js = await t.talk(c, "Начнём");
  const sleep = async (task: string) => {
    const w = await t.work(c, task);
    const id = /Будильник ([\w-]+) поставлен/.exec(text(await owner(w.s).wake_me.handler({ inMin: 15, note: "проверь сборку" }, {})))![1]!;
    reply(w.s, say(`${task}: отправил, жду.`));
    await endTurn(w.s);
    await tick();
    return { ...w, id };
  };
  const a = await sleep("Сборка-один");
  const silent = js.prompts.length;
  (c.alarms.get(a.id)!.when as { atMs: number }).atMs = Date.now() - 1;
  c.alarms.tick();
  await until(() => a.s.prompts.length > 1);
  reply(a.s, say("Сборка зелёная."));
  await endTurn(a.s);
  await until(() => js.prompts.length > 1);
  const woke = js.prompts.at(-1)!;
  reply(js, say("Принял."));
  await endTurn(js);
  const b = await sleep("Сборка-два");
  c.alarms.cancel(b.id, null);
  await until(() => js.prompts.length > 2);
  ok("исполнитель поставил себе будильник: до срока отчёта нет, в срок он просыпается со своей заметкой, а сказанное до сна доходит до Джарвиса и после пробуждения, и если будильник сняли", () => {
    assert.equal(silent, 1);
    assert.match(a.s.prompts.at(-1)!, /проверь сборку/);
    assert.match(woke, /Сборка-один: отправил, жду\.[\s\S]*Сборка зелёная\./);
    assert.match(js.prompts.at(-1)!, /Сборка-два: отправил, жду\./);
  });
}

/** Владелец включил ожидание пачки: отчёт ждёт соседей, но не сбой и не слово владельца. */
async function batch(t: Desk) {
  const c = t.boot();
  t.settings.reportWaitMin = 5;
  const js = await t.talk(c, "Начнём");
  const start = (n: string) => t.work(c, `Часть-${n}`, { isolate: false, role: "inspect", mode: "default" });
  const finish = async (w: { s: FakeSession }, words: string) => {
    reply(w.s, say(words));
    await endTurn(w.s);
    await tick();
  };
  const [a, b, d] = [await start("а"), await start("б"), await start("в")];
  await finish(a, "ГОТОВО-А");
  const held = [js.prompts.length, c.jarvis().items.filter((x) => x.k === "report" && (x as any).wait).length];
  b.s.push({ type: "result", subtype: "error_during_execution", duration_ms: 1, num_turns: 1 });
  await until(() => js.prompts.length > 1);
  const urgent = js.prompts.at(-1)!;
  reply(js, say("Понял."));
  await endTurn(js);
  const e = await start("г");
  await finish(d, "ГОТОВО-В");
  const again = js.prompts.length;
  c.sendJarvis("Что там?");
  await until(() => js.prompts.length > again);
  const word = js.prompts.at(-1)!;
  reply(js, say("Вот."));
  await endTurn(js);
  await finish(e, "ГОТОВО-Г");
  await until(() => js.prompts.length > again + 1);
  ok("ожидание пачки: отчёт лежит в ленте и ждёт соседей; сбой соседа, слово владельца и конец последнего отдают его сразу", () => {
    assert.deepEqual(held, [1, 1]);
    assert.match(urgent, /ГОТОВО-А/);
    assert.match(urgent, /оборван, не закончил/);
    assert.equal(again, 2);
    assert.match(word, /ГОТОВО-В[\s\S]*Что там\?/);
    assert.match(js.prompts.at(-1)!, /ГОТОВО-Г/);
  });
}
