// Разбор истории сессий и промптов, привязка к проектам, фронтматтер, фильтр секретов, страницы проектов.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { HistoryIndex, contextOf, dayKey, promptText } from "../history.ts";
import { assignSlugs, projectByKey, projectIdFor, slug, summarize, weekAge } from "../projects.ts";
import { frontmatter } from "../skills.ts";
import { redact } from "../redact.ts";
import { staleTasks } from "../pages.ts";
import { parse } from "../tasks.ts";
import { insideDir, paths } from "../paths.ts";
import path from "node:path";
import { ok } from "./kit.ts";

export async function basics() {
  ok("обычный промпт сохраняется", () => assert.equal(promptText("Привет, сделай X"), "Привет, сделай X"));
  ok("слэш-команда превращается в «/имя аргументы»", () =>
    assert.equal(promptText("<command-message>x</command-message>\n<command-name>/opencode-ask</command-name>\n<command-args>спроси carbon</command-args>"), "/opencode-ask спроси carbon"));
  ok("уведомление о задаче — не промпт", () =>
    assert.equal(promptText("<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>"), ""));
  ok("system-reminder вырезается целиком, текст остаётся", () =>
    assert.equal(promptText("<system-reminder>\n<a>b</a>\nсекрет\n</system-reminder>Сначала браузер"), "Сначала браузер"));
  ok("вставленный текст остаётся частью промпта", () =>
    assert.equal(promptText('Глянь <pasted_content id="1">лог ошибки</pasted_content>'), "Глянь лог ошибки"));
  ok("прерывание — не промпт", () => assert.equal(promptText("[Request interrupted by user]"), ""));
  ok("блоки текста в массиве склеиваются", () => assert.equal(promptText([{ type: "text", text: "раз " }, { type: "image" }, { type: "text", text: "два" }]), "раз два"));
  ok("ключ дня — местная дата", () => assert.equal(dayKey(new Date(2026, 10, 19, 23, 59).getTime()), "2026-11-19"));
  ok("сессия в подпапке Documents относится к верхней папке", () =>
    assert.equal(projectIdFor(path.join(paths.documents, "Jarvis", "app")), "doc:jarvis"));
  ok("черновики десктопа — одна группа", () =>
    assert.equal(projectIdFor(path.join(paths.scratchWorkspaces, "abc", "def")), "group:scratch"));
  ok("без папки — своя группа", () => assert.equal(projectIdFor(null), "group:unknown"));
  ok("фронтматтер: кавычки и блок «>»", () => {
    const fm = frontmatter('---\nname: nodumb\ndescription: "Проверить \\"способ\\""\nmodel: >\n  opus\n  5.5\n---\nтело');
    assert.equal(fm.name, "nodumb");
    assert.equal(fm.description, 'Проверить "способ"');
    assert.equal(fm.model, "opus 5.5");
  });
  ok("контекст при вызове советника — последняя итерация message, а не сумма", () =>
    assert.equal(contextOf({ input_tokens: 4, cache_read_input_tokens: 577441, iterations: [
      { type: "message", input_tokens: 2, cache_read_input_tokens: 288083 },
      { type: "advisor_message", input_tokens: 243035 },
      { type: "message", input_tokens: 2, cache_read_input_tokens: 289358 },
    ] }), 289360));

  // Дочитывание: файл разбирается, затем в него дописывают продолжение (неполная строка на границе
  // и блоки одного message.id по обе стороны). Итог должен совпасть с полным разбором с нуля.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-check-"));
  const file = path.join(tmp, "s1.jsonl");
  const ts = (m: number) => new Date(Date.UTC(2026, 10, 19, 10, m)).toISOString();
  const asst = (id: string, m: number, block: object, ctx: number) =>
    JSON.stringify({ type: "assistant", timestamp: ts(m), cwd: "C:\\x", message: { id, model: "claude-opus-5-5", content: [block], usage: { input_tokens: 1, cache_read_input_tokens: ctx - 1, output_tokens: 10 } } });
  const user = (m: number, text: string) => JSON.stringify({ type: "user", timestamp: ts(m), message: { role: "user", content: text } });
  const lines = [
    user(0, "первый промпт"),
    asst("m1", 1, { type: "text", text: "ответ" }, 1000),
    asst("m2", 2, { type: "tool_use", name: "Read", input: {} }, 2000),
    asst("m2", 2, { type: "tool_use", name: "Edit", input: {} }, 2000),
    user(3, "второй промпт"),
    asst("m3", 4, { type: "tool_use", name: "Bash", input: {} }, 3000),
  ];
  const whole = lines.join("\n") + "\n";
  const cut = whole.indexOf(lines[3]!) + 20; // обрыв посреди второй строки m2
  fs.writeFileSync(file, whole.slice(0, cut));
  const inc = new HistoryIndex();
  await inc.updateFile(file);
  fs.appendFileSync(file, whole.slice(cut));
  const r1 = (await inc.updateFile(file))!;
  const r2 = (await new HistoryIndex().updateFile(file))!;
  const pick = (r: typeof r1) => ({ replies: r.replies, prompts: r.prompts, tokens: r.tokens, tools: r.tools, curve: r.curve, context: r.context, offset: r.offset });
  ok("дочитывание после обрыва строки совпадает с полным разбором", () => assert.deepEqual(pick(r1), pick(r2)));
  ok("блоки одного message.id не удваивают ответы и токены", () => {
    assert.equal(r2.replies, 3);
    assert.equal(r2.tokens.output, 30);
    assert.deepEqual(r2.tools, { Read: 1, Edit: 1, Bash: 1 });
  });
  fs.rmSync(tmp, { recursive: true, force: true });

  ok("фильтр секретов: ключи, пары, почта, длинные токены", () => {
    assert.equal(redact("ключ sk-ant-api03-abcdefghijklmnopqrstuv в конфиге"), "ключ [ключ] в конфиге");
    assert.equal(redact("API_KEY=abc123def456 и дальше"), "API_KEY=[скрыто] и дальше"); // gitleaks:allow
    assert.equal(redact("пароль: hunter2xyz"), "пароль: [скрыто]");
    assert.equal(redact("Authorization: Bearer abcdefghijklmnop1234"), "Authorization: Bearer [скрыто]");
    assert.equal(redact("пиши на someone@example.com"), "пиши на [почта]");
    assert.equal(redact("ghp_" + "a".repeat(36)), "[ключ]");
  });
  ok("фильтр не трогает обычный текст, пути и длинные имена", () => {
    const s = "Сбрось пароль через меню; файл C:\\Users\\me\\Documents\\Jarvis\\app\\core\\history.ts, сессия 634f4854-d793-4396-9c4f-3a750d46b0ab";
    assert.equal(redact(s), s);
    const k = "в .claude/skills/ есть frontend-design-react-native-expo-building-ui-patterns и др.";
    assert.equal(redact(k), k);
    assert.equal(redact("blob dGhpcyBpcyBhIHNlY3JldCB2YWx1ZSB0aGF0IGlzIGxvbmc0MjQy конец"), "blob [скрыто] конец");
  });
  ok("фильтр секретов: путь с прямыми слешами, названный коммит, типы и фразы остаются; ключ, похожий на путь, — нет", () => {
    const sha = "88575ac0b1c2d3e4f5061728394a5b6c7d8e9f01";
    const keep = [
      `Правка в C:/Users/me/Documents/Projects/shop2/src/components/CartButton.tsx, коммит ${sha}`,
      "см. /c/Users/me/Documents/Projects/shop2/src/components/CartButton и ./packages/shop2/src/components/widgets/CartButton",
      "packages/shop2/src/components/widgets/CartButton.test.tsx:41",
      `commit ${sha}`, `(sha: ${sha})`,
      "function f(password: string; token: string) { const token = getToken(); token: createToken(user, opts); apiKey: process.env.OPENAI_API_KEY }",
      "Ключ: проверка прошла. Токен: используется старый",
    ];
    for (const s of keep) assert.equal(redact(s), s);
    const hide = [
      "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "/wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "aws: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY.",
      sha, `токен сервиса ${sha}`, "https://api.example.com/v1/AbCdEf0123456789AbCdEf0123456789AbCdEf0123456789",
      "password=letmeinnow", "пароль: hunter2xyz", 'secret: "correctHorse"', "token: abc!defgh",
      // скобка внутри пароля — не вызов функции, а слитная запись скрывается и похожей на код
      "PASSWORD=Qwerty12(3zz", "password=ab(c1d2e3f4", "PASSWORD=abc(def)", "password: Qwerty12(3zz", "пароль: Qwerty12(3zz)",
    ];
    for (const s of hide) assert.match(redact(s), /\[скрыто\]/, s);
    // длинный токен внутри пути скрывается, путь остаётся
    assert.equal(redact("C:/data/AbCdEf0123456789AbCdEf0123456789AbCdEf01/readme.md"), "C:/data/[скрыто]/readme.md");
  });
  ok("путь внутри папки: сама папка, вложенное, регистр, соседнее имя, корень диска, другой диск", () => {
    const cases: [string, string, boolean][] = [
      ["C:\\a", "C:\\a", true], ["C:\\A\\b", "c:\\a", true], ["C:/a/b", "C:\\a\\", true], ["C:\\a\\..x", "C:\\a", true],
      ["C:\\ab", "C:\\a", false], ["C:\\a\\..\\b", "C:\\a", false], ["C:\\", "C:\\a", false], ["D:\\a\\b", "C:\\a", false],
      ["C:\\x\\y", "C:\\", true], ["\\\\srv\\share\\a\\b", "\\\\srv\\share\\a", true], ["\\\\srv\\share\\ab", "\\\\srv\\share\\a", false],
    ];
    for (const [f, d, want] of cases) assert.equal(insideDir(f, d), want, `${f} в ${d}`);
  });
  ok("задачи: зависшее считает код", () => {
    const md = "## В работе\n- [ ] **Старая** — с 2026-09-01\n- [ ] **Просрочена** — срок 2026-11-10\n- [x] **Готово** — срок 2026-11-01\n## Жду\n- [ ] **Ответ** — с 2026-11-01\n- [ ] **Свежее ожидание** — с 2026-11-18\n";
    const s = staleTasks(parse(md), "2026-11-19");
    assert.deepEqual(s, ["больше 30 дней в работе: Старая — с 2026-09-01", "срок прошёл (2026-11-10): Просрочена — срок 2026-11-10", "ждём больше недели: Ответ — с 2026-11-01"]);
  });
  ok("slug страницы проекта", () => {
    assert.equal(slug("TG_BOT_BLUE_LAKE"), "tg_bot_blue_lake");
    assert.equal(slug("Studio TwoWords"), "studio-twowords");
  });
  ok("описание раздела: сноска пропускается, вводная с двоеточием склеивается", () => {
    assert.equal(summarize("| a | b |\n|---|---|\n\nПосчитано скриптом.\n\nНовый интерфейс готов, следующий этап — распознавание голоса."), "Новый интерфейс готов, следующий этап — распознавание голоса.");
    assert.equal(summarize("Подробная хроника по датам лежит в docs/HISTORY.md. Коротко:\n\n- печать работает\n- слайсер на очереди"), "Подробная хроника по датам лежит в docs/HISTORY.md. Коротко: печать работает слайсер на очереди");
    assert.equal(summarize("Подробная хроника по датам — `docs/HISTORY.md`. Коротко:\n\n| Когда | Что сделано |\n|---|---|\n| 2026-10-02 | Харнесс |\n| 2026-11-18 | Модель отправлена в печать |"), "Подробная хроника по датам — docs/HISTORY.md. Коротко: 2026-11-18 — Модель отправлена в печать");
  });
  ok("зависшая задача в индексе — без служебной метки пункта, дата берётся последняя", () => {
    const s = staleTasks(parse("## Жду\n- [ ] **Ответ с 2026-11-18 числа** — с 2026-11-01 <!--jarvis:0123456789abcdef01234567-->\n"), "2026-11-19");
    assert.deepEqual(s, ["ждём больше недели: Ответ с 2026-11-18 числа — с 2026-11-01"]);
  });
  ok("недели проекта: сегодняшние ответы видны и утром, граница недели — по полуночи", () => {
    for (const hour of [0, 9, 23]) {
      const now = new Date(2026, 10, 19, hour, 30).getTime();
      assert.deepEqual([weekAge("2026-11-19", now), weekAge("2026-11-13", now), weekAge("2026-11-12", now)], [0, 0, 1], `в ${hour}:30`);
    }
    assert.equal(weekAge("2026-11-21", new Date(2026, 10, 19, 9, 0).getTime()), -1);
  });
  ok("имена страниц не совпадают и не зависят от порядка", () => {
    const a = assignSlugs([{ id: "doc:blue lake", name: "Blue Lake" }, { id: "doc:blue-lake", name: "blue-lake" }]);
    const b = assignSlugs([{ id: "doc:blue-lake", name: "blue-lake" }, { id: "doc:blue lake", name: "Blue Lake" }]);
    assert.deepEqual([...a.entries()].sort(), [...b.entries()].sort());
    assert.notEqual(a.get("doc:blue lake"), a.get("doc:blue-lake"));
  });
  ok("страница остаётся за своим проектом: тёзка раньше по алфавиту берёт имя с номером, брошенное имя свободно", () => {
    const here = (n: string) => path.join(paths.documents, n);
    const road = { id: "doc:blue-lake", name: "blue-lake", path: here("blue-lake") }, twin = { id: "doc:blue lake", name: "Blue Lake", path: here("Blue Lake") };
    const pins = new Map([["blue-lake", here("blue-lake").toUpperCase()]]);
    assert.deepEqual(Object.fromEntries(assignSlugs([road, twin], pins)), { "doc:blue-lake": "blue-lake", "doc:blue lake": "blue-lake-2" });
    // чужая папка на месте, хотя проекта у неё сейчас нет, — имя занято; папки нет — свободно
    assert.equal(assignSlugs([twin], new Map([["blue-lake", import.meta.dirname]])).get(twin.id), "blue-lake-2");
    assert.equal(assignSlugs([twin], new Map([["blue-lake", here("нет-такой-папки")]])).get(twin.id), "blue-lake");
  });
  ok("проект задачи: имя страницы главнее имени тёзки, старые ключи по имени и id работают", () => {
    const list = [{ id: "doc:blue lake", name: "Blue Lake", slug: "blue-lake-2" }, { id: "doc:blue-lake", name: "blue-lake", slug: "blue-lake" }, { id: "doc:my app", name: "My App", slug: null }];
    assert.deepEqual(["blue-lake", "blue-lake-2", "Blue Lake", "my app", "doc:my app", "нет"].map((k) => projectByKey(list, k)?.id), ["doc:blue-lake", "doc:blue lake", "doc:blue lake", "doc:my app", "doc:my app", undefined]);
  });
}
