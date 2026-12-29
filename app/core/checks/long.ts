import assert from "node:assert/strict";
import { initial, LongJob } from "../long.ts";
import { codexLong } from "../engines/codex/limits.ts";
import { type Reading } from "../long-types.ts";
import { ok, tick } from "./kit.ts";

const min = 60000;
const clean = { openSurvey: () => null, turnCut: null, bgWaiting: null };
const limit = (usedPct = 20, resetsAt = 9999 * min): Reading => ({
  windows: [{ window: "weekly", limit: "codex", usedPct, resetsAt }],
  credits: { has: false, unlimited: false }, reached: null,
});
function fixture(budget = {}) {
  let now = min, stops = 0;
  let fresh: Reading | null = limit();
  const messages: string[] = [], journal: string[] = [];
  const outcomes: string[] = [];
  const host = {
    engine: codexLong, reset: () => {},
    outcome: () => { if (job.data.outcome) outcomes.push(job.data.reason); },
    clock: () => now, guard: () => 90,
    save: () => { journal.push(JSON.stringify(job.data)); },
    emit: () => {}, halt: () => { stops++; },
    read: async () => fresh,
    send: (msg: string) => { job.message(); messages.push(msg); },
  };
  let job: LongJob = new LongJob(initial("Проверить сборку", budget, now), host);
  return {
    get job() { return job; }, get d() { return job.data; }, get stops() { return stops; },
    messages, journal, host, outcomes,
    work: (m: number) => { for (let i = 0; i < m * 60; i++) { now += 1000; job.tick(); } },
    advance: (m: number) => { now += m * min; job.tick(); },
    read: (l: Reading | null) => { fresh = l; },
    start: (l: Reading | null = fresh) => job.admit(l, "persistent", false),
    more: (inMin?: number) => { job.report({ state: "more", note: "Продолжаю", inMin }); job.finish({ ...clean }); },
    restart: () => {
      job.close();
      job = new LongJob(JSON.parse(journal.at(-1)!), host);
      job.arm(true);
    },
  };
}

export async function long() {
  ok("После просьбы завершить нет следующего хода, названа причина по каждому пределу", () => {
    for (const [bounds, why] of [[{ work: 6 }, /рабочего времени/], [{ total: 6 }, /общего срока/], [{ week: 2 }, /доли недели/]] as const) {
      const t = fixture(bounds);
      t.start(); t.work(1); t.job.sample(limit(21));
      assert.ok(t.d.grace);
      t.more(2); t.advance(10);
      assert.equal(t.messages.length, 1);
      assert.equal(t.d.phase, "finished");
      assert.match(t.d.reason, why);
    }
  });
  ok("Кредиты и неизвестный баланс блокируют старт и следующий ход до отдельного согласия", () => {
    for (const credits of [null, { has: true, unlimited: false }, { has: false, unlimited: true }]) {
      const t = fixture();
      assert.ok(t.start({ ...limit(), credits }));
      assert.equal(t.d.turns, 0);
      if (!credits) {
        assert.equal(t.d.phase, "quota");
        t.advance(10);
        assert.equal(t.d.phase, "quota");
        continue;
      }
      assert.equal(t.d.phase, "paused");
      t.job.resume(true);
      assert.equal(t.start({ ...limit(), credits }), null);
    }
    const t = fixture();
    t.start(); t.more(); t.advance(1);
    assert.ok(t.start(null));
    assert.equal(t.d.turns, 1);
    const b = fixture();
    b.start(); b.job.sample({ ...limit(), credits: null });
    assert.equal(b.stops, 0);
    b.advance(10);
    assert.equal(b.stops, 1);
  });
  ok("Гонка двух продолжений и сбой диска: право одно и уже на диске до отправки", () => {
    const t = fixture();
    assert.equal(t.start(), null);
    assert.equal(JSON.parse(t.journal.at(-1)!).turns, 1);
    t.more(1);
    t.advance(1); t.advance(0);
    assert.equal(t.messages.length, 1);
    assert.equal(t.start(), null);
    assert.ok(t.start());
    assert.equal(t.d.turns, 2);
    t.job.pause(); t.job.resume();
    assert.throws(() => t.job.resume());
    t.host.save = () => { throw Error("disk"); };
    assert.throws(() => t.start(), /disk/);
    assert.equal(t.d.phase, "paused");
  });
  ok("Спящий ход расходует время, сон между ходами переживает перезапуск, пропущенный будильник будит один раз", () => {
    const t = fixture();
    t.start(); t.job.sleep(2 * min);
    assert.equal(t.d.sleeping, 3 * min);
    t.work(2); t.more(10); t.restart();
    t.advance(120); t.advance(0);
    assert.equal(t.messages.length, 1);
    assert.equal(t.d.spent, 2 * min);
    t.start(limit(22)); t.restart(); t.advance(60);
    assert.equal(t.d.phase, "paused");
    assert.equal(t.d.used, 0);
    assert.equal(t.messages.length, 1);
    t.job.stop();
  });
  ok("Предел шагов, память и опрос идут через очередь. Стоп между ходами снимает продолжение", () => {
    const t = fixture();
    t.start(); t.job.finish({ ...clean, turnCut: { kind: "turns", why: "шаги" } });
    t.advance(0); t.start(); t.job.finish({ ...clean, softStop: { kind: "memory", at: 1, why: "память" } });
    t.advance(1); t.start(); t.job.finish({ ...clean, openSurvey: () => ({ id: "q", title: "Тест", count: 1 }) });
    assert.equal(t.d.phase, "survey");
    t.job.message(); t.start(); t.more(2); t.job.stop(); t.advance(3);
    assert.equal(t.d.phase, "finished");
    assert.throws(() => t.job.message());
    assert.throws(() => t.job.resume());
    assert.equal(t.messages.length, 2);
  });
  ok("Три хода без фактов, один переспрос job, обрыв без автоповтора, больше 20 продолжений", () => {
    const t = fixture();
    for (let i = 0; i < 3; i++) { t.start(); t.more(); t.advance(0); }
    assert.match(t.d.reason, /без новых фактов/);
    const b = fixture();
    for (let i = 0; i < 2; i++) { b.start(); b.job.finish({ ...clean }); b.advance(0); }
    assert.match(b.d.reason, /дважды/);
    const u = fixture();
    u.start(); u.job.finish({ ...clean, turnCut: { kind: "api", why: "обрыв" } }); u.advance(5);
    assert.equal(u.d.phase, "paused");
    const a = fixture();
    for (let i = 0; i < 24; i++) {
      assert.equal(a.start(), null);
      a.job.actions([{ sig: "Edit sleep-timeout.ts " + i, edit: true, ok: true }]);
      a.more(); a.advance(11);
    }
    assert.equal(a.messages.length, 24);
    assert.equal(a.d.stale, 0);
  });
  ok("Время работы и весь срок ограничены отдельно, большой скачок часов не даёт лишних пяти минут", () => {
    const t = fixture({ work: 10 });
    t.start(); t.work(5);
    assert.match(t.messages[0]!, /предел/);
    t.work(5);
    assert.equal(t.stops, 1);
    const b = fixture({ total: 30 });
    b.start(); b.more(5); b.advance(60);
    assert.equal(b.messages.length, 0);
    assert.equal(b.d.phase, "finished");
    const a = fixture({ week: 2 });
    a.start(); a.job.sample(limit(22)); a.advance(10);
    assert.equal(a.d.phase, "finished");
    assert.equal(a.stops, 1);
  });
  ok("Слова владельца не обходят пределы: просьба завершить, бюджет, шесть ходов за час и негодные числа — отказ, без лишнего хода", () => {
    const g = fixture({ work: 6 });
    g.start(); g.work(2);
    assert.ok(g.d.grace);
    assert.throws(() => g.job.message(), /завершает/);
    const e = fixture({ week: 2 });
    e.start(); e.d.used = 5;
    assert.throws(() => e.job.message());
    const h = fixture();
    for (let i = 0; i < 6; i++) {
      assert.equal(h.start(), null);
      h.job.actions([{ sig: "Edit " + i, edit: true, ok: true }]);
      h.more(i < 5 ? undefined : 30); h.advance(1);
    }
    const n = h.d.turns;
    assert.throws(() => h.job.message(), /часового/);
    assert.equal(h.d.turns, n);
    for (const bad of [{ work: 0 }, { total: -1 }, { week: 101 }, { work: "8" }, { total: NaN }, null]) assert.throws(() => h.job.limits(bad), JSON.stringify(bad));
    h.job.stop();
    assert.throws(() => h.job.limits({ work: 900 }), /завершена/);
  });
  const q = fixture();
  q.start();
  const full = limit(21);
  full.windows.push({ window: "5h", limit: "codex", usedPct: 100, resetsAt: 4 * min });
  q.job.sample(full);
  q.read(full); q.advance(4); await tick();
  assert.equal(q.messages.length, 0);
  q.read(limit(22)); q.advance(1); await tick();
  assert.equal(q.messages.length, 0);
  const reopened = limit(22);
  reopened.windows.push({ ...full.windows[1]!, resetsAt: 300 * min, usedPct: 0 });
  q.read(reopened); q.advance(1); await tick();
  ok("Исчерпанное окно прерывает сразу, подтверждение сброса возвращает в очередь с прежним расходом", () => {
    assert.equal(q.stops, 1);
    assert.equal(q.messages.length, 1);
    assert.equal(q.d.used, 1);
    assert.equal(q.d.phase, "queued");
  });
  const done = fixture();
  done.start(); done.job.report({ state: "done", note: "проверено" });
  assert.throws(() => done.job.report({ state: "done", note: "дубль" }));
  await done.job.settled(Promise.resolve("остались процессы"), () => assert.fail());
  ok("Готовность не засчитывается до подтверждения остановки помощников", () => {
    assert.equal(done.d.phase, "paused");
    assert.equal(done.d.checkpoint, undefined);
  });
}
