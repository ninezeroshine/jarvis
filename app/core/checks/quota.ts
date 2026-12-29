// Квота подписок (core/quota.ts): отказ по лимиту и срок блокировки, свой лимит старшей модели, пробуждение очереди,
// свежесть замера в ядре и панели. События — через поток подменённого SDK и адаптер Claude (claudeQuota), без модели.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { modelPct, weeklyPct, type Limits } from "../limits.ts";
import { BACKOFF_MS, readingFresh } from "../quota.ts";
import { fuel, modelFuel } from "../../web/src/lib/derive.ts";
import { emptyServices, endTurn, fakeProjects, fakeSettings, init, multiSdk, ok, reply, say, tick, until } from "./kit.ts";

const MIN = 60e3;
const sec = (ms: number) => Math.floor(ms / 1000);

export async function quota() {
  // ---------- Срок блокировки по событию запуска (дефект Б) ----------
  {
    const { sessions, q } = multiSdk();
    const c = new Control({ emit: () => undefined, projects: () => fakeProjects, ...emptyServices, settings: () => fakeSettings(), query: q, persist: false, reportGapMs: 0 });
    c.sendJarvis("привет");
    await tick();
    const s = sessions[0]!;
    init(s, "j-quota");
    const event = async (info: unknown) => {
      c.quota.set("claude", 0);
      s.push({ type: "rate_limit_event", rate_limit_info: info });
      await tick();
      return c.quota.engineUntil("claude");
    };
    const now = Date.now();
    const shortReset = sec(now) + 20 * 60;
    const weekReset = sec(now) + 4 * 86400;
    // Б-1: отказ без окон — раньше выбрасывался целиком
    const noWindows = await event({ status: "rejected", rateLimitType: "seven_day", utilization: 1, resetsAt: weekReset });
    // Б-2: отклонено пятичасовое окно, неделя свободна — раньше блок до недельного сброса
    const fiveHour = await event({ status: "rejected", rateLimitType: "five_hour", resetsAt: shortReset, unifiedWindows: { five_hour: { status: "rejected", utilization: 1, resetsAt: shortReset }, seven_day: { status: "allowed", utilization: 0.3, resetsAt: weekReset } } });
    // Отклонённое окно без rateLimitType — по статусу окна
    const byStatus = await event({ status: "rejected", unifiedWindows: { five_hour: { status: "rejected", utilization: 1, resetsAt: shortReset }, seven_day: { status: "allowed", utilization: 0.3, resetsAt: weekReset } } });
    // Срока нет вовсе — 15 минут
    const blind = await event({ status: "rejected" });
    // Обратный случай: запрос разрешён, частное окно отклонено — подписка открыта
    const reverse = await event({ status: "allowed", unifiedWindows: { five_hour: { status: "rejected", utilization: 1, resetsAt: shortReset }, seven_day: { status: "allowed", utilization: 0.3, resetsAt: weekReset } } });
    ok("отказ по квоте: без окон — до срока события; пятичасовой при свободной неделе — 20 минут, а не неделя; окно по статусу; без срока — 15 минут; разрешённый запрос с отклонённым частным окном подписку не закрывает", () => {
      assert.equal(noWindows, weekReset * 1000);
      assert.equal(fiveHour, shortReset * 1000);
      assert.equal(byStatus, shortReset * 1000);
      assert.ok(Math.abs(blind - (now + BACKOFF_MS)) < MIN, `без срока — 15 минут, а не ${Math.round((blind - now) / MIN)}`);
      assert.equal(reverse, 0);
      assert.equal(c.limitBlocked("opus"), false);
    });

    // Свой лимит старшей: отказ по его окну закрывает только старшую, рабочая той же подписки и Джарвис идут
    s.push({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day_overage_included", resetsAt: shortReset, unifiedWindows: { seven_day_overage_included: { status: "rejected", utilization: 1, resetsAt: shortReset }, seven_day: { status: "allowed", utilization: 0.3, resetsAt: weekReset } } } });
    await tick();
    ok("свой лимит старшей закрывает только её и до сброса своего окна: рабочая модель и движок по умолчанию открыты", () => {
      assert.deepEqual([c.limitBlocked("fable"), c.limitBlocked("claude-fable-5-2"), c.limitBlocked("opus"), c.limitBlocked("haiku")], [true, true, false, false]);
      assert.equal(c.quota.ownUntil("claude", "Fable"), shortReset * 1000);
      assert.match(c.topProblem("fable") ?? "", /свой лимит Fable исчерпан/);
    });
    for (const r of [...c.runs.values()]) r.stop();
  }

  // ---------- После сброса очередь будится сама ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-quota-"));
    const projs = [{ id: "doc:quota", name: "Quota", path: dir }] as any[];
    const m = multiSdk();
    const c = new Control({ emit: () => undefined, projects: () => projs, ...emptyServices, settings: () => fakeSettings(), query: m.q, persist: false, reportGapMs: 0 });
    const w = c.startWorker({ projectId: "doc:quota", task: "Работа до отказа", model: "claude-haiku-5-5", mode: "default" });
    await tick();
    const ws = m.sessions[0]!;
    init(ws, "w-quota");
    // Сигнал квоты из потока запуска: срок через полторы секунды: на занятой машине статус ниже должен успеть прочитаться до сброса (адаптер пропускает сигнал как есть)
    ws.push({ type: "quota", signal: { rejected: true, scope: "all", untilMs: Date.now() + 1500, windows: [] } });
    reply(ws, say("Упёрся в лимит."));
    await endTurn(ws);
    c.sendRun(w.id, "Продолжай");
    await tick();
    const held = w.status;
    await until(() => w.status === "working", 6000);
    await tick();
    ok("после сброса отклонённого окна ждущий исполнитель стартует сам, без смены состояния других запусков", () => {
      assert.equal(held, "queued");
      assert.equal(w.status, "working");
      assert.equal(ws.prompts.at(-1), "Продолжай");
    });
    for (const r of [...c.runs.values()]) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- Свежесть замера: 97 % прошлой недели после сброса — «неизвестно» в ядре и панели ----------
  {
    const now = Date.parse("2026-12-12T12:00:00Z");
    const nextReset = Date.parse("2026-12-14T22:00:00Z"); // ближайший сброс, как его отдаёт readLimits
    const lastWeek = now - 6 * 86400e3; // до сброса 07.12 22:00
    const thisWeek = now - 3600e3;
    const base = { fiveHour: null, history: [], engines: [], guards: null, probe: { running: false, lastError: null, lastAt: null } };
    const old: Limits = { ...base, weekly: { pct: 97, at: lastWeek, source: "run" }, resetsAt: nextReset, models: [{ name: "Fable", pct: 97, at: lastWeek, source: "run", resetsAt: nextReset }] };
    const fresh: Limits = { ...base, weekly: { pct: 40, at: thisWeek, source: "run" }, resetsAt: nextReset, models: [{ name: "Fable", pct: 40, at: thisWeek, source: "run", resetsAt: nextReset }] };
    ok("замер из прошлой недели после сброса: ядро (weeklyPct, modelPct) и панель (fuel, modelFuel) говорят «неизвестно»; свежий — процент", () => {
      assert.deepEqual([weeklyPct(old, now), modelPct(old.models, "Fable", now)], [null, null]);
      assert.deepEqual([fuel(old, now)!.beforeReset, modelFuel(old, now)[0]!.beforeReset], [true, true]);
      assert.deepEqual([weeklyPct(fresh, now), modelPct(fresh.models, "Fable", now)], [40, 40]);
      assert.deepEqual([fuel(fresh, now)!.beforeReset, modelFuel(fresh, now)[0]!.beforeReset], [false, false]);
      // срока сброса нет: свеж неделю с замера
      assert.equal(weeklyPct({ weekly: { pct: 97, at: now - 8 * 86400e3, source: "desktop" }, resetsAt: null }, now), null);
      assert.equal(weeklyPct({ weekly: { pct: 50, at: now - 86400e3, source: "desktop" }, resetsAt: null }, now), 50);
      assert.equal(readingFresh({ window: "weekly", at: lastWeek, resetsAt: nextReset }, now), false);
    });
  }
}
