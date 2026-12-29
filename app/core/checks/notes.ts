// Память ведущего при сбоях и повторах: обрыв посреди уборки, откат раскладки, пропавшая папка проекта, чужой индекс,
// задачи-двойники и переименованный помощник. Обычная уборка — в memory.ts. Риски — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { restoreNotes, tidyMemory, tidyPrompt } from "../memory.ts";
import { archiveOrphans, buildPages } from "../pages.ts";
import * as tasks from "../tasks.ts";
import { code, ok, words } from "./kit.ts";

const AUTO = "<!-- jarvis:auto — этот блок пересобирает app/core/pages.ts; правки внутри пропадут -->\n- Этап 2.\n<!-- /jarvis:auto -->";
const HOUR = 3600e3;

export async function notes() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-notes-"));
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    tidy(path.join(root, "a"));
    pages(path.join(root, "b"));
    twins(path.join(root, "c"));
  } finally {
    console.warn = warn;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Записи файлов в пределах fn не проходят: диск отказал именно на них. */
function broken<T>(hit: RegExp, fn: () => T): T {
  const rename = fs.renameSync;
  fs.renameSync = ((a: string, b: string) => {
    if (hit.test(String(b).replace(/\\/g, "/"))) throw Object.assign(new Error("нет места"), { code: "ENOSPC" });
    rename(a, b);
  }) as typeof fs.renameSync;
  try {
    return fn();
  } finally {
    fs.renameSync = rename;
  }
}

function tidy(dir: string) {
  const at = (...p: string[]) => path.join(dir, ...p);
  const read = (...p: string[]) => fs.readFileSync(at(...p), "utf8");
  fs.mkdirSync(at("projects"), { recursive: true });
  // Страница, которую ведущий вёл до слоёв: абзацы без даты, записи со строками-продолжениями, все метки вперемешку
  const old = [
    "Заказчик — сеть кофеен, договор на год.",
    ...Array.from({ length: 9 }, (_, i) => `- 2026-11-${10 + i} [вывод] Замер ${i}: ${words("подробность", 700)}\n  продолжение замера ${i}`),
    "- 2026-11-02 [решение] Платим помесячно.\n  Причина: так просил заказчик.",
    "- 2026-11-20 [ждёт] Ответ по логотипу.",
  ].join("\n\n");
  const raw = `\n\n## Заметки Джарвиса\n\n${old}\n\n\n`;
  fs.writeFileSync(at("projects", "cafe.md"), `# Кафе\n\n${AUTO}${raw}`);
  // Страница в слоях, у которой после хроники идёт ещё раздел, а сама хроника — абзацы без даты
  const paras = Array.from({ length: 30 }, (_, i) => `Наблюдение ${i}: ${words("деталь", 220)}`);
  fs.writeFileSync(at("projects", "shop.md"), `# Магазин\n\n${AUTO}\n\n## Заметки Джарвиса\n\n### Действующие решения\n\n- 2026-11-01 [решение] Без рассрочки.\n\n### Хроника\n\n${paras.join("\n\n")}\n\n### Сейчас\n\nЖдём каталог.\n`);
  const closed = "- [x] **Старое дело** — [[cafe]], 2026-10-01";
  fs.writeFileSync(at("TASKS.md"), `# Задачи\n\n## Жду\n- [ ] **Ответ** — [[cafe]], с 2026-11-01\n\n## Сделано\n${closed}\n`);
  const before = [read("projects", "cafe.md"), read("TASKS.md")];
  const now = new Date(2026, 10, 24, 12);
  const failed = broken(/projects\/cafe\.md$|TASKS\.md$/, () => tidyMemory(dir, now));
  const after = [read("projects", "cafe.md"), read("TASKS.md")];
  const second = tidyMemory(dir, now);
  const everything = (slug: string) => `${read("projects", `${slug}.md`)}\n${read("archive", "notes", `${slug}.md`)}`;
  const lost = (slug: string, text: string) => text.split("\n").filter((l) => l.trim() && everything(slug).split(l.trim()).length !== 2);
  const done = () => fs.readdirSync(at("archive")).filter((f) => f.startsWith("tasks-done")).map((f) => read("archive", f)).join("");
  ok("диск отказал посреди уборки: страница и задачи целы, Джарвису названо, что не записалось; повтор доводит дело без потерь и двойников", () => {
    assert.deepEqual(after, before);
    assert.deepEqual(failed.errors.map((e) => e.file).sort(), ["TASKS.md", "projects/cafe.md"]);
    assert.match(tidyPrompt(failed), /не смогла записать: [\s\S]*TASKS\.md[\s\S]*cafe\.md/);
    assert.deepEqual(second.errors, []);
    assert.deepEqual(lost("cafe", old), []);
    assert.equal(done().split("Старое дело").length, 2);
    assert.ok(!read("TASKS.md").includes("Старое дело") && read("TASKS.md").includes("**Ответ**"));
  });
  ok("записи без даты и разделы вокруг хроники уборку переживают: каждая строка на странице или в архиве, решения и «Сейчас» на месте", () => {
    assert.deepEqual(lost("shop", paras.join("\n")), []);
    const page = read("projects", "shop.md");
    assert.ok(page.includes("Наблюдение 29") && !page.includes("Наблюдение 0:"));
    assert.match(page, /### Действующие решения\n\n- 2026-11-01 \[решение\] Без рассрочки\.[\s\S]*### Сейчас\n\nЖдём каталог\./);
    assert.match(read("projects", "cafe.md"), /### Действующие решения\n\n- 2026-11-02 \[решение\][\s\S]*Причина[\s\S]*### Сейчас\n\n- 2026-11-20 \[ждёт\]/);
  });
  fs.appendFileSync(at("projects", "cafe.md"), "- 2026-11-25 [вывод] Дописано после уборки.\n");
  const back = restoreNotes(dir, ["cafe"], now);
  const restored = read("projects", "cafe.md");
  tidyMemory(dir, now);
  ok("откат возвращает заметки как были до раскладки; дописанное позже — в архиве, следующая уборка страницу не трогает", () => {
    assert.deepEqual(back, { restored: ["cafe"], missing: [] });
    assert.equal(restored, before[0]);
    assert.match(read("archive", "notes", "cafe.md"), /Дописано после уборки/);
    assert.equal(read("projects", "cafe.md"), restored);
  });
}

function pages(dir: string) {
  const at = (...p: string[]) => path.join(dir, ...p);
  const names = ["жив", "пропал", "отключён", "вернулся"];
  fs.mkdirSync(at("projects"), { recursive: true });
  const folder = (n: string) => at("код", n);
  for (const n of names) fs.writeFileSync(at("projects", `${n}.md`), `# ${n}\n\n${AUTO.replace("- Этап 2.", `- Папка: \`${folder(n)}\``)}\n\n## Заметки Джарвиса\n\nЗАМЕТКА-${n}\n`);
  fs.mkdirSync(folder("жив"), { recursive: true });
  fs.writeFileSync(at("projects", "своя.md"), "# Своя\n\nБез служебного блока.\n");
  const missing = new Map<string, number>();
  const run = (hour: number) => archiveOrphans(at("projects"), at("archive"), new Set(), hour * HOUR, missing, (d) => d === folder("отключён"));
  const here = () => fs.readdirSync(at("projects")).sort();
  const first = [run(1), run(20)];
  fs.mkdirSync(folder("вернулся"));
  run(21);
  fs.rmdirSync(folder("вернулся"));
  const moved = run(26);
  ok("папка проекта пропала: страница ждёт сутки и лишь потом уходит в архив целиком; отключённый диск и вернувшаяся папка её туда не отправят", () => {
    assert.deepEqual(first, [0, 0]);
    assert.equal(moved, 1);
    assert.deepEqual(here(), ["вернулся.md", "жив.md", "отключён.md", "своя.md"].sort());
    assert.match(fs.readFileSync(at("archive", "pages", "пропал.md"), "utf8"), /ЗАМЕТКА-пропал/);
  });

  const mem = at("память");
  fs.mkdirSync(mem);
  const mine = "# Мои заметки\n\nСписок покупок.\n";
  fs.writeFileSync(path.join(mem, "INDEX.md"), mine);
  buildPages([], new Map(), { agent: mem, now: 1 });
  const foreign = fs.readFileSync(path.join(mem, "INDEX.md"), "utf8");
  buildPages([], new Map(), { agent: at("нет-такой"), now: 1 });
  ok("чужой INDEX.md в папке памяти сборщик не перезаписывает, а пропавшую папку памяти пустой не заводит", () => {
    assert.equal(foreign, mine);
    assert.equal(fs.existsSync(at("нет-такой")), false);
  });
}

function twins(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "TASKS.md");
  const read = () => fs.readFileSync(file, "utf8");
  const twin = "- [ ] **Счёт** — [[cafe]], с 2026-12-01 <!--jarvis:aaaaaaaaaaaaaaaaaaaaaaaa-->";
  const text = twin.slice(6);
  fs.writeFileSync(file, `# Задачи\n\n## В работе\n- [ ] **Меню** — [[cafe]], с 2026-12-01\n\n## Жду\n${twin}\n${twin.replace("Счёт", "Счёт за март")}\n- [ ] **Макет** — [[cafe]], от «Пятница», с 2026-12-01\n\n## Сделано\n`);
  const before = read();
  const refused = code(() => tasks.complete("Счёт за март", file));
  const pack = tasks.closeMany(before, [{ text, verdict: "done" }]);
  const wrong = tasks.closeMany(before, [{ text: "**Меню** — [[cafe]], с 2026-12-01", verdict: "done" }]);
  ok("два пункта с одной меткой: ни один не закрывается наугад; разбор «От тебя» чужой раздел не трогает", () => {
    assert.equal(refused, 409);
    assert.deepEqual([pack.closed, pack.md, wrong.closed, wrong.md], [[], before, [], before]);
    assert.equal(read(), before);
  });

  const key = () => tasks.parse(read()).find((t) => t.title.includes("Макет"))!.text;
  const [options] = [[{ id: "q1", text: "Какой?", kind: "one", options: [{ id: "a", label: "Первый" }] }]] as any[];
  tasks.setAsk(file, key(), options);
  tasks.writeSaved(file, { items: [{ text: key(), lead: "l1", note: "БЕРЁМ-ПЕРВЫЙ" }], closed: [] } as any);
  tasks.renameAuthor(file, "Пятница", "Суббота");
  ok("помощника переименовали: его пункт, варианты и сохранённый ответ владельца переезжают вместе", () => {
    assert.match(key(), /от «Суббота»/);
    assert.deepEqual(Object.keys(tasks.readAsk(file)), [key()]);
    assert.deepEqual(tasks.readSaved(file).items.map((x) => [x.text, x.note]), [[key(), "БЕРЁМ-ПЕРВЫЙ"]]);
  });
  const seen = read();
  fs.appendFileSync(file, "- [ ] **Чужая правка** — с 2026-12-02\n");
  const late = code(() => tasks.writeChanged(file, seen, "# Задачи\n"));
  ok("файл задач изменился, пока ядро его правило: отказ, чужая правка цела", () => {
    assert.equal(late, 409);
    assert.match(read(), /Чужая правка/);
  });
}
