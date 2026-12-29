// Лимит кончился или близко: замер из ответа программы, резерв не дороже выбора, ожидание сброса, выключенная программа,
// будильники, долгая работа после перезапуска. Программы и SDK подменены. Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { claude, claudeQuota } from "../engines/claude.ts";
import { codexLong } from "../engines/codex/limits.ts";
import type { Tier } from "../engines/tiers.ts";
import type { Engine } from "../engines/types.ts";
import { quotaReadings, usageReadings } from "../limits.ts";
import { initial } from "../long.ts";
import { route, type RouteFacts } from "../route.ts";
import { code, emptyServices, endTurn, type FakeSession, fakeSettings, init, jarvisTools, multiSdk, ok, picks, reply, say, snap, tick, until, workSpare } from "./kit.ts";

const HOUR = 3600e3;
const CUT = "API Error: 429 You have hit your usage limit.";

/** Программа на подменённом SDK: модели «<id>-mid» и «<id>-top». */
function program(id: string, q: Engine["query"]): Engine {
  const tiers: Record<string, Tier> = { [`${id}-mid`]: "mid", [`${id}-top`]: "top" };
  return {
    id, title: id.toUpperCase(), account: id.toUpperCase(),
    traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: false, projectRules: false },
    resolve: (n) => (n in tiers ? n : null), tierOf: (m) => tiers[m] ?? null, tierModel: (t) => Object.keys(tiers).find((m) => tiers[m] === t) ?? null,
    models: async () => Object.keys(tiers).map((m) => ({ id: m, title: m, hint: "", efforts: [], tier: tiers[m] })),
    efforts: () => [], available: async () => ({ ok: true }), query: q, long: codexLong,
  };
}

export async function limits() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-limits-"));
  const controls: Control[] = [];
  const projects = ["a", "b"].map((n) => {
    fs.mkdirSync(path.join(root, n));
    return { id: `doc:${n}`, name: n.toUpperCase(), path: path.join(root, n), kind: "documents", status: "active" };
  }) as any[];
  let reading = { pct: 60, at: Date.now(), resetsAt: Date.now() + 3 * HOUR };
  const stand = async (spare: string[], n = controls.length, saved?: any[]) => {
    const [cs, xs] = [multiSdk(), multiSdk()];
    const settings = fakeSettings({ engines: { gm: { on: true } }, roles: picks({ lead: { model: "tier:mid", fallbacks: spare }, ...workSpare(spare) }), autoChainLimit: 5 }) as any;
    const c = new Control({
      emit: () => undefined, projects: () => projects, ...emptyServices, settings: () => settings, query: cs.q, engines: [claude({ query: cs.q }), program("gm", xs.q)], persist: false, reportGapMs: 0,
      outboxFile: path.join(root, `box-${n}.json`), alarmsFile: path.join(root, `alarms-${n}.json`),
      engineLimits: () => [{ engine: "gm", title: "GM", account: "GM", name: "GM", guardPct: 95, probe: { running: false, lastError: null, lastAt: reading.at }, groups: [{ group: "g", models: ["gm/gm-mid"], windows: [{ window: "5h", label: "5 часов", ms: 5 * HOUR, ...reading, fresh: true }] }] }],
      measureLimits: () => undefined, modelLimitPct: (name: string) => name === "Fable" ? 75 : null,
    } as any);
    controls.push(c);
    c.alarms.start();
    await c.models();
    const talk = async (s: () => FakeSession | undefined, words: string) => {
      await until(() => !!s()?.prompts.length);
      init(s()!, `t-${controls.length}`);
      reply(s()!, say(words));
      await endTurn(s()!);
      return s()!;
    };
    const work = async (p: string, task: string, model: string) => {
      const r = c.startWorker({ projectId: `doc:${p}`, task, model, mode: "default", role: "work", parentRunId: c.jarvis().id } as any);
      const find = () => [...cs.sessions, ...xs.sessions].find((x) => x.prompts[0]?.includes(task));
      await until(() => !!find());
      init(find()!, `w-${p}`);
      return { r, s: find()! };
    };
    const claudeTalk = () => cs.sessions.find((x) => x.options?.mcpServers?.jarvis);
    if (saved) c.restoreAll(saved);
    c.sendJarvis("Начнём");
    const js = await talk(claudeTalk, "Начинаю.");
    return { c, cs, xs, settings, js, work };
  };
  const boxed = (c: Control) => (c as any).outbox.all().length;
  try {
    ok("процент и срок сброса читаются из ответов Claude; незнакомый ответ — «неизвестно», а не ноль", () => {
      const m = usageReadings({ rate_limits: { seven_day: { utilization: 58, resets_at: "2026-11-27T22:00:00.168216+00:00" }, model_scoped: [{ display_name: "Fable", utilization: 50, resets_at: "2026-11-27T21:59:59.712157+00:00" }] } });
      assert.deepEqual([m.weekly?.pct, m.weekly?.resetsAt, m.models], [58, Date.parse("2026-11-27T22:00:00.168Z"), [{ name: "Fable", pct: 50, resetsAt: Date.parse("2026-11-27T21:59:59.712Z") }]]);
      assert.deepEqual([usageReadings("API изменился"), usageReadings({ rate_limits: null })], [{}, {}]);
      const run = quotaReadings(claudeQuota({ status: "allowed", unifiedWindows: { seven_day: { utilization: 0.573, resetsAt: 1795816800 }, seven_day_overage_included: { utilization: 0.5, resetsAt: 1795816799 } } }));
      assert.deepEqual([run.weekly?.pct, run.models?.map((x) => [x.name, x.pct])], [57.3, [["Fable", 50]]]);
    });

    // ---------- выбор модели при закрытом лимите ----------
    {
      const { c, settings } = await stand([]);
      settings.mainEngine = "gm";
      settings.roles.lead.model = "gm/tier:top";
      ok("автоматический выбор остаётся на основной подписке, обход не наследует старшую модель ведущего", () => {
        assert.equal(c.roles.ref("work"), "gm/tier:mid");
        assert.equal(c.roles.ref("morning"), "gm/tier:mid");
      });
      ok("приёмка берёт старшую модель автоматически только в рамках подписки", () => {
        assert.equal(c.roles.ref("review"), "gm/tier:top");
        c.engines.get("gm")!.paid = (m) => m === "gm-top" ? "за деньги" : null;
        assert.equal(c.roles.ref("review"), "gm/tier:mid");
      });
      ok("консультант останавливается на своём пороге, даже если общий ещё не достигнут", () => {
        settings.topGuardPct = 76;
        assert.equal(c.topProblem("fable"), null);
        settings.topGuardPct = 75;
        assert.ok(c.topProblem("fable"));
      });
    }
    const shut: Record<string, number> = {};
    const tier: Record<string, Tier> = { a: "mid", b: "top", c: "mid" };
    const f: RouteFacts = {
      resolve: (r) => (r in tier ? r : null), off: (r) => (r === "off" ? "OFF выключен" : null), unlisted: () => null, problem: () => null,
      closedUntil: (m) => shut[m] ?? 0, closedWords: (m) => `лимит ${m} исчерпан`, tier: (m) => tier[m] ?? null,
    };
    const go = (refs: string[], source: "owner" | "morning" = "owner") => route({ refs, source }, f) as any;
    const open = go(["a", "c"]);
    shut.a = 5000;
    const [spare, onlyTop, morning, alone, typo, off] = [go(["a", "b", "c"]), go(["a", "b"]), go(["a", "c"], "morning"), go(["a"]), go(["zz", "c"]), go(["off"])];
    ok("лимит выбранной модели кончился: берётся резерв того же уровня с причиной; дороже выбора — никогда; резерва нет — ждать сброса", () => {
      assert.deepEqual([open.kind, open.model], ["start", "a"]);
      assert.deepEqual([spare.kind, spare.model], ["start", "c"]);
      assert.match(spare.why, /лимит a исчерпан: идёт резерв c/);
      for (const w of [onlyTop, morning, alone]) assert.deepEqual([w.kind, w.recheckAtMs], ["wait", 5000]);
      assert.deepEqual([typo.kind, off.kind], ["blocked", "blocked"]);
    });

    // ---------- лимит оборвал разбор отчёта ----------
    {
      const t = await stand(["gm/tier:mid"]);
      const w = await t.work("a", "Разведай устройство", "gm/gm-mid");
      reply(w.s, say("Итог разведки: всё на месте."));
      await endTurn(w.s);
      await until(() => t.js.prompts.length > 1);
      const asked = t.js.prompts.length, n = t.xs.sessions.length;
      t.js.push({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
      t.js.push({ type: "assistant", error: "rate_limit", message: { id: "cut", model: "<synthetic>", content: [say(CUT)] } });
      t.js.push({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: CUT, terminal_reason: "api_error", duration_ms: 10, num_turns: 1, user_message_uuids: t.js.attempts.splice(0) });
      await until(() => !!t.xs.sessions[n]?.prompts.length);
      const fresh = t.xs.sessions[n]!;
      const next = t.c.startWorker({ projectId: "doc:b", task: "Новая работа", model: "tier:mid", mode: "default", lead: "jarvis", role: "work", parentRunId: t.c.jarvis().id } as any);
      ok("подписка Джарвиса кончилась посреди хода: разговор переходит на резерв, отчёт уходит туда один раз, новая работа тоже на резерве", () => {
        assert.equal(t.c.jarvis().model, "gm/gm-mid");
        assert.equal(fresh.prompts[0]!.split("Итог разведки: всё на месте.").length, 2);
        assert.equal(t.js.prompts.length, asked);
        assert.equal(next.model, "gm/gm-mid");
      });
    }

    // ---------- без резерва и с выключенной программой ----------
    {
      const t = await stand([]);
      const w = await t.work("a", "Разведай устройство", "gm/gm-mid");
      t.c.quota.set("claude", Date.now() + HOUR);
      const n = t.js.prompts.length;
      reply(w.s, say("Итог: готово."));
      await endTurn(w.s);
      const held = [t.js.prompts.length, boxed(t.c), (t.c.jarvis().items.find((x) => x.k === "report") as any)?.wait?.why];
      const fresh = code(() => t.c.startWorker({ projectId: "doc:b", task: "Новая работа", model: "tier:mid", mode: "default", role: "work" } as any));
      t.c.quota.set("claude", 0);
      (t.c as any).flushReports();
      await until(() => t.js.prompts.length > n);
      ok("лимит исчерпан и резерва нет: новая работа не стартует, отчёт ждёт сброса и после него приходит один раз", () => {
        assert.deepEqual(held, [n, 1, "разберёт после сброса лимита"]);
        assert.equal(fresh, 400);
        assert.equal(t.js.prompts.length, n + 1);
        assert.ok(t.js.prompts.at(-1)!.includes("Итог: готово."));
      });
      t.settings.engines = { gm: { on: false } };
      const [sent, count] = [w.s.prompts.length, t.xs.sessions.length];
      const refused = [code(() => t.c.sendRun(w.r.id, "Продолжай")), code(() => t.c.startWorker({ projectId: "doc:a", task: "Ещё работа", model: "gm/gm-mid", mode: "default", role: "work" } as any))];
      await tick();
      ok("владелец выключил программу — ни новой работы, ни продолжения старой на ней", () => {
        assert.deepEqual(refused, [400, 400]);
        assert.deepEqual([w.s.prompts.length, t.xs.sessions.length], [sent, count]);
      });
    }

    // ---------- будильники ----------
    {
      const t = await stand([]);
      const a = await t.work("a", "Дождись сборки", "tier:mid");
      const wake = a.s.options.mcpServers.owner.instance._registeredTools.wake_me;
      const soon = await wake.handler({ inMin: 15, note: "проверь CI" }, {});
      const n = t.js.prompts.length;
      reply(a.s, say("Жду CI."));
      await endTurn(a.s);
      await tick();
      const quiet = t.js.prompts.length === n;
      const id = /Будильник ([\w-]+) поставлен/.exec(soon.content[0].text)![1]!;
      (t.c.alarms.get(id)!.when as { atMs: number }).atMs = Date.now() - 1;
      t.c.alarms.tick();
      await until(() => a.s.prompts.length > 1);
      const woken = a.s.prompts.at(-1)!;
      reply(a.s, say("CI зелёный."));
      await endTurn(a.s);
      await until(() => t.js.prompts.length > n);
      ok("исполнитель поставил будильник: молчит до срока, в срок просыпается со своей заметкой, итог приходит Джарвису", () => {
        assert.ok(quiet);
        assert.match(woken, /проверь CI/);
        assert.match(t.js.prompts.at(-1)!, /Жду CI\.[\s\S]*CI зелёный\./);
      });
      await endTurn(t.js);

      const b = await t.work("b", "Фаза 2", "gm/gm-mid");
      const set = text(await jarvisTools(t.js).alarm.handler({ action: "set", model: "gm/tier:mid", window: "5h", pct: 85, do: "pause" }, {}));
      const turns = t.js.prompts.length;
      reading = { pct: 88, at: Date.now(), resetsAt: Date.now() + 3 * HOUR };
      t.c.alarms.tick();
      await until(() => b.s.prompts.length > 1);
      const paused = b.s.prompts.at(-1)!;
      reply(b.s, say("Половина готова."));
      await endTurn(b.s);
      const kept = t.js.prompts.length;
      reading = { pct: 3, at: Date.now() + 1000, resetsAt: Date.now() + 4 * HOUR };
      t.c.alarms.tick();
      await until(() => t.js.prompts.length > turns);
      ok("порог лимита по будильнику: исполнителя просят остановиться, отчёт ждёт сброса, после сброса один ход Джарвиса с ним", () => {
        assert.match(set, /^Будильник [\w-]+ поставлен/);
        assert.match(paused, /^Пауза от ядра Jarvis/);
        assert.equal(kept, turns);
        assert.equal(t.js.prompts.length, turns + 1);
        assert.match(t.js.prompts.at(-1)!, /Половина готова\./);
      });
      await endTurn(t.js);

      const later = await wake.handler({ inMin: 30 }, {});
      const lateId = /Будильник ([\w-]+) поставлен/.exec(later.content[0].text)![1]!;
      const back = await stand([], controls.length - 1);
      ok("будильник переживает перезапуск ядра", () => assert.equal(back.c.alarms.get(lateId)?.phase, "armed"));
    }

    // ---------- долгая работа (Persistent) после перезапуска ----------
    {
      const t = await stand([]);
      const w = await t.work("a", "Собери всё за ночь", "gm/gm-mid");
      const restart = async (phase: "sleep" | "working") => {
        const [worker, talk] = [snap(w.r), snap(t.c.jarvis())];
        Object.assign(worker.view, { effort: "persistent", status: "idle", long: { ...initial("Собери всё за ночь", {}), phase, ...(phase === "sleep" ? { wake: Date.now() + HOUR } : { since: Date.now() - HOUR }) } });
        const { c } = await stand([], controls.length, [worker, talk]);
        return { job: c.get(w.r.id).job, reports: c.jarvis().items.filter((i) => i.k === "report" && i.from === w.r.id).length };
      };
      const [asleep, cut] = [await restart("sleep"), await restart("working")];
      ok("долгая работа после перезапуска: спящая остаётся под часами, оборванная на ходу — на паузе, и Джарвис получает об этом один отчёт", () => {
        assert.deepEqual([asleep.job?.data.phase, asleep.reports], ["sleep", 0]);
        assert.deepEqual([cut.job?.data.phase, cut.job?.data.spent, cut.reports], ["paused", 0, 1]);
      });
      for (const x of [asleep, cut]) x.job?.close();
    }
  } finally {
    for (const c of controls) for (const r of c.runs.values()) r.stop();
    await tick();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const text = (r: any) => r.content[0].text as string;
