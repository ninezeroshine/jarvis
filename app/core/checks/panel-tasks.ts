// Задачи в панели: уборка «Сделано», «снять», варианты ответа у пункта «Жду».
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { setVaultSecrets } from "../redact.ts";
import { Control } from "../control.ts";
import * as sheet from "../../web/src/lib/survey.ts";
import * as rv from "../../web/src/lib/review.ts";
import { SURVEY, checkAnswers, checkReply, normalizeQuestions } from "../survey.ts";
import { askPath, closeMany, completeIn, dropIn, list as listTasks, markSent, parse as taskLines, pruneAsk, pruneDone, readAsk, readSent, renameAuthor, replaceIn, restoreIn, sentPath, setAsk, settleSent, today as tasksToday } from "../tasks.ts";
import { ASK_MAX, REVIEW_MAX, REVIEW_NOTE, bucketOf, checkReview, countBuckets } from "../review.ts";
import { CHRONICLE_KEEP, CHRONICLE_MAX, DECISIONS_MAX, NOTES_TEMPLATE, NOW_MAX, RESTORED_LIST, beforeLayersCopies, layered, layoutNotes, notesOf, pruneTasks, restoreNotes, restoredPages, standingNotes, tidyMemory, tidyPrompt, trimChronicle } from "../memory.ts";
import { renderAuto, writePage } from "../pages.ts";
import path from "node:path";
import { endTurn, fakeSettings, init, multiSdk, ok, reply, say, tick, tidiedToday, words } from "./kit.ts";

export async function panelTasks() {
  // ---------- Сборщик страниц: текст ведущего не теряется, файл меняется только по делу ----------
  // До 2026-12-03 служебный блок менялся на каждой сборке (раз в 30 с, пока идут сессии), и правка заметок получала отказ
  // «файл изменён»; испорченная метка конца блока заменяла все заметки заготовкой без копии.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-pages-"));
    const archive = path.join(dir, "archive");
    const now = Date.parse("2026-12-03T12:00:00");
    const proj = { name: "Orion", path: path.join(dir, "нет-папки"), hasProjectMd: true, stage: [2, 5], hasClaudeMd: false, brief: null, stale: { sessions: 3, commits: 1 }, lastAt: now - 3600e3, git: null, about: "ТВ-стена ресторана.", where: "Этап 2.", replies: 10, weeks: [0, 1, 2] } as unknown as Parameters<typeof renderAuto>[0];
    const rec = (replies: number, prompt: string, out: string) => ({ id: "s1", lastAt: now - 3600e3, customTitle: "Стена в зале", prompts: 3, replies, lastPrompt: prompt, lastReply: out }) as unknown as Parameters<typeof renderAuto>[1][number];
    const auto = renderAuto(proj, [rec(10, "покажи стену", "готово")]);
    ok("служебный блок страницы не меняется от числа ответов, последнего промпта и итога сессии и от счётчиков отставшей карты; по делу — меняется", () => {
      assert.equal(renderAuto({ ...proj, stale: { sessions: 9, commits: 4 }, replies: 99, weeks: [5, 5, 5] }, [rec(11, "другой промпт", "другой итог")]), auto);
      assert.match(auto, /Стена в зале/);
      assert.doesNotMatch(auto, /покажи стену|ответов модели|\d+ сессий/);
      assert.notEqual(renderAuto({ ...proj, where: "Этап 3." }, [rec(10, "покажи стену", "готово")]), auto);
    });
    const file = path.join(dir, "orion.md");
    const warns: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => void warns.push(m);
    try {
      const first = writePage(file, "Orion", auto, archive, now);
      const page = fs.readFileSync(file, "utf8");
      const old = new Date(now - 86400e3);
      fs.utimesSync(file, old, old);
      ok("сборщик: новая страница получает заготовку заметок; пересборка без изменений файл не трогает (время правки прежнее)", () => {
        assert.equal(first, "new");
        assert.match(page, /## Заметки Джарвиса/);
        assert.equal(writePage(file, "Orion", auto, archive, now), "same");
        assert.equal(fs.statSync(file).mtimeMs, old.getTime());
      });
      const notes = "## Заметки Джарвиса\n\n- 2026-12-01 [решение] Аванс берём до старта.\n";
      const whole = `# Orion\n\nТекст над блоком.\n\n${auto}\n\n${notes}`;
      fs.writeFileSync(file, whole);
      const kept = writePage(file, "Orion", auto.replace("Этап 2.", "Этап 3."), archive, now);
      ok("сборщик: метки целы — заметки и текст над блоком на месте, блок обновлён, копии в архиве нет", () => {
        assert.equal(kept, "updated");
        assert.equal(fs.readFileSync(file, "utf8"), whole.replace("Этап 2.", "Этап 3."));
        assert.equal(fs.existsSync(path.join(archive, "pages")), false);
        assert.deepEqual(warns, []);
      });
      const cases: [string, string, string][] = [
        ["метка конца пропала", whole.replace("<!-- /jarvis:auto -->", ""), notes],
        ["метка начала пропала", whole.replace(/<!-- jarvis:auto[^\n]*-->/, ""), notes],
        ["меток нет, заголовок заметок на месте", `# Orion\n\nСтарый блок руками.\n\n${notes}`, notes],
        ["меток и заголовка нет", "# Orion\n\n- 2026-12-01 [решение] Аванс берём до старта.\n", "- 2026-12-01 [решение] Аванс берём до старта.\n"],
      ];
      for (const [i, [name, broken, want]] of cases.entries()) {
        fs.writeFileSync(file, broken);
        warns.length = 0;
        writePage(file, "Orion", auto, archive, now + i * 1000);
        ok(`сборщик: ${name} — текст ведущего остаётся заметками, полная копия страницы в archive/pages/, предупреждение в журнале ядра`, () => {
          const after = fs.readFileSync(file, "utf8");
          assert.ok(after.endsWith(`${auto}\n\n${want}`), after);
          assert.equal(after.split("<!-- /jarvis:auto -->").length, 2);
          const copies = fs.readdirSync(path.join(archive, "pages"));
          assert.equal(copies.length, i + 1);
          assert.equal(fs.readFileSync(path.join(archive, "pages", copies.sort().at(-1)!), "utf8"), broken);
          assert.equal(warns.length, 1);
          assert.match(warns[0]!, /метки служебного блока испорчены/);
        });
      }
    } finally {
      console.warn = warn;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Уборка памяти при пересменке: старые закрытые задачи и разросшиеся заметки ----------
  // 24.11 раздел «Заметки Джарвиса» одной страницы — 52 КБ, TASKS.md — 43 КБ. Проверки идут во временной папке памяти.
  {
    const mem = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-mem-"));
    const now = new Date(2026, 10, 24, 15, 30);
    const TASKS = [
      "# Задачи", "", "## В работе", "", "- [ ] **Собрать бриф** — [[orion]], с 2026-11-01", "", "## Жду", "", "- [ ] **Ответ заказчика** — [[orion]], с 2026-11-02", "",
      "## Сделано", "", "- [x] **Свежая** — [[orion]], 2026-11-20", "- [x] **На границе** — [[orion]], 2026-11-17", "- [x] **Старая** — [[orion]], 2026-11-16", "- [x] **Совсем старая** — [[acme]], срок 2026-12-01, 2026-10-30", "- [x] **Без даты закрытия** — [[acme]]", "",
    ].join("\n");
    const pruned = pruneDone(TASKS, now);
    const again = pruneDone(pruned.md, new Date(2026, 10, 30, 15, 30));
    ok("закрытые задачи старше недели уходят из «Сделано»: остаётся строка-итог со счётчиком; открытые и свежие на месте; закрытой без даты ставится сегодняшняя, датированные не трогаются", () => {
      assert.deepEqual(pruned.removed, ["- [x] **Старая** — [[orion]], 2026-11-16", "- [x] **Совсем старая** — [[acme]], срок 2026-12-01, 2026-10-30"]);
      assert.ok(pruned.md.includes("## Сделано\n\nРаньше закрыто и убрано в архив: 2 — agent/archive/, по месяцам.\n\n- [x] **Свежая** — [[orion]], 2026-11-20\n- [x] **На границе** — [[orion]], 2026-11-17\n- [x] **Без даты закрытия** — [[acme]], 2026-11-24\n"));
      for (const kept of ["Собрать бриф", "Ответ заказчика", "Свежая", "На границе", "Без даты закрытия"]) assert.ok(pruned.md.includes(`**${kept}**`), kept);
      assert.deepEqual([taskLines(pruned.md).filter((t) => !t.done).length, taskLines(pruned.md).filter((t) => t.done).length, pruned.stamped, again.stamped], [2, 3, 1, 0]);
      // следующая уборка счётчик продолжает, а не начинает заново; датированная сегодня уйдёт через неделю
      assert.deepEqual(again.removed.map((l) => /\*\*(.+?)\*\*/.exec(l)![1]), ["Свежая", "На границе"]);
      assert.match(again.md, /Раньше закрыто и убрано в архив: 4 —/);
      assert.deepEqual(pruneDone(again.md, new Date(2026, 10, 30, 15, 30)).removed, []);
      assert.deepEqual(pruneDone(again.md, new Date(2026, 11, 2, 15, 30)).removed, ["- [x] **Без даты закрытия** — [[acme]], 2026-11-24"]);
      // без удалений: только дата у закрытой без даты; без таких строк файл прежний
      const only = pruneDone("## Сделано\n\n- [x] **Без даты**\n- [ ] **Открытая**\n", now);
      assert.deepEqual([only.md, only.removed, only.stamped], ["## Сделано\n\n- [x] **Без даты**, 2026-11-24\n- [ ] **Открытая**\n", [], 1]);
      const none = "## Сделано\n\n- [x] **С датой** — 2026-11-23\n";
      assert.equal(pruneDone(none, now).md, none);
    });

    // ---------- Заметки в три слоя: перенос, обрезка хроники, просьба модели только о «Сейчас» ----------
    // Замер 2026-12-03: страница мастерской — 40 КБ заметок за два дня, из них 28 КБ — пересказы отчётов [вывод];
    // строки [решение] двухнедельной давности на странице Jarvis — действующие правила, по возрасту их резать нельзя.
    const AUTO = "# Orion\n\n<!-- jarvis:auto — этот блок пересобирает app/core/pages.ts; правки внутри пропадут -->\n\n## Зачем\n\nТВ-стена ресторана.\n\n<!-- /jarvis:auto -->\n\n";
    const OLD = [
      "## Заметки Джарвиса",
      "",
      "**Итог до 2026-11-15** (копия — `agent/archive/notes/orion-2026-11-15-1200.md`). Стена собрана, заказчик доволен.",
      "",
      "- 2026-11-20 [вывод] Свежий вывод про экран.",
      "- 2026-10-01 [решение] Аванс берём до старта.",
      "  - подробность решения строкой ниже",
      "- 2026-11-21 [ждёт] Ответ заказчика по авансу.",
      "- 2026-11-02 [вывод] Ранний вывод.",
      "- без даты, но это продолжение раннего вывода",
      "- 2026-11-22 [решение] Экран 55 дюймов.",
      "",
    ].join("\n");
    const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter((l) => l && l !== "## Заметки Джарвиса");
    fs.mkdirSync(path.join(mem, "projects"));
    fs.writeFileSync(path.join(mem, "TASKS.md"), TASKS);
    fs.writeFileSync(path.join(mem, "projects", "orion.md"), AUTO + OLD);
    fs.writeFileSync(path.join(mem, "projects", "empty.md"), AUTO.replace("Orion", "Empty") + "## Заметки Джарвиса\n\nПока пусто. Сюда пишутся решения `[решение]`, ожидания `[ждёт]` и выводы со ссылками на другие проекты `[[slug]]`. Дата в начале строки.\n");
    fs.writeFileSync(path.join(mem, "projects", "broken.md"), "# Broken\n\nМеток нет — страницу чинит сборщик.\n");
    const tidy = tidyMemory(mem, now);
    const page = fs.readFileSync(path.join(mem, "projects", "orion.md"), "utf8");
    const before = fs.readFileSync(path.join(mem, "archive", "notes", "before-layers.md"), "utf8");
    ok("перенос в три слоя: [решение] — в «Действующие решения» вместе с продолжением, [ждёт] — в «Сейчас», остальное — в «Хронику» по дате (без даты — первым); блок jarvis:auto не тронут", () => {
      assert.ok(page.startsWith(AUTO.trimEnd()));
      assert.equal(notesOf(page), [
        "## Заметки Джарвиса", "", "### Действующие решения", "",
        "- 2026-11-22 [решение] Экран 55 дюймов.", "- 2026-10-01 [решение] Аванс берём до старта.", "  - подробность решения строкой ниже", "",
        "### Сейчас", "", "- 2026-11-21 [ждёт] Ответ заказчика по авансу.", "",
        "### Хроника", "", "**Итог до 2026-11-15** (копия — `agent/archive/notes/orion-2026-11-15-1200.md`). Стена собрана, заказчик доволен.", "",
        "- 2026-11-02 [вывод] Ранний вывод.", "- без даты, но это продолжение раннего вывода", "- 2026-11-20 [вывод] Свежий вывод про экран.",
      ].join("\n"));
      assert.deepEqual(tidy.pages.map((p) => [p.file, p.migrated, p.moved]), [["projects/empty.md", true, 0], ["projects/orion.md", true, 0]]);
      assert.equal(notesOf(fs.readFileSync(path.join(mem, "projects", "empty.md"), "utf8")), NOTES_TEMPLATE.trim());
      assert.equal(fs.readFileSync(path.join(mem, "projects", "broken.md"), "utf8"), "# Broken\n\nМеток нет — страницу чинит сборщик.\n");
    });
    ok("подсказке «Коротко» из заметок идут решения и «Сейчас» без хроники; страница не в слоях — все заметки, как раньше", () => {
      const s = standingNotes(page);
      assert.ok(s.includes("Аванс берём до старта") && s.includes("Ответ заказчика по авансу") && !s.includes("Ранний вывод") && !s.includes("Итог до"));
      assert.ok(standingNotes(AUTO + OLD).includes("Ранний вывод"));
    });
    ok("перенос без потерь: каждая непустая строка старых заметок есть на новой странице; полная копия — в archive/notes/before-layers.md (заготовку «Пока пусто» не копирует)", () => {
      for (const l of lines(OLD)) assert.ok(page.includes(l), l);
      assert.ok(before.includes(`## orion — 2026-11-24 · ${OLD.length + 2} знаков\n\n\n\n${OLD}\n`));
      assert.equal(beforeLayersCopies(mem).get("orion"), `\n\n${OLD}`);
      assert.ok(!before.includes("empty —"));
    });
    const again2 = tidyMemory(mem, new Date(2026, 10, 24, 16, 5));
    ok("повторная уборка ничего не меняет: страница, архив и задачи прежние", () => {
      assert.deepEqual([again2.pages, again2.tasksRemoved, again2.tasksStamped], [[], 0, 0]);
      assert.equal(fs.readFileSync(path.join(mem, "projects", "orion.md"), "utf8"), page);
      assert.equal(fs.readFileSync(path.join(mem, "archive", "notes", "before-layers.md"), "utf8"), before);
      assert.match(fs.readFileSync(path.join(mem, "archive", "tasks-done-2026-11.md"), "utf8"), /^<!-- убрано из TASKS\.md 2026-11-24 · [0-9a-f]{12} -->\n- \[x\] \*\*Старая\*\* — \[\[orion\]\], 2026-11-16\n- \[x\] \*\*Совсем старая\*\* — \[\[acme\]\], срок 2026-12-01, 2026-10-30\n$/);
    });
    // ведущий дописывает хронику длинными строками: выше CHRONICLE_MAX уходят самые старые по дате, решения не трогаются
    const longLine = (d: string, i: number) => `- ${d} [вывод] №${i} ${words("пересказ", 900)}`;
    const grown = page + Array.from({ length: 8 }, (_, i) => `\n${longLine(`2026-11-${10 + i}`, i)}`).join("");
    fs.writeFileSync(path.join(mem, "projects", "orion.md"), grown);
    const cut = tidyMemory(mem, now);
    const cutPage = fs.readFileSync(path.join(mem, "projects", "orion.md"), "utf8");
    const arch = fs.readFileSync(path.join(mem, "archive", "notes", "orion.md"), "utf8");
    ok(`хроника больше ${CHRONICLE_MAX} байт режется до ${CHRONICLE_KEEP}: уходят самые старые по дате, в один растущий файл archive/notes/<страница>.md; ссылка на архив в хронике; решения и «Сейчас» на месте`, () => {
      assert.deepEqual(cut.pages.map((p) => [p.migrated, p.moved > 0]), [[false, true]]);
      const chron = notesOf(cutPage).split("### Хроника")[1]!;
      assert.ok(Buffer.byteLength(chron) <= CHRONICLE_KEEP + 200, String(Buffer.byteLength(chron)));
      assert.match(chron, /^\n\nРаньше — в `agent\/archive\/notes\/orion\.md`\.\n/);
      assert.ok(chron.includes("Свежий вывод про экран") && chron.includes("№7"));
      assert.ok(!chron.includes("Итог до") && !chron.includes("Ранний вывод") && !chron.includes("№0"));
      assert.ok(arch.startsWith("# Архив заметок — orion\n") && /## 2026-11-24 — ушло из хроники · [0-9a-f]{12}\n\n\*\*Итог до 2026-11-15\*\*/.test(arch));
      assert.ok(cutPage.includes("- 2026-10-01 [решение] Аванс берём до старта.") && cutPage.includes("- 2026-11-21 [ждёт] Ответ заказчика по авансу."));
      // ничего не потеряно: каждая строка — на странице или в архиве
      for (const l of lines(notesOf(grown))) assert.ok(cutPage.includes(l) || arch.includes(l), l.slice(0, 60));
      assert.deepEqual(tidyMemory(mem, now).pages, []);
    });
    // Приёмка 2026-12-03, замечание 1: ведущий поставил руками один заголовок слоя, старые строки над ним остались вне
    // слоёв навсегда. Теперь строки вне слоёв раскладываются при любой уборке, тела слоёв ведущего не переставляются
    const handmade = `${AUTO}## Заметки Джарвиса\n\n- 2026-11-01 [решение] Старое решение вне слоёв.\n- 2026-11-02 [вывод] Старый вывод вне слоёв.\n\n### Сейчас\n\n- 2026-11-24 [решение] Ведущий сам положил решение в «Сейчас».\n- 2026-11-24 [вывод] И вывод.\n`;
    fs.writeFileSync(path.join(mem, "projects", "hand.md"), handmade);
    const big = `${AUTO}## Заметки Джарвиса\n\n### Действующие решения\n\n${words("rule", DECISIONS_MAX + 100)}\n\n### Сейчас\n\n${words("snap", NOW_MAX + 100)}\n\n### Хроника\n`;
    fs.writeFileSync(path.join(mem, "projects", "big.md"), big);
    const asks = tidyMemory(mem, now);
    const handAfter = fs.readFileSync(path.join(mem, "projects", "hand.md"), "utf8");
    ok("строки вне слоёв раскладываются и на странице с одним заголовком слоя, недостающие заголовки появляются, тело слоя ведущего прежнее; разложенная страница не трогается; «Сейчас» больше 3 КБ — просьба, решения больше 6 КБ — только названы", () => {
      assert.equal(notesOf(handAfter), [
        "## Заметки Джарвиса", "", "### Действующие решения", "", "- 2026-11-01 [решение] Старое решение вне слоёв.", "",
        "### Сейчас", "", "- 2026-11-24 [решение] Ведущий сам положил решение в «Сейчас».\n- 2026-11-24 [вывод] И вывод.", "",
        "### Хроника", "", "- 2026-11-02 [вывод] Старый вывод вне слоёв.",
      ].join("\n"));
      assert.equal(tidyMemory(mem, now).pages.length, 0, "повтор ничего не меняет");
      assert.equal(fs.readFileSync(path.join(mem, "projects", "big.md"), "utf8"), big);
      assert.deepEqual(asks.asks.map((a) => [a.file, a.layer]), [["projects/big.md", "now"], ["projects/big.md", "decisions"]]);
      const text = tidyPrompt(asks);
      assert.match(text, /Слой «Сейчас» в заметках вырос — перепиши его снимком до 3 КБ/);
      assert.match(text, /- agent\/projects\/big\.md — «Сейчас» 3\.1 КБ/);
      assert.match(text, /«Действующие решения» по возрасту не режутся; если среди них есть отменённые или заменённые — сними их: agent\/projects\/big\.md \(6\.1 КБ\)/);
      assert.ok(!text.includes("orion") && !text.includes("hand.md"));
      assert.equal(tidyPrompt({ tasksRemoved: 0, tasksStamped: 0, pages: [], asks: [], errors: [] }), "");
      assert.deepEqual(tidyMemory(path.join(mem, "нет-такой")), { tasksRemoved: 0, tasksStamped: 0, pages: [], asks: [], errors: [] });
      assert.equal(layered("- 2026-11-24 [решение] просто строка"), false);
    });
    fs.rmSync(path.join(mem, "projects", "hand.md"));
    // Приёмка, замечание 5 и факты живых страниц: время в строке, «ждет» через «е», две метки, «Итог до» без даты,
    // подзаголовок внутри записи хроники, одна запись больше порога
    ok("раскладка: «- ДАТА ЧЧ:ММ [решение]» — в решения, [ждет] — в «Сейчас»; строка с двумя метками — один раз, по первой; абзац «Итог до …» — в хронику целиком", () => {
      const n = layoutNotes("## Заметки Джарвиса\n\n**Итог до 2026-11-20** (копия — `x.md`). Первая строка итога.\nВторая строка итога.\n\n- 2026-11-21 10:30 [решение] Со временем\n- 2026-11-22 [ждет] Через е\n- 2026-11-23 [решение] [ждёт] Две метки\n- 2026-11-24 [вывод] Вывод\n");
      const [dec, rest] = n.split("### Сейчас");
      const [now2, chron] = rest!.split("### Хроника");
      assert.ok(dec!.includes("Со временем") && dec!.includes("Две метки"));
      assert.ok(now2!.includes("Через е") && !now2!.includes("Две метки"));
      assert.equal(n.split("Две метки").length, 2);
      assert.match(chron!, /^\n\n\*\*Итог до 2026-11-20\*\* \(копия — `x\.md`\)\. Первая строка итога\.\nВторая строка итога\.\n\n- 2026-11-24 \[вывод\] Вывод\n$/);
    });
    ok("хроника: строка «### …» внутри записи слой не обрывает (обрезка видит записи ниже); одна запись больше порога — страница прежняя, ссылки на несуществующий архив нет", () => {
      const notes = `## Заметки Джарвиса\n\n### Действующие решения\n\n### Сейчас\n\n### Хроника\n\n${Array.from({ length: 9 }, (_, i) => `- 2026-11-1${i} [вывод] №${i} ${words("q", 900)}${i === 0 ? "\n### подзаголовок внутри записи" : ""}`).join("\n")}\n`;
      const t = trimChronicle(notes, "p");
      assert.ok(t.moved.length > 0 && t.moved[0]!.includes("### подзаголовок внутри записи") && t.notes.includes("№8"));
      const one = `## Заметки Джарвиса\n\n### Действующие решения\n\n### Сейчас\n\n### Хроника\n\n- 2026-11-10 [вывод] ${words("z", CHRONICLE_MAX + 500)}\n`;
      assert.deepEqual(trimChronicle(one, "p"), { notes: one, moved: [] });
    });

    // Пересменка по кнопке на тёплом кэше: уборка кодом, в сообщении Джарвису — просьба о «Сейчас» и убранные задачи.
    // Первое сообщение дня само убирает память (первый ход дня), просьба едет в его же ходе.
    const { sessions, q } = multiSdk();
    const sent: string[] = [];
    const c = new Control({
      emit: (type) => void sent.push(type), projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings(), query: q, persist: false, reportGapMs: 0, agentDir: mem,
    });
    fs.writeFileSync(path.join(mem, "projects", "fresh.md"), AUTO + "## Заметки Джарвиса\n\n- 2026-11-24 [ждёт] Новая страница без слоёв.\n");
    c.sendJarvis("Привет");
    await tick();
    const js = sessions[0]!;
    ok("первый ход дня: память убрана кодом до хода (новая страница разложена по слоям), просьба о «Сейчас» — в этом же сообщении", () => {
      assert.match(js.prompts[0] ?? "", /Слой «Сейчас» в заметках вырос[\s\S]*agent\/projects\/big\.md/);
      assert.match(fs.readFileSync(path.join(mem, "projects", "fresh.md"), "utf8"), /### Сейчас\n\n- 2026-11-24 \[ждёт\] Новая страница без слоёв\./);
    });
    init(js, "j-mem");
    reply(js, say("Привет."));
    await endTurn(js);
    fs.writeFileSync(path.join(mem, "projects", "later.md"), AUTO + "## Заметки Джарвиса\n\n- 2026-11-24 [вывод] Появилась днём.\n");
    c.sendJarvis("Ещё");
    await tick();
    ok("второй ход того же дня память не убирает и просьбу не повторяет", () => {
      assert.equal(fs.readFileSync(path.join(mem, "projects", "later.md"), "utf8"), AUTO + "## Заметки Джарвиса\n\n- 2026-11-24 [вывод] Появилась днём.\n");
      assert.ok(!(js.prompts.at(-1) ?? "").includes("Слой «Сейчас»"));
    });
    reply(js, say("Да."));
    await endTurn(js);
    fs.writeFileSync(path.join(mem, "TASKS.md"), TASKS);
    c.handoffJarvis();
    await tick();
    const prompt = js.prompts.at(-1) ?? "";
    ok("пересменка по кнопке: уборка кодом, просьба переписать «Сейчас» и убранные задачи; резюме — последним шагом", () => {
      assert.match(prompt, /^Пересменка контекста/);
      assert.match(prompt, /\n3\. Слой «Сейчас» в заметках вырос — перепиши его снимком до 3 КБ[\s\S]*\n- agent\/projects\/big\.md — «Сейчас» 3\.1 КБ\n/);
      assert.match(prompt, /Ядро убрало из «Сделано» в agent\/TASKS\.md задач, закрытых больше недели назад: \d+\./);
      assert.match(fs.readFileSync(path.join(mem, "projects", "later.md"), "utf8"), /### Хроника\n\n- 2026-11-24 \[вывод\] Появилась днём\./);
      assert.match(prompt, /\n4\. Обнови нить разговора agent\/threads\/jarvis\.md [^\n]*\n5\. В ответе дай короткое резюме активной нити разговора[^\n]*$/);
      assert.ok(sent.includes("tasks"));
    });
    // Без папки памяти (так идут остальные проверки) пересменка файлы не трогает и о заметках не просит
    const bare = multiSdk();
    const c2 = new Control({ emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(), query: bare.q, persist: false, reportGapMs: 0 });
    c2.sendJarvis("Привет");
    await tick();
    init(bare.sessions[0]!, "j-bare");
    reply(bare.sessions[0]!, say("Привет."));
    await endTurn(bare.sessions[0]!);
    c2.handoffJarvis();
    await tick();
    ok("пересменка без папки памяти: про заметки и задачи ни слова", () => {
      const p = bare.sessions[0]!.prompts.at(-1) ?? "";
      assert.match(p, /\n3\. Обнови нить разговора[^\n]*\n4\. В ответе дай короткое резюме/);
      assert.ok(!/Сейчас»|убрало/.test(p));
    });

    // Откат переноса: заметки страницы возвращаются из её копии как были; копия не перезаписывается и не дублируется
    const layeredNow = fs.readFileSync(path.join(mem, "projects", "orion.md"), "utf8");
    const copiesBefore = fs.readFileSync(path.join(mem, "archive", "notes", "before-layers.md"), "utf8");
    const back = restoreNotes(mem, ["orion", "нет-такой", "broken"], now);
    const restored = fs.readFileSync(path.join(mem, "projects", "orion.md"), "utf8");
    const pageArch = fs.readFileSync(path.join(mem, "archive", "notes", "orion.md"), "utf8");
    tidyMemory(mem, now); // уборка после возврата: страница из списка возвращённых не раскладывается
    const afterTidy = fs.readFileSync(path.join(mem, "projects", "orion.md"), "utf8");
    const list = path.join(mem, "archive", "notes", RESTORED_LIST);
    const listText = fs.readFileSync(list, "utf8");
    fs.writeFileSync(list, listText.replace("orion\n", "")); // владелец убрал страницу из списка
    tidyMemory(mem, now);
    const copiesAfter = fs.readFileSync(path.join(mem, "archive", "notes", "before-layers.md"), "utf8");
    ok("откат переноса: страница байт в байт как до переноса, нынешние заметки — в архив страницы, страница — в списке возвращённых; уборка её не раскладывает; убрали из списка — снова разложена, копия не переписана и не задвоена; нет копии или блока — отказ по имени", () => {
      assert.deepEqual(back, { restored: ["orion"], missing: ["нет-такой", "broken"] });
      assert.equal(restored, AUTO + OLD);
      assert.equal(afterTidy, restored);
      assert.deepEqual([...restoredPages(mem)], []);
      assert.match(listText, /\norion\n$/);
      assert.ok(pageArch.includes("— заметки перед возвратом к виду до слоёв\n\n## Заметки Джарвиса\n\n### Действующие решения"));
      assert.ok(layeredNow.includes("### Хроника") && notesOf(layeredNow).split("\n").every((l) => !l.trim() || pageArch.includes(l)));
      assert.equal(copiesAfter, copiesBefore);
      assert.equal(copiesAfter.split("\n## orion — ").length, 2);
      assert.ok(layered(notesOf(fs.readFileSync(path.join(mem, "projects", "orion.md"), "utf8"))));
      assert.equal(beforeLayersCopies(mem).get("orion"), `\n\n${OLD}`);
    });

    // Приёмка, замечание 2: запись страницы или файла задач упала после записи архива — повтор не задваивает архив,
    // ошибка — в журнале ядра и строкой ведущему, а не проглочена
    {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-mem-ro-"));
      fs.mkdirSync(path.join(d, "projects"));
      const ro = path.join(d, "projects", "ro.md");
      fs.writeFileSync(ro, `${AUTO}## Заметки Джарвиса\n\n${Array.from({ length: 10 }, (_, i) => `- 2026-11-1${i} [вывод] №${i} ${words("w", 900)}`).join("\n")}\n`);
      const roTasks = path.join(d, "TASKS.md");
      fs.writeFileSync(roTasks, "## Сделано\n\n- [x] **Старое** — 2026-10-01\n");
      fs.chmodSync(ro, 0o444);
      fs.chmodSync(roTasks, 0o444);
      const warns: string[] = [];
      const warn = console.warn;
      console.warn = (m: string) => void warns.push(m);
      let r1: ReturnType<typeof tidyMemory>;
      try {
        r1 = tidyMemory(d, now);
        tidyMemory(d, now);
        tidyMemory(d, now);
      } finally {
        console.warn = warn;
        fs.chmodSync(ro, 0o644);
        fs.chmodSync(roTasks, 0o644);
      }
      const ok3 = tidyMemory(d, now);
      const arch = fs.readFileSync(path.join(d, "archive", "notes", "ro.md"), "utf8");
      const done = fs.readFileSync(path.join(d, "archive", "tasks-done-2026-11.md"), "utf8");
      ok("сбой записи страницы и задач после архива: три повтора — ни одной лишней записи в архиве хроники, before-layers и tasks-done; ошибка в журнале ядра и в просьбе ведущему; после снятия запрета страница записывается, потерь нет", () => {
        assert.deepEqual(r1!.errors.map((e) => e.file).sort(), ["TASKS.md", "projects/ro.md"]);
        assert.ok(warns.length >= 2 && warns.every((w) => w.startsWith("[memory] ")));
        assert.match(tidyPrompt(r1!), /Уборка памяти не смогла записать: agent\/TASKS\.md \([^)]*\); agent\/projects\/ro\.md|Уборка памяти не смогла записать: agent\/projects\/ro\.md/);
        for (let i = 0; i < 10; i++) assert.ok(arch.split(`№${i} `).length - 1 <= 1, `запись №${i} не задвоена`);
        assert.equal(fs.readFileSync(path.join(d, "archive", "notes", "before-layers.md"), "utf8").split("\n## ro — ").length, 2);
        assert.match(done, /^<!-- убрано из TASKS\.md 2026-11-24 · [0-9a-f]{12} -->\n- \[x\] \*\*Старое\*\* — 2026-10-01\n$/);
        assert.deepEqual([ok3.errors, ok3.pages.length], [[], 1]);
        const page = fs.readFileSync(ro, "utf8");
        for (let i = 0; i < 10; i++) assert.ok(page.includes(`№${i} `) || arch.includes(`№${i} `), `запись №${i} не потеряна`);
      });
      fs.rmSync(d, { recursive: true, force: true });
    }

    // ---------- Вторая приёмка 2026-12-03: тихая потеря, разрыв записи, слабые места отката ----------
    {
      const mk = () => {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-mem-r2-"));
        fs.mkdirSync(path.join(d, "projects"));
        return d;
      };
      const L = (dd: string, t: string) => `- 2026-11-${dd} [вывод] ${t}`;
      const pad = (t: string) => `${t} ${words("x", 420)}`;
      const dirs: string[] = [];
      // 1а: короткая запись целиком входит в уже архивную длинную того же дня
      const d1 = mk();
      dirs.push(d1);
      const f1 = path.join(d1, "projects", "p.md");
      const chron = [L("01", "Сборка зелёная, PR открыт"), ...[1, 2, 3, 4, 5].map((i) => L("01", pad(`запись ${i}`))), L("01", "Сборка зелёная"), ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => L("02", pad(`свежая ${i}`)))];
      fs.writeFileSync(f1, `${AUTO}## Заметки Джарвиса\n\n### Действующие решения\n\n### Сейчас\n\n### Хроника\n\n${chron.join("\n")}\n`);
      tidyMemory(d1, now);
      fs.appendFileSync(f1, `${Array.from({ length: 14 }, (_, i) => L("03", pad(`ещё ${i}`))).join("\n")}\n`);
      tidyMemory(d1, now);
      const both1 = fs.readFileSync(f1, "utf8") + fs.readFileSync(path.join(d1, "archive", "notes", "p.md"), "utf8");
      // 1б: убранная задача встречается внутри уже архивной строки (с отступом)
      const d2 = mk();
      dirs.push(d2);
      fs.mkdirSync(path.join(d2, "archive"));
      const done2 = path.join(d2, "archive", "tasks-done-2026-11.md");
      fs.writeFileSync(done2, "  - [x] **X** — 2026-10-01\n");
      fs.writeFileSync(path.join(d2, "TASKS.md"), "## Сделано\n\n- [x] **X** — 2026-10-01\n");
      pruneTasks(d2, now);
      ok("архив без тихой потери: запись, целиком входящая в уже архивную, уходит в архив, а не пропадает; задача внутри архивной строки с отступом — тоже; две одинаковые записи — обе живут", () => {
        assert.equal(both1.split("\n").filter((l) => l === L("01", "Сборка зелёная")).length, 1);
        assert.equal(both1.split("\n").filter((l) => l === L("01", "Сборка зелёная, PR открыт")).length, 1);
        assert.ok(!fs.readFileSync(path.join(d2, "TASKS.md"), "utf8").includes("**X**"));
        assert.equal(fs.readFileSync(done2, "utf8").split("\n").filter((l) => l === "- [x] **X** — 2026-10-01").length, 1);
        const twin = trimChronicle(`## Заметки Джарвиса\n\n### Действующие решения\n\n### Сейчас\n\n### Хроника\n\n${[L("01", pad("та же")), L("01", pad("та же")), ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((i) => L("05", pad(`n${i}`)))].join("\n")}\n`, "p");
        assert.equal(twin.moved.filter((x) => x === L("01", pad("та же"))).length, 2);
      });
      // 2: абзац и подзаголовок после пустой строки — часть записи
      const ENTRY = "- 2026-11-01 [вывод] Запись\n\nАбзац записи.\n\n### Подзаголовок записи";
      const laid = layoutNotes(`## Заметки Джарвиса\n\n${ENTRY}\n- 2026-11-02 [вывод] Другая\n`);
      const longChron = `## Заметки Джарвиса\n\n### Действующие решения\n\n### Сейчас\n\n### Хроника\n\n${ENTRY}\n${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((i) => L("05", pad(`n${i}`))).join("\n")}\n`;
      const cut2 = trimChronicle(longChron, "p");
      ok("запись — строка с датой и всё до следующей строки с датой: при раскладке абзац и подзаголовок после пустой строки едут вместе с ней, при обрезке уходят в архив одной записью", () => {
        assert.ok(laid.includes(`### Хроника\n\n${ENTRY}\n- 2026-11-02 [вывод] Другая`), laid);
        assert.equal(cut2.moved[0], ENTRY);
        assert.ok(!cut2.notes.includes("Абзац записи") && !cut2.notes.includes("Подзаголовок записи"));
      });
      // 3: откат побайтно при CRLF, копия не обрезается строкой «## Слово — ДАТА», страница с заголовком слоя руками получает копию
      const d3 = mk();
      dirs.push(d3);
      const crlf = `${AUTO.replace(/\n/g, "\r\n")}## Заметки Джарвиса\r\n\r\n- 2026-11-01 [решение] A\r\n## Слово — 2026-11-02\r\n## x — 2026-11-02 · 5 знаков\r\n- 2026-11-03 [вывод] После\r\n`;
      fs.writeFileSync(path.join(d3, "projects", "c.md"), crlf);
      const handFirst = `${AUTO}## Заметки Джарвиса\n\n- 2026-11-01 [вывод] Вне слоёв\n\n### Сейчас\n\n- x\n`;
      fs.writeFileSync(path.join(d3, "projects", "h.md"), handFirst);
      tidyMemory(d3, now);
      const copies3 = beforeLayersCopies(d3);
      restoreNotes(d3, ["c", "h"], now);
      ok("откат: страница с CRLF возвращается байт в байт; строки, похожие на заголовок копии, копию не обрезают; страница с заголовком слоя, поставленным руками, получает копию «как было» перед первой раскладкой", () => {
        assert.equal(copies3.get("c"), crlf.slice(crlf.indexOf("<!-- /jarvis:auto -->") + 21));
        assert.equal(fs.readFileSync(path.join(d3, "projects", "c.md"), "utf8"), crlf);
        assert.equal(fs.readFileSync(path.join(d3, "projects", "h.md"), "utf8"), handFirst);
        assert.deepEqual([...restoredPages(d3)].sort(), ["c", "h"]);
      });
      ok("перенесённые решения — по дате, свежие сверху, текст прежний", () => {
        const n = layoutNotes("## Заметки Джарвиса\n\n- 2026-11-01 [решение] Старое\n- 2026-11-05 [решение] Новое\n- 2026-11-03 [решение] Среднее\n");
        assert.ok(n.includes("### Действующие решения\n\n- 2026-11-05 [решение] Новое\n- 2026-11-03 [решение] Среднее\n- 2026-11-01 [решение] Старое\n"));
      });
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
    for (const r of [...c.runs.values(), ...c2.runs.values()]) r.stop();
    fs.rmSync(mem, { recursive: true, force: true });
  }

  // ---------- Разбор «От тебя»: отметки владельца по пунктам «Жду» ----------
  // 25.11 в «Жду» 52 пункта, владелец их не отмечал: не знал, что произойдёт, и берёг токены. Отметка без слов решается
  // кодом, со словами — уходит Джарвису одним сообщением. Проверки — во временной папке памяти на выдуманных задачах.
  {
    const mem = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-review-"));
    const file = path.join(mem, "TASKS.md");
    // по форме настоящего списка: вложенное «— [[…]], с дата» в жирном, проект в другом регистре, срок, пункт без проекта
    const W = [
      "- [ ] **Imagegen: проверить сборку — [[imagegen_cli]], с 2026-11-20** — [[imagegen_cli]], с 2026-11-21",
      "- [ ] **Перезапустить ядро и проверить кнопку деплоя** — [[Jarvis]], с 2026-11-22",
      "- [ ] **Лаборатория: фото датчика** — [[demo_LAB]], с 2026-11-23",
      "- [ ] **Ответить заказчику про аванс** — [[orion]], срок 2026-11-30, с 2026-11-23",
      "- [ ] **Назвать сайты с подпиской** — с 2026-11-24",
      "- [ ] **Решить про слияние веток** — [[jarvis]], с 2026-11-24",
    ];
    const TASKS = ["# Задачи", "", "## В работе", "", "- [ ] **Собрать бриф** — [[orion]], с 2026-11-01", "", "## Жду", "", ...W, "", "## Сделано", "", "- [x] **Старое** — [[acme]], 2026-11-20", ""].join("\n");
    const text = (line: string) => line.replace(/^- \[ \] /, "");
    const code = (f: () => unknown) => {
      try {
        f();
        return 0;
      } catch (e) {
        return (e as { code?: number }).code;
      }
    };

    ok("задачи: «снять» — закрытая строка с пометкой «не актуально» перед датой; уборка архивирует её наравне с «сделано»", () => {
      const { md, title } = dropIn(TASKS, "фото датчика", "2026-11-25");
      assert.equal(title, "Лаборатория: фото датчика");
      assert.ok(md.includes("## Сделано\n\n- [x] **Лаборатория: фото датчика** — [[demo_LAB]], не актуально, 2026-11-25\n- [x] **Старое**"));
      const t = taskLines(md).find((x) => x.title === "Лаборатория: фото датчика")!;
      assert.deepEqual([t.done, t.dropped], [true, true]);
      assert.equal(taskLines(completeIn(TASKS, "фото датчика", "2026-11-25").md).find((x) => x.title === "Лаборатория: фото датчика")!.dropped, false);
      assert.deepEqual(pruneDone(md, new Date(2026, 11, 10)).removed, ["- [x] **Лаборатория: фото датчика** — [[demo_LAB]], не актуально, 2026-11-25", "- [x] **Старое** — [[acme]], 2026-11-20"]);
    });
    ok("задачи: «заменить текст» меняет только название — проект, срок и дата остаются; строка без жирного получает его", () => {
      const r = replaceIn(TASKS, "аванс", "Ответить заказчику: аванс 30 %, **срок** пятница");
      assert.deepEqual([r.before, r.after], ["Ответить заказчику про аванс", "Ответить заказчику: аванс 30 %, срок пятница"]);
      assert.ok(r.md.includes("- [ ] **Ответить заказчику: аванс 30 %, срок пятница** — [[orion]], срок 2026-11-30, с 2026-11-23 <!--jarvis:"));
      assert.equal(r.md.split("\n").length, TASKS.split("\n").length);
      const plain = replaceIn("## Жду\n\n- [ ] Позвонить — [[acme]], с 2026-11-20\n", "позвонить", "Позвонить в банк");
      assert.equal(plain.md.replace(/ <!--jarvis:[a-f0-9]{24}-->/, ""), "## Жду\n\n- [ ] **Позвонить в банк** — [[acme]], с 2026-11-20\n");
      assert.throws(() => replaceIn(TASKS, "аванс", "  "), /Пустой новый текст/);
    });
    ok("задачи: фрагмент, который подходит к нескольким задачам, — отказ со списком; точное название закрывает именно её", () => {
      assert.throws(() => dropIn(TASKS, "проверить", "2026-11-25"), /«проверить» подходит к 2 открытым задачам: «Imagegen: проверить сборку»; «Перезапустить ядро и проверить кнопку деплоя»\. Уточни фрагмент\./);
      assert.throws(() => replaceIn(TASKS, "ветк", "x"), /не найдена/);
      assert.equal(completeIn(TASKS, "Решить про слияние веток", "2026-11-25").title, "Решить про слияние веток");
      // весь текст строки — тоже точное совпадение, даже если его кусок есть в другой задаче
      assert.equal(completeIn(TASKS, text(W[0]!), "2026-11-25").title, "Imagegen: проверить сборку");
    });
    ok("разбор: куда идёт пункт — отметка без слов кодом, слова Джарвису, «не сделано» без слов и пустые слова остаются", () => {
      assert.deepEqual(
        [bucketOf("done", ""), bucketOf("drop", undefined), bucketOf("todo", ""), bucketOf(undefined, ""), bucketOf("todo", "  "), bucketOf("todo", "нужно к пятнице"), bucketOf("done", "но проверь"), bucketOf(undefined, "это дубль")],
        ["close", "close", "keep", "keep", "keep", "jarvis", "jarvis", "jarvis"],
      );
      assert.deepEqual(countBuckets([{ text: "a", verdict: "done" }, { text: "b", verdict: "todo" }, { text: "c", note: "x" }, { text: "d" }]), { close: 1, jarvis: 1, keep: 2 });
    });
    ok("разбор: тело запроса проверяется до файла — пусто, повтор, чужая отметка, длинные слова — отказ 400", () => {
      const c400 = (b: unknown) => {
        try {
          checkReview(b);
          return 0;
        } catch (e) {
          return (e as { code?: number }).code;
        }
      };
      assert.deepEqual([c400({}), c400({ items: [] }), c400({ items: [{ text: "a" }, { text: "a" }] }), c400({ items: [{ text: "a", verdict: "maybe" }] }), c400({ items: [{ text: "a", note: "x".repeat(REVIEW_NOTE + 1) }] }), c400({ items: [{ text: "" }] }), c400({ items: Array.from({ length: REVIEW_MAX + 1 }, (_, i) => ({ text: `t${i}` })) })], [400, 400, 400, 400, 400, 400, 400]);
      assert.deepEqual(checkReview({ items: [{ text: "a", verdict: "done", note: "  слова  ", extra: 1 }] }), [{ text: "a", verdict: "done", note: "слова" }]);
    });
    ok("разбор: закрытие пачкой и отмена возвращают файл к прежнему виду, соседние пункты встают на свои места", () => {
      const r = closeMany(TASKS, [{ text: text(W[0]!), verdict: "done" }, { text: text(W[1]!), verdict: "drop" }, { text: text(W[4]!), verdict: "done" }, { text: "нет такой", verdict: "done" }], "2026-11-25");
      assert.deepEqual(r.closed.map((c) => [c.title, c.verdict]), [["Imagegen: проверить сборку", "done"], ["Перезапустить ядро и проверить кнопку деплоя", "drop"], ["Назвать сайты с подпиской", "done"]]);
      assert.deepEqual(r.missing, ["нет такой"]);
      assert.equal(taskLines(r.md).filter((t) => !t.done && t.section === "Жду").length, 3);
      assert.ok(r.md.includes("- [x] **Перезапустить ядро и проверить кнопку деплоя** — [[Jarvis]], не актуально, 2026-11-25"));
      assert.equal(restoreIn(r.md, r.closed).md, TASKS);
      // пункт «В работе» с тем же текстом разбор не трогает: только «Жду»
      assert.deepEqual(closeMany(TASKS, [{ text: "**Собрать бриф** — [[orion]], с 2026-11-01", verdict: "done" }]).closed, []);
      // закрытую строку успели изменить — пункт не возвращается, а называется
      assert.ok(r.md.includes("- [x] **Назвать сайты с подпиской**, 2026-11-25\n"), "пункт без проекта закрывается без «—,»");
      const changed = r.md.replace("**Назвать сайты с подпиской**,", "**Назвать сайты**,");
      assert.deepEqual(restoreIn(changed, r.closed).missing, ["Назвать сайты с подпиской"]);
    });

    ok("разбор в панели: группы по проекту без учёта регистра, «Без проекта» последней, старые сверху; хвост строки и возраст", () => {
      const lines = taskLines(TASKS).filter((t) => !t.done && t.section === "Жду");
      const g = rv.groupTasks(lines, (k) => (k === "jarvis" ? "Jarvis" : null));
      assert.deepEqual(g.map((x) => [x.label, x.items.length]), [["Jarvis", 2], ["demo_LAB", 1], ["imagegen_cli", 1], ["orion", 1], ["Без проекта", 1]]);
      assert.deepEqual(g[0]!.items.map((t) => t.since), ["2026-11-22", "2026-11-24"]);
      assert.equal(rv.restOf({ text: "**Позвонить** — уточнить адрес, [[acme]], срок 2026-11-30, с 2026-11-20" }), "уточнить адрес");
      assert.equal(rv.restOf(lines[1]!), "");
      assert.deepEqual([rv.waitedDays("2026-11-22", new Date(2026, 10, 25, 23, 50)), rv.waitedDays("2026-11-25", new Date(2026, 10, 25, 0, 5)), rv.waitedDays(null)], [3, 0, null]);
    });
    ok("разбор в панели: черновик — отметка второй раз снимается, «остальные» не перебивают поставленное, итог считает то же правило, что ядро", () => {
      const lines = taskLines(TASKS).filter((t) => !t.done && t.section === "Жду");
      const [a, b, c2, d] = lines.map((t) => t.text);
      let dr = rv.toggleVerdict(rv.emptyReview(), a!, "todo");
      dr = rv.markRest(dr, [a!, b!, c2!], "done");
      assert.deepEqual(dr.verdict, { [a!]: "todo", [b!]: "done", [c2!]: "done" });
      dr = rv.toggleVerdict(dr, c2!, "done");
      dr = rv.setNote(rv.setNote(dr, d!, "дубль"), a!, "к пятнице");
      assert.deepEqual(rv.tally(dr, lines), { close: 1, jarvis: 2, keep: 3, marked: 3, total: 6 });
      const entries = rv.reviewEntries(dr, lines);
      assert.deepEqual(countBuckets(entries), { close: 1, jarvis: 2, keep: 0 });
      assert.deepEqual(checkReview({ items: entries }), entries);
      // запись в браузере: битая — пустой черновик; чужая отметка выброшена; отметки к пунктам вне списка не стираются
      assert.deepEqual(rv.readReview("{"), rv.emptyReview());
      const back = rv.readReview(JSON.stringify({ verdict: { ...dr.verdict, "пункт, которого нет": "done", x: "закрыть" }, note: dr.note }));
      assert.deepEqual(back.verdict, { [a!]: "todo", [b!]: "done", "пункт, которого нет": "done" });
      assert.ok(rv.reviewEmpty(rv.dropSent(back, [a!, b!, d!, "пункт, которого нет"])));
      // Две одинаковые старые строки неразличимы. Ядро не угадывает, какую закрыл владелец.
      const twin = [...lines, lines[0]!];
      const one = rv.reviewEntries(rv.toggleVerdict(rv.emptyReview(), a!, "done"), twin);
      assert.deepEqual(one, [{ text: a!, verdict: "done" }]);
      assert.deepEqual(checkReview({ items: one }), one);
      assert.equal(rv.uniqueItems(twin).length, lines.length);
      const doubled = TASKS.replace(W[0]!, `${W[0]!}\n${W[0]!}`);
      const closedOne = closeMany(doubled, one.map((e) => ({ text: e.text, verdict: "done" as const })), "2026-11-25");
      assert.deepEqual([closedOne.closed.length, taskLines(closedOne.md).filter((t) => !t.done && t.text === a).length], [0, 2]);
      assert.deepEqual(closedOne.missing, [a]);
    });
    ok("сохранённый разбор в панели: пункт закрытого помощника считается за Джарвисом; «Поправить» кладёт отметки, слова и выбор обратно в черновик", () => {
      const leads = [{ id: "jarvis", name: "Джарвис" }, { id: "fri", name: "Пятница" }];
      const held = [{ saved: { lead: "jarvis" } }, { saved: { lead: "fri" } }, { saved: { lead: "gone" } }, {}];
      assert.deepEqual([rv.savedForLead(held, "jarvis", leads).length, rv.savedForLead(held, "fri", leads).length, rv.savedForLead(held, "jarvis", []).length], [2, 1, 3]);
      const qs = normalizeQuestions([{ text: "Как вход?", kind: "single", options: [{ label: "работает" }, { label: "падает" }] }]);
      const back = rv.restoreSaved(rv.toggleVerdict(rv.emptyReview(), "a", "drop"), [{ text: "a", verdict: "done", note: "проверил" }, { text: "b", answers: [{ q: qs[0]!.id, picked: [qs[0]!.options[1]!.id] }] }], [{ text: "a" }, { text: "b", ask: qs }]);
      assert.deepEqual([back.verdict, back.note], [{ a: "done" }, { a: "проверил" }]);
      assert.deepEqual(rv.answersOf(back, { text: "b", ask: qs }), [{ q: qs[0]!.id, picked: [qs[0]!.options[1]!.id] }]);
    });

    fs.writeFileSync(file, TASKS);
    const { sessions, q } = multiSdk();
    const emitted: string[] = [];
    const c = new Control({
      emit: (type) => void emitted.push(type), projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings(), query: q, persist: false, reportGapMs: 0, agentDir: mem,
    });
    tidiedToday(c);
    const quiet = c.reviewTasks({
      items: [
        { text: text(W[0]!), verdict: "done" },
        { text: text(W[2]!), verdict: "drop", note: "   " },
        { text: text(W[3]!), verdict: "todo" },
        { text: text(W[5]!) },
        { text: "**Пункт, который Джарвис уже переписал** — с 2026-11-20", verdict: "done" },
      ],
    });
    await tick();
    ok("разбор без слов: ядро закрывает само, модель не зовётся, изменённый пункт не тронут и назван", () => {
      assert.equal(sessions.length, 0, "ни одного запуска модели");
      assert.deepEqual(quiet.closed, [{ title: "Imagegen: проверить сборку", verdict: "done" }, { title: "Лаборатория: фото датчика", verdict: "drop" }]);
      assert.deepEqual([quiet.sent, quiet.kept, quiet.missing], [0, 2, ["Пункт, который Джарвис уже переписал — с 2026-11-20"]]);
      assert.ok(quiet.id);
      const md = fs.readFileSync(file, "utf8");
      // дата внутри названия остаётся, уходит последняя «с дата»
      assert.match(md, /- \[x\] \*\*Imagegen: проверить сборку — \[\[imagegen_cli\]\], с 2026-11-20\*\* — \[\[imagegen_cli\]\], \d{4}-\d\d-\d\d\n/);
      assert.equal(taskLines(TASKS).find((t) => t.title === "Imagegen: проверить сборку")!.since, "2026-11-21");
      assert.match(md, /- \[x\] \*\*Лаборатория: фото датчика\*\* — \[\[demo_LAB\]\], не актуально, \d{4}-\d\d-\d\d\n/);
      assert.ok(md.includes(W[3]!) && md.includes(W[5]!));
      assert.ok(emitted.includes("tasks"));
    });
    ok("разбор: отмена возвращает файл к прежнему виду; второй раз — 409; Джарвису сказать нечего — он ничего не знал", () => {
      const u = c.undoReview(quiet.id!);
      assert.deepEqual(u, { restored: ["Imagegen: проверить сборку", "Лаборатория: фото датчика"], missing: [] });
      assert.equal(fs.readFileSync(file, "utf8"), TASKS);
      assert.equal(code(() => c.undoReview(quiet.id!)), 409);
      assert.equal(sessions.length, 0);
    });
    ok("разбор: плохое тело — 400 до записи файла", () => {
      assert.equal(code(() => c.reviewTasks({ items: [{ text: text(W[0]!), verdict: "закрыть" }] })), 400);
      assert.equal(fs.readFileSync(file, "utf8"), TASKS);
    });

    (c as any).turnDepth = 2;
    const mixed = c.reviewTasks({
      items: [
        { text: text(W[0]!), verdict: "done" },
        { text: text(W[1]!), verdict: "done", note: "проверил, но кнопка «Отозвать» не видна" },
        { text: text(W[3]!), verdict: "todo", note: "Нужно к пятнице, напомни мне в среду" },
        { text: text(W[4]!), verdict: "todo" },
        { text: text(W[5]!), note: "Дубль пункта про ядро" },
      ],
    });
    await tick();
    const js = sessions[0]!;
    init(js, "j-review");
    await tick();
    ok("разбор со словами: одно обычное сообщение владельца — пункт дословно, отметка, слова дословно, что ядро закрыло само; «не сделано» без слов не идёт", () => {
      assert.equal(sessions.length, 1);
      assert.deepEqual([mixed.sent, mixed.kept, mixed.closed.length], [3, 1, 1]);
      assert.equal(js.prompts.length, 1);
      const p = js.prompts[0]!;
      assert.match(p, /^Разбор «От тебя» — мои отметки по пунктам раздела «Жду»\. Обработай всё разом и ответь мне коротким итогом/);
      assert.ok(p.includes(`1. ${text(W[1]!)}\n   Отметка: Сделано\n   Мои слова: «проверил, но кнопка «Отозвать» не видна»`));
      assert.ok(p.includes(`2. ${text(W[3]!)}\n   Отметка: Не сделано, ещё нужно\n   Мои слова: «Нужно к пятнице, напомни мне в среду»`));
      assert.ok(p.includes(`3. ${text(W[5]!)}\n   Отметка: без отметки\n   Мои слова: «Дубль пункта про ядро»`));
      assert.ok(!p.includes("Назвать сайты"), "«не сделано» без слов в сообщение не идёт");
      assert.ok(p.includes("Ядро уже закрыло само (отметка без слов) — 1: сделано: «Imagegen: проверить сборку». Эти пункты не трогай."));
      const user = c.jarvis().items.findLast((x) => x.k === "user") as any;
      assert.equal(user.text, "Разбор «От тебя» · Джарвису пунктов: 3 · закрыто ядром: 1");
      assert.equal((c as any).turnDepth, 0, "автоцепочка обнулена, как у любой реплики владельца");
      // пункты со словами ядро не закрывает: их обработает Джарвис
      const open = taskLines(fs.readFileSync(file, "utf8")).filter((t) => !t.done && t.section === "Жду").map((t) => t.text);
      assert.deepEqual(open, [W[1], W[2], W[3], W[4], W[5]].map((l) => text(l!)));
    });
    ok("разбор: отмена после сообщения Джарвису — пункты снова открыты, Джарвису строка со следующим сообщением", () => {
      c.undoReview(mixed.id!);
      assert.equal(fs.readFileSync(file, "utf8"), TASKS);
      assert.ok(c.jarvis().carry.some((s) => s === "Владелец отменил закрытия своего разбора «От тебя»: снова открыты в «Жду» — «Imagegen: проверить сборку»."));
    });
    // 3.12 владелец: после «Отправить» вкладка «От тебя» выглядела так, будто ничего не произошло
    const sentNow = () => listTasks(file).filter((t) => t.sent).map((t) => [t.text, t.sent!.lead, !!t.sent!.cut]);
    const SENT3 = [W[1], W[3], W[5]].map((l) => [text(l!), "jarvis", false]);
    ok("след отправки: пункты со словами помечены «ушло Джарвису» до конца его хода; «не сделано» без слов и закрытое — без пометки; в панели они не неразобранные", () => {
      assert.deepEqual(sentNow(), SENT3);
      const leads = [{ id: "jarvis", name: "Джарвис" }];
      const ls = listTasks(file).filter((t) => !t.done && t.section === "Жду");
      assert.deepEqual(ls.filter((t) => rv.sentLead(t, leads)).length, 3);
      // в файле — только текст, ведущий и время: слов владельца там нет
      assert.ok(!fs.readFileSync(sentPath(file), "utf8").includes("Отозвать"));
    });
    const marksBeforeTurn = readSent(file).length;

    // ---------- «Сохранить»: разбор едет со следующим сообщением владельца ----------
    await endTurn(js);
    ok("след отправки: ход ведущего кончился — пометки сняты, пункты снова обычные; файл пометок убран", () => {
      assert.deepEqual([marksBeforeTurn, sentNow().length, fs.existsSync(sentPath(file))], [3, 0, false]);
    });
    c.jarvis().carry.length = 0;
    const promptsBefore = js.prompts.length;
    const kept1 = c.saveReview({
      items: [
        { text: text(W[0]!), verdict: "done" },
        { text: text(W[1]!), verdict: "done", note: "кнопку «Отозвать» не вижу" },
        { text: text(W[3]!), note: "к пятнице" },
      ],
    });
    await tick();
    ok("сохранение разбора: пункт без слов ядро закрыло сразу, пункты со словами легли в файл, ход не начат", () => {
      assert.deepEqual([sessions.length, js.prompts.length], [1, promptsBefore], "ни одного хода модели");
      assert.deepEqual([kept1.closed.length, kept1.sent, kept1.saved], [1, 0, [{ id: "jarvis", name: "Джарвис", count: 2 }]]);
      // файл рядом с задачами — переживает перезапуск ядра; список задач несёт отметку к пункту
      const back = listTasks(file).find((t) => t.text === text(W[1]!))!;
      assert.deepEqual(back.saved, { lead: "jarvis", verdict: "done", note: "кнопку «Отозвать» не вижу" });
      assert.equal(listTasks(file).filter((t) => t.saved).length, 2);
    });
    // повторное сохранение сливается по тексту: новый пункт добавлен, прежние на месте; значение хранилища в словах закрыто
    setVaultSecrets(["sk-saved-review-0123456789"]);
    c.saveReview({ items: [{ text: text(W[5]!), note: "дубль, ключ sk-saved-review-0123456789" }] });
    setVaultSecrets([]);
    ok("сохранённый разбор: значение хранилища в словах владельца не попадает в файл agent/", () => {
      const raw = fs.readFileSync(path.join(mem, "TASKS-saved.json"), "utf8");
      assert.ok(!raw.includes("sk-saved-review") && raw.includes("дубль, ключ [ключ]"));
    });
    const refused = code(() => c.ownerSend("nobody", "привет"));
    c.sendJarvis("письмо от ведущего: разбери");
    await tick();
    ok("сохранённый разбор: отказ отправки его не трогает; сообщения ядра через sendLead (письма, ответы на опрос, кнопки действий) его не подхватывают", () => {
      assert.equal(refused, 404);
      assert.equal(listTasks(file).filter((t) => t.saved).length, 3);
      assert.ok(!js.prompts.at(-1)!.includes("Разбор «От тебя»"));
    });
    await endTurn(js);
    c.ownerSend("jarvis", "Проверь ещё деплой клуба");
    await tick();
    ok("сообщение владельца уходит одним ходом с блоком разбора: его текст, за чертой — пункты и что ядро закрыло; сохранённое очищено", () => {
      assert.equal(js.prompts.length, promptsBefore + 2);
      const p = js.prompts.at(-1)!;
      assert.match(p, /Проверь ещё деплой клуба\n\n---\n\nРазбор «От тебя» — мои отметки по пунктам раздела «Жду»/);
      assert.ok(p.includes(`1. ${text(W[1]!)}\n   Отметка: Сделано\n   Мои слова: «кнопку «Отозвать» не вижу»`));
      assert.ok(p.includes(`3. ${text(W[5]!)}\n   Отметка: без отметки\n   Мои слова: «дубль, ключ [ключ]»`));
      assert.ok(p.includes("Ядро уже закрыло само (отметка без слов) — 1: сделано: «Imagegen: проверить сборку»."));
      const user = c.jarvis().items.findLast((x) => x.k === "user") as any;
      assert.equal(user.text, "Проверь ещё деплой клуба\n\n+ Разбор «От тебя» · пунктов: 3 · закрыто ядром: 1");
      assert.ok(!fs.existsSync(path.join(mem, "TASKS-saved.json")));
      assert.equal(listTasks(file).filter((t) => t.saved).length, 0);
    });
    ok("след отправки: сохранённое ушло с сообщением владельца — у пунктов пометка «ушло Джарвису» вместо «сохранено»", () => assert.deepEqual(sentNow(), SENT3));
    await endTurn(js);
    c.ownerSend("jarvis", "просто вопрос");
    await tick();
    ok("без сохранённого сообщение владельца уходит как было", () => assert.ok(js.prompts.at(-1)!.endsWith("просто вопрос") && !js.prompts.at(-1)!.includes("Разбор")));
    await endTurn(js);
    // отмена закрытия из сохранённого разбора, который ещё не ушёл: ведущему строки нет — он о закрытии не знал
    fs.writeFileSync(file, TASKS);
    const s2 = c.saveReview({ items: [{ text: text(W[0]!), verdict: "done" }, { text: text(W[3]!), note: "к пятнице" }] });
    c.undoReview(s2.id!);
    const dropped = c.dropSaved({ texts: [text(W[3]!)] });
    ok("сохранённый разбор: отмена закрытия убирает его из хвоста без строки ведущему; «Поправить» возвращает пункт в черновик и чистит файл", () => {
      assert.ok(!c.jarvis().carry.some((s) => s.includes("отменил закрытия")));
      assert.deepEqual(dropped.items.map((i) => [i.text, i.note]), [[text(W[3]!), "к пятнице"]]);
      assert.ok(!fs.existsSync(path.join(mem, "TASKS-saved.json")));
      assert.equal(code(() => c.dropSaved({ texts: "всё" })), 400);
    });
    // «Отправить сейчас» забирает сохранённое в ту же отправку: об одном пункте не уходят две версии
    c.saveReview({ items: [{ text: text(W[3]!), note: "к пятнице" }, { text: text(W[5]!), note: "старое слово" }] });
    const nowSent = c.reviewTasks({ items: [{ text: text(W[5]!), note: "новое слово" }] });
    await tick();
    ok("«Отправить сейчас» при сохранённом: один ход, сохранённые пункты в нём, пункт из отправки — своей версией; файл очищен", () => {
      const p = js.prompts.at(-1)!;
      assert.equal(nowSent.sent, 2);
      assert.ok(p.startsWith("Разбор «От тебя»") && p.includes("«к пятнице»") && p.includes("«новое слово»") && !p.includes("старое слово"));
      assert.ok(!fs.existsSync(path.join(mem, "TASKS-saved.json")));
    });
    await endTurn(js);
    const emptyBare = code(() => c.reviewTasks({ items: [] }));
    c.saveReview({ items: [{ text: text(W[3]!), note: "только сохранённое" }] });
    const onlySaved = c.reviewTasks({ items: [] });
    await tick();
    ok("«Отправить сейчас» с пустым черновиком: без сохранённого — 400, с сохранённым — уходит оно", () => {
      assert.equal(emptyBare, 400);
      assert.equal(onlySaved.sent, 1);
      assert.ok(js.prompts.at(-1)!.includes("«только сохранённое»"));
    });
    await endTurn(js);
    fs.writeFileSync(file, TASKS);

    // След отправки: когда пометка снимается и когда остаётся — в обе стороны
    const mark = (l: string, lead = "jarvis") => markSent(file, [{ text: text(l), lead, at: Date.now() - 1000 }]);
    mark(W[3]!);
    c.saveReview({ items: [{ text: text(W[3]!), note: "переделал" }] });
    ok("след отправки: пункт, сохранённый заново, — «сохранено», а не «ушло»", () => {
      const t = listTasks(file).find((x) => x.text === text(W[3]!))!;
      assert.deepEqual([!!t.saved, t.sent, readSent(file).length], [true, undefined, 0]);
    });
    c.dropSaved({});
    mark(W[3]!);
    mark(W[1]!, "fri");
    settleSent(file, "jarvis", true);
    ok("след отправки: оборванный ход оставляет пометку с cut — в панели пункт снова на владельце; ход другого ведущего чужие пометки не трогает", () => {
      const leads = [{ id: "jarvis", name: "Джарвис" }, { id: "fri", name: "Пятница" }];
      const ls = listTasks(file);
      const w3 = ls.find((x) => x.text === text(W[3]!))!;
      const w1 = ls.find((x) => x.text === text(W[1]!))!;
      assert.deepEqual([w3.sent?.cut, rv.sentLead(w3, leads), rv.sentLead(w1, leads)?.id], [true, null, "fri"]);
      // обычный конец хода оборванную пометку не снимает: пункт не разобран, пока его не тронут
      assert.equal(settleSent(file, "jarvis", false), false);
    });
    markSent(file, [], [], ["jarvis"]);
    ok("след отправки: пометка закрытого ведущего выбрасывается; в панели незнакомый ведущий и сохранённый пункт — без пометки", () => {
      assert.deepEqual(readSent(file).map((m) => m.lead), ["jarvis"]);
      assert.equal(rv.sentLead({ sent: { lead: "gone", at: 1 } }, [{ id: "jarvis", name: "Джарвис" }]), null);
      assert.equal(rv.sentLead({ sent: { lead: "jarvis", at: 1 }, saved: { lead: "jarvis" } }, []), null);
    });
    mark(W[5]!);
    c.restoreAll([]);
    ok("след отправки: после перезапуска ядра ждавшая пометка — оборванная, а не «ждёт» вечно", () => assert.equal(listTasks(file).find((x) => x.text === text(W[5]!))!.sent?.cut, true));
    mark(W[1]!);
    setAsk(file, text(W[1]!), normalizeQuestions([{ text: "Как?", kind: "single", options: [{ label: "да" }, { label: "нет" }] }]));
    mark(W[2]!);
    fs.writeFileSync(file, replaceIn(fs.readFileSync(file, "utf8"), "фото датчика", "Лаборатория: фото датчика к пятнице").md);
    ok("след отправки: ведущий обновил варианты или переписал пункт — пометки нет", () => {
      const ls = listTasks(file);
      assert.equal(ls.find((x) => x.text === text(W[1]!))!.sent, undefined);
      assert.ok(!ls.some((x) => x.sent && x.text.includes("фото датчика")));
    });
    setAsk(file, text(W[1]!), null);
    fs.writeFileSync(file, `${TASKS}\n## Жду\n\n- [ ] **Проверить клуб** — от «Пятница», с 2026-12-01\n`);
    markSent(file, [{ text: "**Проверить клуб** — от «Пятница», с 2026-12-01", lead: "fri", at: 1 }]);
    renameAuthor(file, "Пятница", "Среда");
    ok("след отправки: переименование помощника — не разбор, пометка едет на новый текст", () => assert.ok(readSent(file).some((m) => m.text === "**Проверить клуб** — от «Среда», с 2026-12-01")));
    fs.rmSync(sentPath(file), { force: true });
    fs.writeFileSync(file, TASKS);

    const tool = (args: Record<string, unknown>) => (c as any).jarvisServer(() => c.jarvis(), false).instance._registeredTools.tasks.handler(args, {}).then((r: any) => r.content[0].text as string);
    const dropSaid = await tool({ action: "drop", text: "фото датчика" });
    const replaceSaid = await tool({ action: "replace", text: "аванс", to: "Ответить заказчику: аванс 30 %" });
    const vague = await tool({ action: "done", text: "проверить" });
    const noTo = await tool({ action: "replace", text: "аванс" });
    const listed = await tool({ action: "list" });
    ok("инструмент tasks: drop и replace называют задетую задачу, неоднозначный фрагмент — отказ со списком, файл не тронут", () => {
      assert.equal(dropSaid, "Задача «Лаборатория: фото датчика» снята как неактуальная.");
      assert.equal(replaceSaid, "Задача «Ответить заказчику про аванс» теперь называется «Ответить заказчику: аванс 30 %».");
      assert.match(vague, /подходит к 2 открытым задачам/);
      assert.equal(noTo, "Для replace нужен новый текст в to.");
      const md = fs.readFileSync(file, "utf8");
      assert.match(md, /\*\*Лаборатория: фото датчика\*\* — \[\[demo_LAB\]\], не актуально, \d{4}-\d\d-\d\d/);
      assert.ok(md.includes("- [ ] **Ответить заказчику: аванс 30 %** — [[orion]], срок 2026-11-30, с 2026-11-23"));
      assert.ok(md.includes(W[0]!) && md.includes(W[1]!));
      assert.match(listed, /- \[Жду\] Ответить заказчику: аванс 30 % \[\[orion\]\], с 2026-11-23, срок 2026-11-30/);
    });
    // Без папки памяти (так идут остальные проверки) разбор и инструмент задачи не трогают
    const bare = new Control({ emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(), query: multiSdk().q, persist: false, reportGapMs: 0 });
    ok("разбор без папки памяти — 503, файл не ищется", () => assert.equal(code(() => bare.reviewTasks({ items: [{ text: "a", verdict: "done" }] })), 503));
    for (const r of c.runs.values()) r.stop();
    fs.rmSync(mem, { recursive: true, force: true });
  }

  // ---------- Разбор «От тебя»: варианты ответа у пункта «Жду» ----------
  // 25.11 владелец: «варианты ответа стандартизированы… было бы круто, если бы они подстраивались под сам вопрос». Варианты
  // пишет Джарвис инструментом tasks, лежат рядом с TASKS.md (TASKS-ask.json) по тексту строки; выбранный вариант уходит
  // Джарвису в сообщении разбора, пункт ядро само не закрывает. Проверки — во временной папке на выдуманных задачах.
  {
    const mem = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-review-ask-"));
    const file = path.join(mem, "TASKS.md");
    const W = [
      "- [ ] **Проверить вход на сайте после деплоя** — [[orion]], с 2026-11-22",
      "- [ ] **Перезапустить ядро** — [[Jarvis]], с 2026-11-23",
      "- [ ] **Ответить про аванс** — [[acme]], с 2026-11-24",
    ];
    const TASKS = ["# Задачи", "", "## В работе", "", "- [ ] **Собрать бриф** — [[orion]], с 2026-11-01", "", "## Жду", "", ...W, "", "## Сделано", "", ""].join("\n");
    const text = (line: string) => line.replace(/^- \[ \] /, "");
    const code = (f: () => unknown) => {
      try {
        f();
        return 0;
      } catch (e) {
        return (e as { code?: number }).code;
      }
    };
    const SECRET = "sk-fake-review-ask-0123456789";
    const LOGIN_Q = [
      { text: "Что с входом?", kind: "single" as const, options: [{ label: "Заработало" }, { label: "Падает с ошибкой", detail: "пришли текст ошибки" }, { label: "Другое" }], recommended: 1, recommendedWhy: "деплой прошёл зелёным" },
      { text: "Что проверил?", kind: "multi" as const, options: [{ label: "Телефон" }, { label: "Компьютер" }, { label: `Ключ ${SECRET}` }] },
      { text: "Ещё вопрос 3", kind: "text" as const },
      { text: "Лишний четвёртый", kind: "text" as const },
    ];

    ok("варианты пункта: те же правила, что у листа опроса — не больше трёх вопросов, «Другое» выброшено, «Реши сам» на пункте — отказ", () => {
      const qs = normalizeQuestions(LOGIN_Q, (s) => s, ASK_MAX);
      assert.deepEqual(qs.map((q) => [q.id, q.kind, q.options.map((o) => o.label)]), [["q1", "single", ["Заработало", "Падает с ошибкой"]], ["q2", "multi", ["Телефон", "Компьютер", `Ключ ${SECRET}`]], ["q3", "text", []]]);
      assert.equal(qs[0]!.recommended, "a");
      assert.deepEqual(checkAnswers(qs, [{ q: "q1", picked: ["b"], own: " 500 на /login " }, { q: "q2", picked: [] }]), [{ q: "q1", picked: ["b"], own: "500 на /login" }]);
      assert.equal(code(() => checkAnswers(qs, [{ q: "q1", picked: [], delegated: true }], false)), 400);
      assert.equal(code(() => checkAnswers(qs, [{ q: "q1", picked: ["z"] }])), 400);
      assert.equal(code(() => checkAnswers(qs, [{ q: "q9", picked: [] }])), 400);
      assert.equal(code(() => checkAnswers(qs, [{ q: "q1", picked: ["a", "b"] }])), 400);
      // лист опроса после выноса общей части работает как раньше
      assert.equal(code(() => checkReply(qs, { answers: [] })), 400);
    });
    ok("разбор: выбранный вариант уводит пункт Джарвису даже с «Сделано»; ответы не той формы — 400 до файла", () => {
      assert.deepEqual([bucketOf("done", "", true), bucketOf(undefined, undefined, true), bucketOf("done", "", false)], ["jarvis", "jarvis", "close"]);
      assert.deepEqual(countBuckets([{ text: "a", verdict: "done", answers: [{ q: "q1", picked: ["a"] }] }, { text: "b", verdict: "done" }]), { close: 1, jarvis: 1, keep: 0 });
      for (const answers of ["x", [{ q: 1, picked: [] }], [{ q: "q1", picked: [2] }], [{ q: "q1", picked: [], own: "x".repeat(SURVEY.own + 1) }], [{ q: "q1", picked: [] }, { q: "q2", picked: [] }, { q: "q3", picked: [] }, { q: "q4", picked: [] }]])
        assert.equal(code(() => checkReview({ items: [{ text: "a", answers }] })), 400, JSON.stringify(answers));
    });
    ok("хранение вариантов: рядом с файлом задач, по тексту строки; прикладываются только к открытому пункту «Жду»; уборка снимает осиротевшие", () => {
      fs.writeFileSync(file, TASKS);
      const qs = normalizeQuestions(LOGIN_Q, (s) => s, ASK_MAX);
      setAsk(file, text(W[0]!), qs);
      setAsk(file, "**Собрать бриф** — [[orion]], с 2026-11-01", qs);
      assert.equal(askPath(file), path.join(mem, "TASKS-ask.json"));
      const l = listTasks(file);
      assert.deepEqual(l.filter((t) => t.ask).map((t) => t.title), ["Проверить вход на сайте после деплоя"], "пункт «В работе» с вариантами в файле — без вариантов");
      assert.deepEqual(Object.keys(pruneAsk(file)), ["**Собрать бриф** — [[orion]], с 2026-11-01"]);
      assert.deepEqual(Object.keys(readAsk(file)), [text(W[0]!)]);
      // строку переписали руками — ключ не совпадает, варианты к изменившемуся пункту не прилипают
      fs.writeFileSync(file, TASKS.replace("Проверить вход на сайте", "Проверить оплату на сайте"));
      assert.ok(!listTasks(file).some((t) => t.ask));
      assert.equal(Object.keys(pruneAsk(file)).length, 1);
      assert.deepEqual(readAsk(file), {});
      // битый файл вариантов — пусто, разбор работает как без вариантов
      fs.writeFileSync(askPath(file), "{");
      assert.deepEqual(readAsk(file), {});
      fs.rmSync(askPath(file));
    });

    fs.writeFileSync(file, TASKS);
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings(), query: q, persist: false, reportGapMs: 0, agentDir: mem,
    });
    tidiedToday(c);
    const tool = (args: Record<string, unknown>) => (c as any).jarvisServer(() => c.jarvis(), false).instance._registeredTools.tasks.handler(args, {}).then((r: any) => r.content[0].text as string);
    setVaultSecrets([SECRET]);
    const askSaid = await tool({ action: "ask", text: "вход на сайте", questions: LOGIN_Q });
    setVaultSecrets([]);
    const notWaiting = await tool({ action: "ask", text: "бриф", questions: LOGIN_Q });
    const addWork = await tool({ action: "add", text: "Купить домен", section: "В работе", questions: LOGIN_Q });
    const addSaid = await tool({ action: "add", text: "Проверить почту после переезда", section: "Жду", project: "acme", questions: [{ text: "Письма доходят?", options: [{ label: "Да" }, { label: "Нет" }] }] });
    const listed = await tool({ action: "list" });
    ok("инструмент tasks: ask прикладывает варианты к пункту «Жду», не меняя строки; строки модели замаскированы; не «Жду» — отказ", () => {
      assert.equal(askSaid, "К пункту приложены варианты ответа: 3.");
      assert.equal(fs.readFileSync(file, "utf8").includes(W[0]!), true);
      const stored = readAsk(file)[text(W[0]!)]!;
      assert.equal(stored.length, 3);
      assert.ok(!JSON.stringify(stored).includes(SECRET), "значение хранилища в файл вариантов не попадает");
      assert.match(notWaiting, /не в «Жду»: варианты ответа — только у пунктов «Жду»/);
      assert.match(addWork, /только у пунктов «Жду»/);
      assert.ok(!fs.readFileSync(file, "utf8").includes("Купить домен"), "отказ — до записи");
      assert.match(addSaid, /^Добавлено в «Жду»\. Приложены варианты ответа: 1\.$/);
      const added = listTasks(file).find((t) => t.title === "Проверить почту после переезда")!;
      assert.deepEqual(added.ask!.map((x) => x.text), ["Письма доходят?"]);
      assert.match(listed, /Проверить вход на сайте после деплоя \[\[orion\]\], с 2026-11-22 · варианты: Что с входом\? \/ Что проверил\? \/ Ещё вопрос 3/);
    });

    const answered = {
      items: [
        { text: text(W[0]!), verdict: "done", answers: [{ q: "q1", picked: ["b"], own: "500 на /login" }, { q: "q2", picked: ["a", "b"] }] },
        { text: text(W[1]!), verdict: "done" },
      ],
    };
    ok("разбор: чужой вариант, ответ пункту без вариантов, «Реши сам» — 400 до записи файла", () => {
      const before = fs.readFileSync(file, "utf8");
      assert.equal(code(() => c.reviewTasks({ items: [{ text: text(W[0]!), answers: [{ q: "q1", picked: ["z"] }] }, { text: text(W[1]!), verdict: "done" }] })), 400);
      assert.equal(code(() => c.reviewTasks({ items: [{ text: text(W[1]!), verdict: "done", answers: [{ q: "q1", picked: ["a"] }] }] })), 400);
      assert.equal(code(() => c.reviewTasks({ items: [{ text: text(W[0]!), answers: [{ q: "q1", picked: [], delegated: true }] }] })), 400);
      assert.equal(fs.readFileSync(file, "utf8"), before);
      assert.equal(sessions.length, 0);
    });
    // пункт с вариантами и «Сделано» без выбора закрывается ядром, его варианты уходят из файла и возвращаются отменой
    await tool({ action: "ask", text: "Перезапустить ядро", questions: [{ text: "Кнопка видна?", options: [{ label: "Да" }, { label: "Нет" }] }] });
    const r = c.reviewTasks(answered);
    await tick();
    const js = sessions[0]!;
    init(js, "j-review-ask");
    await tick();
    ok("разбор с вариантами: пункт с выбором уходит Джарвису (не закрыт), текст собирает код — вопрос, «Выбрано», свои слова дословно, неотвеченное", () => {
      assert.deepEqual([r.sent, r.closed.map((x) => x.title)], [1, ["Перезапустить ядро"]]);
      const p = js.prompts[0]!;
      assert.ok(p.includes("«Варианты пункта» — что вышло по пункту"), "строка, как читать варианты");
      assert.ok(
        p.includes(
          `1. ${text(W[0]!)}\n   Отметка: Сделано\n   Варианты пункта:\n   1. Что с входом?\n      Выбрано: Падает с ошибкой\n      Своими словами: «500 на /login»\n   2. Что проверил?\n      Выбрано: Телефон; Компьютер\n   3. Ещё вопрос 3\n      (не ответил)`,
        ),
        p,
      );
      assert.ok(p.includes("Ядро уже закрыло само (отметка без слов) — 1: сделано: «Перезапустить ядро»."));
      const md = fs.readFileSync(file, "utf8");
      assert.ok(md.includes(W[0]!), "пункт с выбранным вариантом ядро не закрывает");
      assert.deepEqual(Object.keys(readAsk(file)).sort(), [text(W[0]!), listTasks(file).find((x) => x.title === "Проверить почту после переезда")!.text].sort(), "варианты закрытого пункта убраны");
    });
    ok("разбор: отмена закрытий возвращает и строку, и её варианты", () => {
      c.undoReview(r.id!);
      assert.deepEqual(readAsk(file)[text(W[1]!)]!.map((x) => x.text), ["Кнопка видна?"]);
    });
    const replaceBare = await tool({ action: "replace", text: "Перезапустить ядро", to: "Перезапустить ядро и проверить кнопку" });
    const replaceNew = await tool({ action: "replace", text: "вход на сайте", to: "Проверить вход и оплату", questions: [{ text: "Оплата прошла?", options: [{ label: "Да" }, { label: "Нет" }] }] });
    const dropSaid = await tool({ action: "drop", text: "почту после переезда" });
    const askBefore = readAsk(file);
    const unask = await tool({ action: "ask", text: "Проверить вход и оплату" });
    ok("инструмент tasks: replace без вариантов снимает прежние и говорит об этом; с вариантами — новые к новой строке; drop и ask без questions убирают", () => {
      assert.match(replaceBare, /Прежние варианты ответа сняты: пункт изменился/);
      assert.match(replaceNew, /теперь называется «Проверить вход и оплату»\. Приложены варианты ответа: 1\.$/);
      assert.ok(!replaceNew.includes("Прежние варианты"));
      assert.match(dropSaid, /снята как неактуальная\.$/);
      const ask = askBefore;
      assert.deepEqual(Object.keys(ask).map((s) => s.replace(/ <!--jarvis:[a-f0-9]{24}-->/, "")), ["**Проверить вход и оплату** — [[orion]], с 2026-11-22"]);
      assert.deepEqual(ask[Object.keys(ask)[0]!]!.map((x) => x.text), ["Оплата прошла?"]);
      assert.equal(unask, "Варианты ответа у пункта сняты.");
      assert.deepEqual(readAsk(file), {});
    });
    await tool({ action: "add", text: "Позвонить", section: "Жду", project: "twina" });
    await tool({ action: "add", text: "Позвонить", section: "Жду", project: "twinb" });
    const twinSaid = await tool({ action: "replace", text: "[[twinb]]", to: "Позвонить — в банк", questions: [{ text: "Дозвонился?", options: [{ label: "Да" }, { label: "Нет" }] }] });
    ok("инструмент tasks: replace при близнеце в «Жду» и « — » в новом названии проходит, варианты ложатся на переписанную строку", () => {
      assert.match(twinSaid, /теперь называется «Позвонить — в банк»\. Приложены варианты ответа: 1\.$/);
      const ask = readAsk(file);
      assert.deepEqual(Object.keys(ask), [listTasks(file).find((x) => x.project === "twinb")!.text]);
      assert.ok(Object.keys(ask)[0]!.startsWith(`**Позвонить — в банк** — [[twinb]], с ${tasksToday()} <!--jarvis:`));
      assert.ok(!listTasks(file).find((x) => x.project === "twina")!.ask);
    });
    ok("разбор в панели: выбор по вариантам — в черновике и в localStorage, сверяется с вопросами пункта, уводит пункт Джарвису", () => {
      const qs = normalizeQuestions(LOGIN_Q, (s) => s, ASK_MAX);
      const t = { text: "**Пункт** — с 2026-11-25", ask: qs };
      const plainItem = { text: "**Без вариантов** — с 2026-11-25" };
      let d = rv.setAsk(rv.emptyReview(), t.text, qs, (s) => sheet.togglePick(qs[0]!, s, "b"));
      d = rv.setAsk(d, t.text, qs, (s) => sheet.setOwn(qs[2]!, s, "  проверил ночью "));
      d = rv.toggleVerdict(d, plainItem.text, "done");
      assert.deepEqual(rv.answersOf(d, t), [{ q: "q1", picked: ["b"] }, { q: "q3", picked: [], own: "проверил ночью" }]);
      assert.deepEqual([rv.fateOf(d, t), rv.fateOf(d, plainItem)], ["jarvis", "close"]);
      assert.deepEqual(rv.tally(d, [t, plainItem]), { close: 1, jarvis: 1, keep: 0, marked: 2, total: 2 });
      const entries = rv.reviewEntries(d, [t, plainItem]);
      assert.deepEqual(entries, [{ text: t.text, answers: [{ q: "q1", picked: ["b"] }, { q: "q3", picked: [], own: "проверил ночью" }] }, { text: plainItem.text, verdict: "done" }]);
      assert.deepEqual(checkReview({ items: entries }), entries);
      // черновик переживает перезагрузку; вариант, которого у вопроса больше нет, выбрасывается при сверке
      const back = rv.readReview(JSON.stringify({ ...d, ask: { [t.text]: { picked: { q1: ["b", "zz"], q9: ["a"] }, own: { q3: "проверил ночью" } } } }));
      assert.deepEqual(rv.answersOf(back, t), [{ q: "q1", picked: ["b"] }, { q: "q3", picked: [], own: "проверил ночью" }]);
      // пункт без вариантов: выбор в черновике ничего не значит
      assert.deepEqual(rv.answersOf(rv.setAsk(rv.emptyReview(), plainItem.text, qs, (s) => ({ ...s, picked: { q1: ["a"] } })), plainItem), []);
      assert.ok(rv.reviewEmpty(rv.dropSent(back, [t.text, plainItem.text])));
      // Джарвис переписал варианты при том же тексте пункта: id те же (q1, b), но выбор не переезжает на чужой вариант
      const saved = rv.readReview(JSON.stringify(d));
      assert.deepEqual(rv.answersOf(saved, t).length, 2, "подпись переживает перезагрузку");
      const rewritten = { ...t, ask: qs.map((q, i) => (i === 0 ? { ...q, options: q.options.map((o, k) => (k === 1 ? { ...o, label: "Вход не нужен" } : o)) } : q)) };
      assert.deepEqual(rv.answersOf(saved, rewritten), []);
      assert.equal(rv.fateOf(saved, rewritten), "keep");
    });
    for (const x of c.runs.values()) x.stop();
    fs.rmSync(mem, { recursive: true, force: true });
  }
}
