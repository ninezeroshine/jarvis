// Правила будильников на ручных часах: когда порог и сброс настоящие, сколько раз будить, потолки, замеры, сон ядра.
// Ход по будильнику идёт без владельца и стоит лимита. Путь через ядро — тема limits. Риски — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALARM_CAPS, type AlarmHost, Alarms } from "../alarms.ts";
import type { LimitWindow } from "../limits.ts";
import { code, ok } from "./kit.ts";

const MIN = 60e3, HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-13T10:00:00Z");

/** Хост с ручными часами: замер лимита, журнал пробуждений, остановок и отпущенных отчётов. */
function stand(file: string | null = null) {
  const s = { t: T0, quota: 0, wakeOk: true, probe: null as string | null, ws: [] as LimitWindow[] };
  const log = { wake: [] as string[], quiet: [] as string[], stop: [] as string[][], free: [] as string[], runFreed: [] as string[], ask: [] as number[], note: [] as string[], notice: [] as string[] };
  const read = (pct: number, resetsAt = T0 + 3 * HOUR, more: Partial<LimitWindow> = {}) =>
    void (s.ws = [{ engine: "cx", group: "g", window: "5h", label: "5 часов", models: ["cx/mid"], pct, at: s.t, resetsAt, fresh: true, ...more }]);
  read(60);
  const host: AlarmHost = {
    now: () => s.t, windows: () => s.ws, resolve: (m) => (m === "cx/mid" ? m : null), engineOf: (m) => m.split("/")[0]!, ownLimit: () => null, quotaUntil: () => s.quota, busy: () => true,
    measure: (_e, gap) => void log.ask.push(gap), probeError: () => s.probe,
    stop: (_l, has) => (log.stop.push(["cx/mid", "cx/top", "claude-opus"].filter(has)), [{ id: "w1", title: "Фаза 2" }]),
    wake: (_a, _t, body, quiet) => ((quiet ? log.quiet : log.wake).push(body), s.wakeOk),
    release: (id) => void log.free.push(id), runFreed: (id) => void log.runFreed.push(id),
    note: (_l, x) => void log.note.push(x), notice: (_l, _t, title) => void log.notice.push(title), changed: () => undefined,
  };
  return { s, log, read, host, a: new Alarms(host, file) };
}
const LIMIT = { model: "cx/mid", window: "5h" };

export function alarms() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-alarm-rules-"));
  try {
    ok("порог лимита: старый замер не будит, свежий останавливает только модели этого окна и один раз; после сброса — один ход и отчёты отпущены", () => {
      const x = stand();
      const { alarm } = x.a.set("jarvis", 0, { ...LIMIT, pct: 85, do: "pause" });
      const seen: unknown[] = [];
      const step = (min: number, set?: () => void) => {
        x.s.t = T0 + min * MIN;
        set?.();
        x.a.tick();
        seen.push([x.log.stop.length, x.log.wake.length, x.log.free.length]);
      };
      step(1, () => x.read(97, T0 + 3 * HOUR, { fresh: false }));
      step(2, () => x.read(84));
      step(3, () => x.read(88));
      step(4, () => x.read(93));
      step(5, () => x.read(86)); // процент дрогнул — это не сброс
      step(200, () => x.read(2, T0 + 8 * HOUR));
      step(210, () => x.read(90, T0 + 8 * HOUR));
      assert.deepEqual(seen, [[0, 0, 0], [0, 0, 0], [1, 0, 0], [1, 0, 0], [1, 0, 0], [1, 1, 1], [1, 1, 1]]);
      assert.deepEqual([x.log.stop[0], x.log.free, x.a.get(alarm!.id)!.phase], [["cx/mid"], [alarm!.id], "done"]);
      assert.match(x.log.wake[0]!, /без владельца[\s\S]*Фаза 2/);
    });
    ok("отказ по квоте срабатывает и без замера; «разбудить» без цикла будит один раз, время — не раньше срока", () => {
      const q = stand();
      q.a.set("jarvis", 0, { ...LIMIT, pct: 85, do: "pause" });
      q.read(60, T0 + 3 * HOUR, { fresh: false });
      for (const [until, stops] of [[T0 + 60 * HOUR, 0], [T0 + 3 * HOUR, 1]] as const) {
        q.s.quota = until; // срок чужого окна этот будильник не касается
        q.a.tick();
        assert.equal(q.log.stop.length, stops);
      }
      const w = stand();
      w.a.set("jarvis", 0, { ...LIMIT, pct: 50 });
      w.a.set("jarvis", 0, { inMin: 30 });
      w.a.tick();
      assert.equal(w.log.wake.length, 1);
      w.s.t += 29 * MIN;
      w.a.tick();
      assert.equal(w.log.wake.length, 1);
      w.s.t += 2 * MIN;
      w.read(2, T0 + 8 * HOUR);
      w.a.tick();
      w.read(90, T0 + 8 * HOUR);
      w.a.tick();
      assert.equal(w.log.wake.length, 2);
    });
    ok("потолки держат расход: лишний, слишком частый, слишком далёкий и бессмысленный будильник — отказ при постановке и правке", () => {
      const x = stand();
      const bad = [{}, { inMin: 30, pct: 80, ...LIMIT }, { inMin: 4 }, { inMin: 8 * 24 * 60 }, { at: "завтра" }, { ...LIMIT, pct: 0 }, { ...LIMIT, pct: 101 }, { ...LIMIT, pct: 80, cycles: ALARM_CAPS.cycles + 1 },
        { ...LIMIT, pct: 80, ttlHours: 169 }, { model: "cx/other", window: "5h", pct: 80 }, { model: "cx/mid", window: "год", pct: 80 }, { inMin: 30, do: "pause" as const }];
      for (const b of bad) assert.equal(x.a.set("jarvis", 0, b).ok, false, JSON.stringify(b));
      const [{ alarm }] = Array.from({ length: ALARM_CAPS.perLead }, () => x.a.set("jarvis", 0, { inMin: 30 })) as [ReturnType<Alarms["set"]>];
      assert.equal(x.a.set("jarvis", 0, { inMin: 30 }).ok, false);
      for (const l of ["b", "c"]) for (let i = 0; i < 4; i++) assert.ok(x.a.set(l, 0, { inMin: 30 }).ok);
      assert.deepEqual([x.a.set("d", 0, { inMin: 30 }).ok, x.a.setForRun("d", { id: "w9", title: "x" }, { inMin: 30 }).ok], [false, false]);
      for (const p of [{ at: new Date(T0 + MIN).toISOString() }, { at: new Date(T0 + 200 * HOUR).toISOString() }, { ttlHours: 500 }, { cycles: 2 }, { pct: 50 }]) assert.equal(code(() => x.a.patch(alarm!.id, p)), 400, JSON.stringify(p));
      assert.equal(x.a.cancel(alarm!.id, "b").ok, false);
      assert.equal(x.a.cancel(alarm!.id, "jarvis").ok, true);
      assert.equal(code(() => x.a.patch(alarm!.id, { ttlHours: 5 })), 409);
      x.s.t += HOUR;
      x.a.tick();
      assert.equal(x.log.wake.length, 11);
    });
    ok("будильник не пропадает молча: срок вышел, окна нет в замерах, программа час молчит — владельцу или ведущему сказано один раз", () => {
      const x = stand();
      x.a.set("jarvis", 0, { ...LIMIT, pct: 85, ttlHours: 4 });
      x.s.probe = "нет ответа";
      for (let m = 0; m <= 150; m += 10) ((x.s.t = T0 + m * MIN), x.a.tick());
      assert.deepEqual(x.log.notice.filter((n) => /без замеров/.test(n)).length, 1);
      x.s.ws = [];
      for (let m = 150; m <= 250; m += 5) ((x.s.t = T0 + m * MIN), x.a.tick());
      assert.deepEqual([x.log.note.filter((n) => /в замерах нет/.test(n)).length, x.log.notice.filter((n) => /истёк/.test(n)).length, x.log.wake.length], [1, 1, 0]);
      assert.ok(x.log.ask.length > 0);
    });
    ok("ядро было выключено: проспанный будильник ложится без хода, сработавший порог второй раз никого не останавливает; снятый исполнительский отпускает отчёт", () => {
      const file = path.join(dir, "alarms.json");
      const x = stand(file);
      x.a.start();
      x.a.set("jarvis", 0, { inMin: 30, note: "проверь выкладку" });
      x.a.set("jarvis", 0, { ...LIMIT, pct: 50, do: "pause" });
      x.a.setForRun("jarvis", { id: "w1", title: "Сборка" }, { inMin: 40 });
      const kept = x.a.setForRun("jarvis", { id: "w2", title: "Тест" }, { inMin: 600 }).alarm!;
      const y = stand(file);
      y.s.t = T0 + 5 * HOUR / 2;
      y.read(70);
      y.a.tick(); // до восстановления ведущих — тишина
      assert.deepEqual([y.log.quiet.length, y.log.wake.length], [0, 0]);
      y.a.start();
      y.a.tick();
      assert.deepEqual([y.log.quiet.length, y.log.wake.length, y.log.stop.length], [2, 0, 0]);
      assert.match(y.log.quiet.join("\n"), /проверь выкладку[\s\S]*#\/r\/w1/);
      y.a.cancel(kept.id, null);
      assert.deepEqual(y.log.runFreed, ["w2"]);
      fs.writeFileSync(file, "{битый");
      assert.match(new Alarms(y.host, file).problem ?? "", /потеряны/);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
