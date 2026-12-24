// Протокол запусков на подменённом query: поток текста, предохранитель ключа API, отказ запуска, остановка.
import assert from "node:assert/strict";
import { askAnswer, unanswered } from "../../web/src/lib/ask.ts";
import { paths } from "../paths.ts";
import path from "node:path";
import { makeControl, ok, tick } from "./kit.ts";

export async function workersProtocol() {
  {
    const { c, sdk } = makeControl();
    const run = c.startWorker({ projectId: "doc:demo", task: "Сделай X", model: "claude-haiku-5-5", mode: "default" });
    await tick();
    sdk.ctl.push({ type: "system", subtype: "init", session_id: "s-1", apiKeySource: "none" });
    sdk.ctl.push({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } });
    sdk.ctl.push({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } });
    sdk.ctl.push({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "При" } } });
    sdk.ctl.push({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "вет" } } });
    sdk.ctl.push({ type: "stream_event", event: { type: "content_block_stop" } });
    sdk.ctl.push({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Привет" }], usage: { input_tokens: 5, cache_read_input_tokens: 1000, output_tokens: 7 } } });
    sdk.ctl.push({ type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "C:\\a\\b.ts" } }] } });
    sdk.ctl.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }] } });
    await tick();
    ok("поток текста собирается в один элемент и закрывается полным ответом", () => {
      const texts = run.items.filter((x) => x.k === "text");
      assert.equal(texts.length, 1);
      assert.deepEqual([(texts[0] as any).text, (texts[0] as any).streaming], ["Привет", false]);
      assert.equal(run.sessionId, "s-1");
      assert.equal(run.ctx, 1005);
    });
    ok("инструмент: запуск → результат", () => {
      const t = run.items.find((x) => x.k === "tool") as any;
      assert.deepEqual([t.name, t.target, t.status], ["Read", "a/b.ts", "ok"]);
    });

    // разрешение
    const perm = sdk.ctl.options.canUseTool("Bash", { command: "git push" }, { signal: new AbortController().signal });
    await tick();
    const card = run.items.find((x) => x.k === "permission") as any;
    ok("неразрешённый инструмент рабочей сессии ждёт карточку", () => {
      assert.equal(run.status, "waiting");
      assert.deepEqual([card.title, card.detail, card.state], ["Выполнить команду · публикация наружу (git push)", "git push", "open"]);
    });
    c.decide(run.id, card.id, { kind: "permission", allow: true });
    ok("клик «Разрешить» отпускает инструмент", async () => undefined);
    assert.equal((await perm).behavior, "allow");

    // вопрос
    const ask = sdk.ctl.options.canUseTool("AskUserQuestion", { questions: [{ question: "Цвет?", header: "Цвет", options: [{ label: "Лайм", description: "" }, { label: "Янтарь", description: "" }], multiSelect: false }] }, { signal: new AbortController().signal });
    await tick();
    const askCard = run.items.find((x) => x.k === "ask") as any;
    c.decide(run.id, askCard.id, { kind: "ask", answers: { "Цвет?": "Янтарь" } });
    const askRes = (await ask) as any;
    ok("вопрос: ответ уходит в updatedInput.answers", () => assert.deepEqual(askRes.updatedInput.answers, { "Цвет?": "Янтарь" }));

    // Вопрос с несколькими вариантами: отметки и свой текст уходят вместе, одной строкой — так отвечает и сам Claude Code.
    const night = "Что из этого разрешаешь сделать ночью?";
    const nightOptions = ["Обновить зависимости", "Прогнать аудит"];
    const multi = sdk.ctl.options.canUseTool("AskUserQuestion", { questions: [{ question: night, header: "Ночь", options: nightOptions.map((label) => ({ label, description: "" })), multiSelect: true }] }, { signal: new AbortController().signal });
    await tick();
    const multiCard = run.items.find((x) => x.k === "ask" && x.state === "open") as any;
    const nightAnswer = askAnswer(nightOptions, ["Прогнать аудит", "Обновить зависимости"], "  только до трёх ночи ");
    c.decide(run.id, multiCard.id, { kind: "ask", answers: { [night]: nightAnswer } });
    const multiRes = (await multi) as any;
    ok("вопрос с несколькими вариантами: в ответ инструмента попадают и отметки, и свой текст", () => {
      assert.equal(multiRes.updatedInput.answers[night], "Обновить зависимости, Прогнать аудит, только до трёх ночи");
      assert.equal(multiRes.updatedInput.questions[0].multiSelect, true);
      assert.equal((run.items.find((x) => x.id === multiCard.id) as any).answers[night], nightAnswer);
    });
    ok("вопрос: ответ собирается из выделенного и вписанного, текст отметки не заменяет", () => {
      assert.equal(askAnswer(nightOptions, ["Прогнать аудит"], ""), "Прогнать аудит");
      assert.equal(askAnswer(nightOptions, [], " свой вариант "), "свой вариант");
      assert.equal(askAnswer(nightOptions, ["Обновить зависимости"], "но без major"), "Обновить зависимости, но без major");
      assert.equal(askAnswer(nightOptions, [], "  "), "");
      assert.equal(askAnswer(nightOptions, ["нет такого варианта"], ""), "");
    });
    ok("вопрос: без отметки и своего текста ответа нет — «Ответить» ждёт каждого вопроса; хватает одного из двух", () => {
      const qs = [{ question: "первый" }, { question: "второй" }];
      const left = (picked: Record<string, string[]>, own: Record<string, string>) => unanswered(qs, picked, own).map((q) => q.question);
      assert.deepEqual(left({}, {}), ["первый", "второй"]);
      assert.deepEqual(left({ первый: ["А"], второй: [] }, { второй: "  " }), ["второй"]);
      assert.deepEqual(left({ первый: ["А"] }, { второй: "свой" }), []);
    });

    // план
    const plan = sdk.ctl.options.canUseTool("ExitPlanMode", { plan: "1. A\n2. B" }, { signal: new AbortController().signal });
    await tick();
    const planCard = run.items.find((x) => x.k === "plan") as any;
    c.decide(run.id, planCard.id, { kind: "plan", approve: true, mode: "acceptEdits" });
    const planRes = (await plan) as any;
    await tick();
    ok("план: «Утвердить» разрешает выход из плана и включает выбранный режим", () => {
      assert.equal(planRes.behavior, "allow");
      assert.deepEqual(sdk.ctl.modes, ["acceptEdits"]);
      assert.equal(run.mode, "acceptEdits");
    });

    // остановка закрывает ожидание
    // путь вне временной папки: запись во временную автоодобрение пропускает само
    const pending = sdk.ctl.options.canUseTool("Write", { file_path: path.join(paths.documents, "jarvis-check", "x.txt"), content: "y" }, { signal: new AbortController().signal });
    await tick();
    run.stop();
    ok("остановка закрывает открытые карточки отказом", async () => undefined);
    assert.equal(((await pending) as any).behavior, "deny");
    assert.equal(run.status, "stopped");
  }

  {
    const { c, sdk } = makeControl();
    const run = c.startWorker({ projectId: "doc:demo", task: "Задача", model: "claude-haiku-5-5", mode: "plan" });
    await tick();
    sdk.ctl.push({ type: "system", subtype: "init", session_id: "s-2", apiKeySource: "ANTHROPIC_API_KEY" });
    await tick();
    ok("предохранитель: запуск через ключ API останавливается", () => {
      assert.equal(run.status, "error");
      assert.match(run.error ?? "", /ключ API/);
    });
  }

  {
    const { c, sdk } = makeControl();
    const start = (task: string) => c.startWorker({ projectId: "doc:demo", task, model: "claude-haiku-5-5", mode: "default" });
    ok("запуск: чужой проект, недопустимый режим и неизвестная модель отклоняются", () => {
      assert.throws(() => c.startWorker({ projectId: "doc:nope", task: "x x x", model: "claude-haiku-5-5", mode: "default" }), /не найден/);
      assert.throws(() => c.startWorker({ projectId: "doc:demo", task: "x x x", model: "claude-haiku-5-5", mode: "bypassPermissions" }), /Недопустимый режим/);
      assert.throws(() => c.startWorker({ projectId: "doc:demo", task: "x x x", model: "gpt-9", mode: "default" }), /Неизвестная модель/);
    });
    const five = [0, 1, 2, 3, 4].map((i) => start(`задача ${i}`));
    await tick();
    ok("потолка одновременных нет: пять сессий работают сразу, каждая получила свою задачу", () => {
      assert.deepEqual(five.map((r) => r.status), ["working", "working", "working", "working", "working"]);
      assert.ok([0, 1, 2, 3, 4].every((i) => sdk.ctl.prompts.includes(`задача ${i}`)));
    });
    ok("потолка ждущих тоже нет: ещё двенадцать запусков без отказа «В очереди уже», все работают", () => {
      const more = Array.from({ length: 12 }, (_, i) => start(`ещё задача ${i}`));
      assert.ok(more.every((r) => r.status === "working"));
    });
    for (const r of c.runs.values()) r.stop();
  }

  {
    const { c, sdk } = makeControl();
    const run = c.startWorker({ projectId: "doc:demo", task: "Задача с остановкой", model: "claude-haiku-5-5", mode: "default" });
    await tick();
    sdk.ctl.push({ type: "system", subtype: "init", session_id: "s-9", apiKeySource: "none" });
    await tick();
    const endOld = sdk.ctl.end;
    run.stop();
    c.sendRun(run.id, "Сделай иначе");
    await tick();
    endOld(); // прежний процесс доигрывает уже после того, как поднят новый
    await tick();
    ok("остановил и сразу написал: хвост прежнего процесса не трогает новый", () =>
      assert.deepEqual([run.status, run.isAlive, run.error], ["working", true, null]));
    run.stop();
  }

  {
    const { c, sdk } = makeControl();
    const run = c.startWorker({ projectId: "doc:demo", task: "Задача, которую остановят", model: "claude-haiku-5-5", mode: "default" });
    await tick();
    const push = sdk.ctl.push;
    push({ type: "system", subtype: "init", session_id: "s-10", apiKeySource: "none" });
    await tick();
    run.stop();
    push({ type: "result", subtype: "error_during_execution", duration_ms: 5, num_turns: 1 }); // итог прерванного хода приходит уже после остановки
    await tick();
    ok("остановленный запуск остаётся остановленным, когда итог прерванного хода приходит позже", () => assert.equal(run.status, "stopped"));
  }

  {
    const { c } = makeControl();
    const j = c.jarvis();
    j.addItem({ k: "proposal", id: "p1", t: Date.now(), projectId: "doc:demo", project: "Demo", task: "Проверь тесты", title: "Тесты", model: "claude-haiku-5-5", mode: "plan", why: "давно не гоняли", state: "open" });
    const w = c.answerProposal(j.id, "p1", true);
    ok("предложение: клик запускает сессию, Джарвис узнает об этом со следующим сообщением", () => {
      assert.ok(w);
      assert.equal((j.items.find((x) => x.id === "p1") as any).state, "started");
      assert.match(j.carry[0] ?? "", /запустил сессию «Тесты»/);
      assert.throws(() => c.answerProposal(j.id, "p1", true), /уже обработано/);
    });
    for (const r of c.runs.values()) r.stop();
  }
}
