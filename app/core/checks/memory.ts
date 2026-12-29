// Память ведущего agent/: уборка и сборщик страниц ничего не теряют, чужую свежую запись не затирают, ключи в архив не пишут.
// Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHRONICLE_MAX, tidyMemory } from "../memory.ts";
import { writePage } from "../pages.ts";
import { setVaultSecrets } from "../redact.ts";
import { addTo, closeMany, completeIn, parse, restoreIn } from "../tasks.ts";
import { memoryTool } from "../tools/memory.ts";
import { ok } from "./kit.ts";

const AUTO = "<!-- jarvis:auto — этот блок пересобирает app/core/pages.ts; правки внутри пропадут -->\n- Этап 2.\n<!-- /jarvis:auto -->";
const KEY = "sk-notes-archive-0123456789";

export async function memory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-memory-"));
  const at = (...p: string[]) => path.join(dir, ...p);
  const read = (...p: string[]) => fs.readFileSync(at(...p), "utf8");
  const warn = console.warn;
  try {
    // ---------- уборка: хроника и закрытые задачи ----------
    fs.mkdirSync(at("projects"));
    const entries = Array.from({ length: 12 }, (_, i) => `- 2026-11-${10 + i} [вывод] Запись ${i}. ${"пересказ ".repeat(60)}${i === 0 ? KEY : ""}`.trim());
    const stay = "- 2026-01-05 [решение] Аванс берём до старта.";
    fs.writeFileSync(at("projects", "orion.md"), `# Orion\n\n${AUTO}\n\n## Заметки Джарвиса\n\n### Действующие решения\n\n${stay}\n\n### Хроника\n\n${entries.join("\n")}\n\n### Сейчас\n\nЖдём смету.\n\n`);
    fs.writeFileSync(
      at("TASKS.md"),
      `# Задачи\n\n## В работе\n- [ ] **Собрать бриф** — [[orion]], с 2026-01-01\n\n## Жду\n- [ ] **Ответ заказчика** — [[orion]], с 2026-01-02\n\n## Сделано\n- [x] **Свежая** — [[orion]], 2026-11-20\n- [x] **Ключ ${KEY} сменить** — [[orion]], 2026-10-01\n`,
    );
    const now = new Date(2026, 10, 24, 15, 30);
    setVaultSecrets([KEY]);
    const first = tidyMemory(dir, now);
    const files = () => [read("TASKS.md"), read("projects", "orion.md"), read("archive", "notes", "orion.md"), read("archive", "tasks-done-2026-11.md")];
    const [tasks, page, gone, done] = files() as [string, string, string, string];
    const again = tidyMemory(dir, now);
    ok("уборка режет разросшуюся хронику без потерь: каждая запись — на странице или в архиве; решения, «Сейчас» и свежее на месте", () => {
      assert.deepEqual(first.errors, []);
      assert.ok(Buffer.byteLength(page.split("### Хроника")[1]!) < CHRONICLE_MAX);
      for (const e of entries) assert.equal([page, gone].filter((t) => t.includes(e.replace(KEY, "[ключ]"))).length, 1, e.slice(0, 40));
      assert.ok(page.includes(stay) && page.includes("Ждём смету.") && page.includes("Запись 11.") && gone.includes("Запись 0."));
    });
    ok("закрытые больше недели назад задачи уходят в архив, открытые и свежие остаются; повторная уборка ничего не меняет", () => {
      assert.ok(done.includes("сменить** — [[orion]], 2026-10-01") && !tasks.includes("сменить"));
      for (const t of ["Собрать бриф", "Ответ заказчика", "Свежая"]) assert.ok(tasks.includes(t), t);
      assert.deepEqual([again.tasksRemoved, again.pages], [0, []]);
      assert.deepEqual(files(), [tasks, page, gone, done]);
    });

    const extra = entries.map(e => e.replace("Запись", "Добавление").replace(KEY, ""));
    fs.writeFileSync(at("projects", "orion.md"), page.replace("### Сейчас", extra.join("\n") + "\n\n### Сейчас"));
    const second = tidyMemory(dir, now);
    ok("следующая уборка дописывает хронику в тот же архив и сохраняет старые записи", () => {
      assert.deepEqual(second.errors, []);
      const archive = read("archive", "notes", "orion.md");
      assert.ok(archive.startsWith(gone));
      assert.ok(archive.includes("Добавление 0."));
    });

    // ---------- сборщик страниц ----------
    const notes = "## Заметки Джарвиса\n\n- 2026-12-01 [решение] Аванс берём до старта.\n";
    const file = at("projects", "acme.md");
    const whole = `# Acme\n\nТекст над блоком.\n\n${AUTO}\n\n${notes}`;
    const next = AUTO.replace("Этап 2.", "Этап 3.");
    fs.writeFileSync(file, whole);
    writePage(file, "Acme", next, at("archive"));
    const kept = read("projects", "acme.md");
    const broken = [
      whole.replace("<!-- /jarvis:auto -->", ""), // метка конца стёрта
      whole.replace(/<!-- jarvis:auto[^\n]*-->/, ""), // метка начала стёрта
      `# Acme\n\n- 2026-12-01 [решение] Аванс берём до старта. ${KEY}\n`, // нет ни меток, ни заголовка
    ];
    console.warn = () => undefined;
    const fixed = broken.map((text, i) => {
      fs.writeFileSync(file, text);
      writePage(file, "Acme", next, at("archive"), Date.now() + i * 1000);
      return read("projects", "acme.md");
    });
    console.warn = warn;
    const copies = fs.readdirSync(at("archive", "pages")).sort().map((f) => read("archive", "pages", f));
    ok("сборщик меняет только свой блок; метки испорчены — заметки ведущего целы, полная копия страницы в archive/pages", () => {
      assert.equal(kept, whole.replace("Этап 2.", "Этап 3."));
      for (const t of fixed) {
        assert.ok(t.includes("- 2026-12-01 [решение] Аванс берём до старта."), t);
        assert.equal(t.split("Этап 3.").length, 2);
      }
      assert.deepEqual(copies, broken.map((t) => t.replace(KEY, "[ключ]")));
    });
    ok("значение хранилища ключей не попадает ни в один файл архива памяти", () => {
      for (const t of [gone, done, ...copies]) assert.ok(!t.includes(KEY));
      for (const t of [gone, done, copies[2]!]) assert.ok(t.includes("[ключ]"));
    });

    // ---------- задачи владельца ----------
    const md = "# Задачи\n\n## В работе\n- [ ] **Склад: приёмка** — [[orion]], с 2026-12-01\n- [ ] **Склад: отгрузка** — [[orion]], с 2026-12-01\n\n## Жду\n- [ ] **Выбрать тариф** — [[orion]], с 2026-12-01\n- [ ] **Оплатить домен** — [[orion]], с 2026-12-01\n\n## Сделано\n";
    const open = (t: string) => parse(t).filter((x) => !x.done).map((x) => x.title);
    ok("закрывается ровно названная задача, а под расплывчатое название — отказ; новая задача прежние не трогает", () => {
      assert.throws(() => completeIn(md, "Склад"), /подходит к 2/);
      assert.deepEqual(open(completeIn(md, "Склад: приёмка").md), ["Склад: отгрузка", "Выбрать тариф", "Оплатить домен"]);
      assert.deepEqual(open(addTo(md, "Жду", "Новое дело", null)).sort(), [...open(md), "Новое дело"].sort());
    });
    ok("разбор «От тебя»: закрыт только выбранный пункт, переписанный за это время не тронут; отмена возвращает файл как был", () => {
      const text = parse(md).find((x) => x.title === "Выбрать тариф")!.text;
      const r = closeMany(md, [{ text, verdict: "done" }, { text: "**Оплатить хостинг** — [[orion]]", verdict: "drop" }]);
      assert.deepEqual(open(r.md), ["Склад: приёмка", "Склад: отгрузка", "Оплатить домен"]);
      assert.equal(r.missing.length, 1);
      assert.deepEqual(open(restoreIn(r.md, r.closed).md), open(md));
    });

    // ---------- инструмент memory ----------
    const call = async (a: object) => ((await memoryTool.run(a as never, { host: { d: { agentDir: dir } } } as never)) as any);
    const say = (r: any) => r.text as string;
    fs.writeFileSync(at("projects", "note.md"), "# Note\n\nСтарое.\n");
    const mark = /отпечаток ([0-9a-f]{16})/.exec(say(await call({ op: "read", page: "projects/note.md" })))![1]!;
    fs.appendFileSync(at("projects", "note.md"), "Свежая чужая запись.\n");
    const stale = [await call({ op: "replace", page: "projects/note.md", old: "Старое.", new: "Новое.", mark }), await call({ op: "append", page: "projects/note.md", text: "Ещё.", mark })];
    const untouched = read("projects", "note.md");
    const outside = await call({ op: "append", page: "../outside.md", text: "x" });
    const fresh = /отпечаток ([0-9a-f]{16})/.exec(say(await call({ op: "read", page: "projects/note.md" })))![1]!;
    const vague = [await call({ op: "replace", page: "projects/note.md", old: "а", new: "ы", mark: fresh }), await call({ op: "replace", page: "projects/note.md", old: "нет такого", new: "x", mark: fresh }), await call({ op: "replace", page: "projects/note.md", old: "Старое.", new: "x" }), await call({ op: "append", page: "projects/.env.md/../../.env", text: "x" }), await call({ op: "append", page: "projects/board.json", text: "x" })];
    await call({ op: "append", page: "projects/note.md", text: `Дописано ${KEY}.` });
    ok("память меняется по отпечатку: страница изменилась после чтения — отказ и файл цел; за пределы agent/ записи нет; ключ закрыт", () => {
      for (const r of stale) assert.match(say(r), /устарел/);
      for (const [i, why] of [/встречается/, /нет/, /mark/, /\.md|ключи/, /\.md/].entries()) assert.match(say(vague[i]), why);
      assert.equal(untouched, "# Note\n\nСтарое.\nСвежая чужая запись.\n");
      assert.match(say(outside), /вне папки памяти/);
      assert.equal(read("projects", "note.md"), `${untouched}Дописано [ключ].\n`);
    });
  } finally {
    console.warn = warn;
    setVaultSecrets([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
