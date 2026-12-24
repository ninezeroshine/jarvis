// Запись файлов данных ядра на диск: без изменений — без записи, пачка изменений — одной записью (замер износа SSD 2026-12-06).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HistoryIndex } from "../history.ts";
import { Run } from "../runner.ts";
import { setVaultSecrets } from "../redact.ts";
import { init, makeControl, ok, reply, say, until } from "./kit.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function diskWrites() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-disk-"));
  try {
    // ---------- индекс сессий: отложенная запись ----------
    const file = path.join(tmp, "s1.jsonl");
    const cache = path.join(tmp, "data", "index.json");
    const line = (m: number, text: string) => JSON.stringify({ type: "user", timestamp: new Date(Date.UTC(2026, 11, 6, 10, m)).toISOString(), message: { role: "user", content: text } }) + "\n";
    fs.writeFileSync(file, line(0, "первый промпт"));
    const idx = new HistoryIndex(cache);
    await idx.updateFile(file);
    idx.saveLater(500);
    fs.appendFileSync(file, line(1, "второй промпт"));
    await idx.updateFile(file);
    idx.saveLater(500); // таймер уже стоит: второе изменение уйдёт той же записью
    ok("индекс: изменения не пишутся сразу, ждут отложенной записи", () => assert.equal(fs.existsSync(cache), false));
    await until(() => fs.existsSync(cache));
    const saved = JSON.parse(fs.readFileSync(cache, "utf8")) as { records: { size: number }[] };
    ok("индекс: пачка изменений ушла одной записью с последним состоянием", () => assert.equal(saved.records[0]!.size, fs.statSync(file).size));
    fs.rmSync(cache);
    await wait(600);
    ok("индекс: после записи второй записи по тому же таймеру нет", () => assert.equal(fs.existsSync(cache), false));
    await idx.updateFile(file); // файл не менялся
    idx.saveLater(10);
    await idx.save();
    ok("индекс: без изменений — ни отложенной записи, ни записи при остановке", () => assert.equal(fs.existsSync(cache), false));
    fs.appendFileSync(file, line(2, "третий промпт"));
    await idx.updateFile(file);
    idx.saveLater(10_000);
    await idx.save(); // штатная остановка не ждёт таймера
    ok("индекс: остановка ядра пишет отложенное сразу", () => assert.equal(fs.existsSync(cache), true));
    fs.rmSync(cache);
    await wait(30);
    ok("индекс: запись при остановке снимает отложенную", () => assert.equal(fs.existsSync(cache), false));

    // ---------- журнал запуска: тот же снимок второй раз не пишется ----------
    const runs = path.join(tmp, "runs");
    const run = new Run(
      { kind: "worker", title: "Проверка записи", cwd: tmp, projectId: "doc:x", parentRunId: null, role: null, model: "claude-opus-5-5", effort: "low", mode: "auto", maxTurns: 10, options: {} },
      { query: (() => { throw new Error("модель в проверке не зовётся"); }) as never, emit: () => undefined, onQuota: () => undefined },
    );
    const journal = path.join(runs, `${run.id}.json`);
    run.save(runs);
    ok("журнал запуска: первая запись идёт", () => assert.equal(fs.existsSync(journal), true));
    fs.rmSync(journal);
    run.save(runs);
    run.save(runs);
    ok("журнал запуска: без изменений — без записи", () => assert.equal(fs.existsSync(journal), false));
    run.note("заметка ядра");
    run.save(runs);
    ok("журнал запуска: изменение пишется", () => assert.ok(fs.readFileSync(journal, "utf8").includes("заметка ядра")));

    // Поля вне ленты события не поднимают: их смена обязана дойти до журнала сама
    const rewritten = (change: () => void) => {
      fs.rmSync(journal, { force: true });
      change();
      run.save(runs);
      return fs.existsSync(journal);
    };
    const secret = "vault-value-0123456789";
    run.carry.push(`в carry попал ${secret}`);
    run.save(runs);
    const leaked = fs.readFileSync(journal, "utf8").includes(secret);
    const remasked = rewritten(() => setVaultSecrets([secret]));
    const masked = !fs.readFileSync(journal, "utf8").includes(secret);
    setVaultSecrets([]);
    const fields = [
      rewritten(() => void run.carry.push("строка для следующего хода")),
      rewritten(() => void (run.restartCut = "wait")),
      rewritten(() => void (run.turnCut = { why: "лимит", kind: "quota" } as never)),
      rewritten(() => void run.meter.retry()),
    ];
    ok("журнал запуска: carry, признаки обрыва и счётчики пишутся без события ленты; новый ключ хранилища маскирует журнал заново", () => {
      assert.deepEqual(fields, [true, true, true, true]);
      assert.deepEqual([leaked, remasked, masked], [true, true, true]);
    });

    // ---------- ждущий запуск: часы идут, а журнал не меняется ----------
    const hour = 3600_000;
    const clock = Date.now;
    const quiet = (status: "queued" | "waiting") => {
      (run as unknown as { setStatus(s: string): void }).setStatus(status);
      const before = rewritten(() => undefined);
      Date.now = () => clock() + hour;
      const later = rewritten(() => undefined);
      Date.now = clock;
      return [before, later, run.meter.view(clock() + hour).waitMs >= hour];
    };
    try {
      const waits = [quiet("queued"), quiet("waiting")];
      ok("журнал ждущего старта и ждущего карточки: от одних часов не переписывается, панель видит идущее ожидание", () => assert.deepEqual(waits, [[true, false, true], [true, false, true]]));
    } finally {
      Date.now = clock;
    }

    // ---------- идущий ход: жёсткое падение ядра ----------
    {
      const { c, sdk } = makeControl();
      const w = c.startWorker({ projectId: "doc:demo", task: "Долгая задача", model: "claude-opus-5-5", mode: "default", role: "work" });
      // Запись ядро включает без папки, то есть в данные владельца: у этого запуска она навсегда уведена во временную
      w.save = () => Run.prototype.save.call(w, runs);
      (c as unknown as { d: { persist: boolean } }).d.persist = true;
      const onDisk = () => JSON.parse(fs.readFileSync(path.join(runs, `${w.id}.json`), "utf8")) as { view: { status: string; sessionId: string | null }; items: { text?: string }[] };
      const due = () => (c as unknown as { saves: WeakMap<Run, { due: number }> }).saves.get(w)!.due - Date.now();
      c.emitRuns();
      await wait(1700);
      const started = onDisk().view;
      init(sdk.ctl as never, "sess-live");
      reply(sdk.ctl as never, say("Сделал половину"));
      await wait(1700);
      const live = onDisk();
      const rare = due();
      ok("журнал идущего хода: старт и первая сессия пишутся сразу, дальше — редким таймером", () => {
        assert.deepEqual([started.status, started.sessionId], ["working", null]);
        assert.deepEqual([live.view.status, live.view.sessionId], ["working", "sess-live"]);
        assert.ok(live.items.some((x) => x.text === "Сделал половину"));
        assert.ok(rare > 5000 && rare <= 15_000, String(rare));
      });
      // Ядро упало: штатного выключения не было, на диске — то, что успел таймер
      const c2 = makeControl().c;
      c2.restoreAll([{ ...live, view: { ...live.view, parentRunId: "talk" } } as never]);
      ok("после падения ядра оборванный ход узнаётся по журналу и продолжит ту же сессию", () => {
        assert.deepEqual([c2.get(w.id).restartCut, c2.get(w.id).sessionId], ["run", "sess-live"]);
      });
      (c as unknown as { d: { persist: boolean } }).d.persist = false;
      w.save = () => undefined;
      w.stop();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
