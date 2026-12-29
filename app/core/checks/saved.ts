// Журналы запусков на настоящем диске: разговор и работа переживают падение ядра, испорченный и незаписанный журнал назван
// владельцу, убранный из памяти запуск поднимается, повтор после сбоя не повторяет платное вслепую. Риски — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { journalDir } from "../paths.ts";
import type { Run } from "../runner.ts";
import { desk, endTurn, ok, reply, say, tick, until } from "./kit.ts";

const DAY = 24 * 3600e3;

export async function saved() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-saved-"));
  const t = desk(root, { persist: true });
  const dir = journalDir(false), file = (id: string) => path.join(dir, `${id}.json`);
  try {
    const c = t.boot();
    const js = await t.talk(c, "Запомни: логотип синий", "Запомнил.");
    const jarvis = c.jarvis().id;
    const old = await t.work(c, "Готовая работа");
    reply(old.s, say("ИТОГ-РАБОТЫ"));
    await endTurn(old.s);
    const live = await t.work(c, "Оборванная работа");
    reply(live.s, say("Начал."));
    await tick();
    c.sendRun(live.r.id, "Цены бери из таблицы");
    const disk = JSON.parse(fs.readFileSync(file(live.r.id), "utf8"));
    await until(() => js.prompts.length > 1);
    reply(js, say("Принял отчёт."));
    await endTurn(js);
    c.runs.get(jarvis)!.save();
    old.r.save();

    // Ядро упало: новое поднимается только с диска, прежнее ничего не дописывает. Рядом лежит испорченный журнал
    fs.writeFileSync(path.join(dir, "broken.json"), '{"view":{"id":"brok');
    const n = t.sessions.length;
    const b = t.boot();
    b.load();
    await tick();
    const said = b.problems().join("\n");
    const texts = (r: Run) => r.items.map((x) => ("text" in x ? x.text : "")).join("\n");
    const quiet = t.sessions.length - n;
    b.sendRun(live.r.id, "Продолжай");
    await until(() => t.sessions.length > n && t.sessions.at(-1)!.prompts.length > 0);
    const next = t.sessions.at(-1)!;
    ok("ядро упало: разговор, итог и работа подняты с диска без единого хода; дописанное за миг до падения уходит той же сессии; испорченный журнал назван и не тронут", () => {
      assert.deepEqual(disk.unread.map((u: { text: string }) => u.text), ["Цены бери из таблицы"]);
      assert.equal(quiet, 0);
      assert.match(texts(b.get(jarvis)), /логотип синий[\s\S]*Запомнил/);
      assert.match(texts(b.get(old.r.id)), /ИТОГ-РАБОТЫ/);
      assert.equal(next.options.resume, live.r.sessionId);
      assert.match(next.prompts[0]!, /Цены бери из таблицы[\s\S]*Продолжай/);
      assert.match(said, /broken\.json/);
      assert.equal(fs.readFileSync(path.join(dir, "broken.json"), "utf8"), '{"view":{"id":"brok');
    });
    fs.rmSync(path.join(dir, "broken.json"));

    // Записать журнал нельзя: на его месте папка
    const stuck = b.get(live.r.id);
    fs.rmSync(file(stuck.id));
    fs.mkdirSync(path.join(file(stuck.id), "x"), { recursive: true });
    const error = console.error;
    console.error = () => undefined;
    let required = "";
    try {
      stuck.note("перемена", "plain");
      stuck.save();
      stuck.note("ещё перемена", "plain");
      stuck.save(undefined, true);
    } catch (e) {
      required = (e as Error).message;
    } finally {
      console.error = error;
    }
    const bad = b.problems().join("\n");
    fs.rmSync(file(stuck.id), { recursive: true });
    stuck.save();
    ok("журнал не пишется: владелец видит, у какого запуска, обязательная запись — отказ; место освободилось — журнал на диске целиком и предупреждения нет", () => {
      assert.match(bad, /не пишутся[\s\S]*Оборванная работа/);
      assert.match(required, /сохранить журнал/);
      assert.match(fs.readFileSync(file(stuck.id), "utf8"), /ещё перемена/);
      assert.doesNotMatch(b.problems().join("\n"), /не пишутся/);
    });

    // Законченный вчера запуск ядро убирает из памяти, когда свежих много
    const k = b as any;
    const crowd = (on: boolean) => {
      for (let i = 0; i < 60; i++) on ? k.runs.set(`f${i}`, { id: `f${i}`, kind: "worker", updatedAt: Date.now() + 1000, isAlive: true, isActive: true, items: [], view: () => ({}) }) : k.runs.delete(`f${i}`);
    };
    const gone = b.get(old.r.id);
    b.leads.senior.ownerActed();
    gone.updatedAt = Date.now() - 2 * DAY;
    stuck.updatedAt = Date.now() - 2 * DAY;
    crowd(true);
    k.unload(Date.now());
    crowd(false);
    const kept = [k.runs.has(gone.id), k.runs.has(stuck.id)];
    const back = b.get(gone.id);
    ok("старый запуск убран из памяти, но не потерян: по ссылке лента и сессия прежние; работающий не убирают; чужой путь вместо номера — отказ", () => {
      assert.deepEqual(kept, [false, true]);
      assert.notEqual(back, gone);
      assert.match(texts(back), /ИТОГ-РАБОТЫ/);
      assert.equal(back.sessionId, old.r.sessionId);
      for (const id of ["../settings", "нет-такого"]) assert.throws(() => b.get(id), /не найден/);
    });

    // Сбой сервера посреди платного действия: повтор называет то, чего исход неизвестен
    const p = await t.work(b, "Сними ролик");
    reply(p.s, { type: "tool_use", id: "g1", name: "Bash", input: { command: "node gen.mjs", run_in_background: true } });
    p.s.push({ type: "system", subtype: "task_started", task_id: "bg1", tool_use_id: "g1", task_type: "local_bash", description: "генерация ролика", is_backgrounded: true });
    p.s.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "g1", content: "started" }] } });
    reply(p.s, { type: "tool_use", id: "g2", name: "Bash", input: { command: "node send.mjs" } });
    await tick();
    const m = t.sessions.length;
    p.s.push({ type: "result", subtype: "success", duration_ms: 1, num_turns: 1, is_error: true, result: "API Error: Connection error." });
    await until(() => t.sessions.length > m && t.sessions.at(-1)!.prompts.length > 0);
    ok("повтор после обрыва связи называет снятую фоновую команду и шаг без ответа и велит не повторять платное вслепую", () => {
      const again = t.sessions.at(-1)!.prompts[0]!;
      assert.match(again, /генерация ролика[\s\S]*node send\.mjs[\s\S]*не повторяй/);
    });

    // Новая версия задачи: прежнюю продолжить нельзя
    const [one, two] = [await t.work(b, "Меню, первая версия"), await t.work(b, "Меню, вторая версия")];
    for (const x of [one, two]) {
      reply(x.s, say("Сделал."));
      await endTurn(x.s);
    }
    (two.r as any).taskState = { ...(one.r as any).taskState, version: (one.r as any).taskState.version + 1 };
    const sent = one.s.prompts.length;
    ok("устаревшую версию задачи не продолжить: ядро называет актуальный запуск, модель не вызвана", () => {
      assert.throws(() => b.sendRun(one.r.id, "Продолжай"), new RegExp(two.r.id));
      assert.equal(one.s.prompts.length, sent);
    });
  } finally {
    await t.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
