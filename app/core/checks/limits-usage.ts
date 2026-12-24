// Запрос использования и лимиты по моделям.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { Control } from "../control.ts";
import { SOURCE_LABEL, fuel, modelFuel } from "../../web/src/lib/derive.ts";
import { OWN_LIMIT_WINDOWS, claudeQuota } from "../engines/claude.ts";
import { lightProbe, probeLimits, quotaReadings, readLimits, recordEngineReadings, recordReadings, refreshUsage, usageReadings } from "../limits.ts";
import path from "node:path";
import { fakeSettings, init, multiSdk, ok, tick } from "./kit.ts";

export async function limitsUsage() {
  // ---------- Лимит Fable: у модели свой недельный лимит, источники — запрос использования и событие запуска ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-limits-"));
    const file = path.join(dir, "limits-probe.json");
    // Ответ Claude Code 2.1.327 на запрос использования, снятый живьём 2026-11-24 (лишние поля сервера убраны)
    const usageReply = {
      subscription_type: "max",
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: { utilization: 58, resets_at: "2026-11-27T22:00:00.168216+00:00" },
        seven_day_opus: null,
        limits: [{ kind: "weekly_scoped", percent: 50, scope: { model: { id: null, display_name: "Fable" } } }],
        model_scoped: [{ display_name: "Fable", utilization: 50, resets_at: "2026-11-27T21:59:59.712157+00:00" }],
      },
    };
    ok("запрос использования: общий недельный и отдельная строка Fable с временем сброса; чего в ответе нет — неизвестно, а не ноль", () => {
      const m = usageReadings(usageReply);
      assert.deepEqual(m.weekly, { pct: 58, resetsAt: Date.parse("2026-11-27T22:00:00.168Z") });
      assert.deepEqual(m.models, [{ name: "Fable", pct: 50, resetsAt: Date.parse("2026-11-27T21:59:59.712Z") }]);
      assert.deepEqual(usageReadings({ rate_limits: null }), {});
      assert.deepEqual(usageReadings({ rate_limits: { seven_day: { utilization: null, resets_at: null } } }), {});
      assert.deepEqual(usageReadings({ rate_limits: { seven_day: { utilization: 12.34, resets_at: "мусор" }, model_scoped: [{ display_name: "", utilization: 5 }, { display_name: "Fable", utilization: null }] } }), { weekly: { pct: 12.3, resetsAt: null }, models: [] });
      assert.deepEqual(usageReadings("API изменился"), {});
    });
    ok("событие лимита запуска: окно своего лимита из реестра движка (seven_day_overage_included — Fable); нет окна — нет показания; другой реестр — своё имя", () => {
      const read = (info: unknown, own?: Record<string, string>) => quotaReadings(claudeQuota(info, own));
      const both = read({ status: "allowed", unifiedWindows: { seven_day: { utilization: 0.573, resetsAt: 1795816800 }, seven_day_overage_included: { utilization: 0.5012, resetsAt: 1795816799 } } });
      assert.deepEqual(both, { weekly: { pct: 57.3, resetsAt: 1795816800000 }, models: [{ name: "Fable", pct: 50.1, resetsAt: 1795816799000 }] });
      assert.deepEqual(read({ status: "allowed", unifiedWindows: { seven_day: { utilization: 0.1, resetsAt: 1 } } }).models, []);
      assert.deepEqual(read({ status: "allowed" }), { weekly: null, models: [] });
      assert.deepEqual(OWN_LIMIT_WINDOWS, { seven_day_overage_included: "Fable" });
      assert.deepEqual(read({ unifiedWindows: { seven_day_big: { utilization: 0.2 } } }, { seven_day_big: "Big" }).models, [{ name: "Big", pct: 20, resetsAt: null }]);
    });

    // Запись: одновременные показания не затирают друг друга, имя модели — без учёта регистра
    await Promise.all([recordReadings({ weekly: { pct: 40, resetsAt: Date.now() + 86400e3 } }, "run", file), recordReadings({ models: [{ name: "Fable", pct: 31, resetsAt: Date.now() + 86400e3 }] }, "run", file), recordReadings({ models: [{ name: "Other", pct: 7, resetsAt: null }] }, "usage", file)]);
    await recordReadings({ models: [{ name: "fable", pct: 33, resetsAt: null }] }, "usage", file);
    const stored = await readLimits(file);
    ok("учёт лимитов: последний замер по каждой модели со своим источником; время сброса из прошлого замера не теряется", () => {
      assert.deepEqual(stored.models.map((m) => [m.name, m.pct, m.source]), [["fable", 33, "usage"], ["Other", 7, "usage"]]);
      assert.ok(stored.models[0]!.resetsAt! > Date.now());
      assert.equal(stored.models[1]!.resetsAt, null);
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).readings.length, 1);
    });
    const empty = await readLimits(path.join(dir, "нет-такого.json"));
    ok("лимит Fable ещё не измерен — пустой список, а не ноль", () => assert.deepEqual(empty.models, []));

    // Кнопка «Уточнить»: сначала запрос использования без модели, проба Haiku — только если он не ответил
    let usageCalls = 0, closed = 0;
    const usageQuery = (reply: unknown): any => () => {
      usageCalls++;
      return Object.assign((async function* () {})(), {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
          if (reply instanceof Error) throw reply;
          return reply;
        },
        interrupt: async () => void closed++,
      });
    };
    let haiku = 0;
    const fallback = async () => (haiku++, { weekly: { pct: 61.1, resetsAt: null }, models: [] });
    const file2 = path.join(dir, "probe2.json");
    const asked = await probeLimits({ query: usageQuery(usageReply), file: file2, fallback });
    const afterUsage = await readLimits(file2);
    const failed = await probeLimits({ query: usageQuery(new Error("нет ответа")), file: file2, fallback });
    const afterFallback = JSON.parse(fs.readFileSync(file2, "utf8"));
    const noWeekly = await probeLimits({ query: usageQuery({ rate_limits: null }), file: file2, fallback: async () => Promise.reject(new Error("Claude Code не прислал событие лимита")) });
    ok("«Уточнить»: запрос использования без вызова модели записывает общий лимит и Fable; не ответил — запасная проба Haiku", () => {
      assert.deepEqual([asked.ok, haiku > 1, usageCalls, closed], [true, false, 3, 3]);
      assert.deepEqual(afterUsage.models.map((m) => [m.name, m.pct, m.source]), [["Fable", 50, "usage"]]);
      assert.deepEqual([failed.ok, haiku], [true, 1]);
      assert.deepEqual(afterFallback.readings.map((r: any) => [r.pct, r.source]), [[58, "usage"], [61.1, "probe"]]);
      assert.deepEqual(afterFallback.models.fable.pct, 50, "проба без окна Fable прошлый замер не стирает");
      assert.deepEqual([noWeekly.ok, noWeekly.error], [false, "Claude Code не прислал событие лимита"]);
    });
    // Запасная проба идёт той же программой, что запуски, без инструментов и настроек владельца
    const probeOpts: any[] = [];
    const answer = (...events: unknown[]): any => (p: any) => (probeOpts.push(p), (async function* () { yield* events; })());
    const limitEvent = { type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: 1_800_000_000 }, seven_day: { utilization: 0.4215, resetsAt: 1_800_100_000 } } } };
    const probed = await lightProbe({ dir, query: answer({ type: "system", subtype: "init", apiKeySource: "none" }, limitEvent, { type: "result" }) });
    const silent = await lightProbe({ dir, query: answer({ type: "result" }) }).catch((e: Error) => e.message);
    const byKey = await lightProbe({ dir, query: answer({ type: "system", subtype: "init", apiKeySource: "user" }, limitEvent) }).catch((e: Error) => e.message);
    ok("запасная проба: недельное и пятичасовое окно из события; события нет или вход по ключу API — отказ словами", () => {
      assert.deepEqual([probed.weekly, probed.fiveHour], [{ pct: 42.2, resetsAt: 1_800_100_000_000 }, { pct: 20, resetsAt: 1_800_000_000_000 }]);
      assert.equal(silent, "Claude Code не прислал событие лимита");
      assert.match(byKey as string, /ключ API/);
      const { options } = probeOpts[0];
      assert.deepEqual([options.tools, options.settingSources, options.mcpServers, options.maxTurns, options.persistSession], [[], [], {}, 1, false]);
    });
    // Журнал замеров: повреждённый откладывается копией и заводится заново, а не молча обнуляется
    const torn = path.join(dir, "torn", "probe.json");
    fs.mkdirSync(path.dirname(torn));
    fs.writeFileSync(torn, '{"readings":[{"at":1,"pct":5');
    const warn = console.warn;
    const said: string[] = [];
    console.warn = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      await recordReadings({ weekly: { pct: 30, resetsAt: null } }, "run", torn);
    } finally {
      console.warn = warn;
    }
    const row = (models: string[], remainingPct: number) => ({ group: "Gemini", window: "weekly", models, remainingPct, resetsAt: null }) as any;
    await recordEngineReadings("gx", [row(["a", "b"], 80)], torn);
    await recordEngineReadings("gx", [row([], 70)], torn);
    ok("журнал замеров: повреждённый файл остаётся копией рядом, новые замеры пишутся; пустой список моделей группы прежнего не стирает", () => {
      const copy = fs.readdirSync(path.dirname(torn)).filter((f) => f.includes(".broken-"));
      assert.equal(copy.length, 1);
      assert.equal(fs.readFileSync(path.join(path.dirname(torn), copy[0]!), "utf8"), '{"readings":[{"at":1,"pct":5');
      assert.match(said.join(), /probe\.json повреждён/);
      const log = JSON.parse(fs.readFileSync(torn, "utf8"));
      assert.deepEqual(log.readings.map((r: any) => r.pct), [30]);
      const [g] = Object.values(log.engines) as any[];
      assert.deepEqual([g.models, g.pct], [["a", "b"], 30]);
    });
    const before = usageCalls;
    const first = await refreshUsage({ query: usageQuery(usageReply), file: file2, minGapMs: 600e3 });
    const second = await refreshUsage({ query: usageQuery(usageReply), file: file2 });
    ok("фоновое обновление запросом использования — не чаще заданного промежутка; без промежутка идёт сразу", () => {
      assert.deepEqual([first, second, usageCalls - before], [false, true, 1]);
    });

    // Событие лимита в потоке запуска доходит до учёта показаниями; отказ по лимиту закрывает новые запуски
    const got: any[] = [];
    const { sessions, q } = multiSdk();
    const c = new Control({ emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: (m) => void got.push(m), settings: () => fakeSettings(), query: q, persist: false, reportGapMs: 0 });
    c.sendJarvis("привет");
    await tick();
    const s = sessions[0]!;
    init(s, "j-limits");
    s.push({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { seven_day: { utilization: 0.58, resetsAt: 1795816800 }, seven_day_overage_included: { utilization: 0.5, resetsAt: 1795816800 } } } });
    s.push({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } });
    await tick();
    const openBefore = c.quota.engineUntil("claude");
    const weekEnd = Math.floor(Date.now() / 1000) + 3 * 86400;
    s.push({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 1, resetsAt: weekEnd } } } });
    await tick();
    ok("запуск: событие лимита уходит в учёт с окном Fable; событие без окон не считается; отказ закрывает запуски до сброса", () => {
      assert.deepEqual(got[0], { weekly: { pct: 58, resetsAt: 1795816800000 }, models: [{ name: "Fable", pct: 50, resetsAt: 1795816800000 }] });
      assert.equal(got.length, 2);
      assert.deepEqual([openBefore, c.quota.engineUntil("claude")], [0, weekEnd * 1000]);
    });
    for (const r of [...c.runs.values()]) r.stop();

    // Панель: тот же прибор, что у общего лимита
    const now = Date.parse("2026-11-24T12:00:00Z");
    const resetsAt = Date.parse("2026-11-27T22:00:00Z");
    const base = { weekly: { pct: 58, at: now - 60e3, source: "usage" as const }, fiveHour: null, resetsAt, history: [], probe: { running: false, lastError: null, lastAt: null } };
    const rows = modelFuel({ ...base, models: [{ name: "Fable", pct: 50, at: now - 60e3, source: "usage", resetsAt }, { name: "Old", pct: 90, at: now - 8 * 86400e3, source: "run", resetsAt }] }, now);
    ok("панель: лимит Fable рядом с общим — процент, возраст, темп и сброс; замер до сброса окна помечен; нет поля — пусто", () => {
      assert.deepEqual([rows[0]!.name, rows[0]!.pct, rows[0]!.stale, rows[0]!.beforeReset, rows[0]!.resetsAt], ["Fable", 50, false, false, resetsAt]);
      assert.ok(rows[0]!.pace! > 50 && rows[0]!.pace! < 55, "середина недели");
      assert.deepEqual([rows[1]!.stale, rows[1]!.beforeReset], [true, true]);
      assert.deepEqual(modelFuel(base, now), [], "ядро старше панели: списка моделей в ответе нет");
      assert.deepEqual(modelFuel(null, now), []);
      assert.equal(fuel(base, now)!.pct, 58);
      assert.equal(SOURCE_LABEL.usage, "ответ программы");
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
