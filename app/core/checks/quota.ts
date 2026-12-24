// Квота подписок (core/quota.ts): отказ по лимиту и срок блокировки, свой лимит старшей модели, пробуждение очереди,
// свежесть замера в ядре и панели. События — через поток подменённого SDK и адаптер Claude (claudeQuota), без модели.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { claudeQuota } from "../engines/claude.ts";
import { modelPct, weeklyPct, type Limits } from "../limits.ts";
import { BACKOFF_MS, Quota, readingFresh, type QuotaSignal } from "../quota.ts";
import { fuel, modelFuel, probeNews, subscriptions, worstWindow } from "../../web/src/lib/derive.ts";
import { endTurn, fakeProjects, fakeSettings, init, multiSdk, ok, reply, say, tick, until } from "./kit.ts";

const MIN = 60e3;
const sec = (ms: number) => Math.floor(ms / 1000);

export async function quota() {
  // ---------- Срок блокировки по событию запуска (дефект Б) ----------
  {
    const { sessions, q } = multiSdk();
    const c = new Control({ emit: () => undefined, projects: () => fakeProjects, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(), query: q, persist: false, reportGapMs: 0 });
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

  // ---------- Отступ без срока: 15 минут, вдвое до часа; разрешённый запрос снимает ----------
  {
    let t = 1_000_000;
    const qt = new Quota(() => t);
    const blind: QuotaSignal = { rejected: true, scope: "all", untilMs: null, windows: [] };
    const steps: number[] = [];
    for (let i = 0; i < 4; i++) {
      qt.apply("claude", blind);
      steps.push((qt.engineUntil("claude") - t) / MIN);
      t = qt.engineUntil("claude") + 1;
    }
    qt.apply("claude", blind);
    const repeat = qt.engineUntil("claude");
    t += MIN;
    qt.apply("claude", blind);
    const sameTurn = qt.engineUntil("claude");
    const lifted = qt.apply("claude", { rejected: false, scope: "all", untilMs: null, windows: [] });
    qt.apply("claude", blind);
    const afterAllowed = (qt.engineUntil("claude") - t) / MIN;
    qt.apply("claude", { rejected: false, scope: "all", untilMs: null, windows: [] });
    qt.apply("claude", { ...blind, untilMs: t - 1 });
    ok("отказ без срока: 15, 30, 60, 60 минут подряд после пробуждения; повтор в том же блоке его не меняет; разрешённый запрос снимает блок и счёт; прошедший срок — как без срока", () => {
      assert.deepEqual(steps, [15, 30, 60, 60]);
      assert.equal(sameTurn, repeat);
      assert.equal(lifted, true);
      assert.equal(afterAllowed, 15);
      assert.equal(qt.engineUntil("claude") - t, BACKOFF_MS, "прошедший срок не открывает подписку сразу");
      assert.equal(qt.engineUntil("antigravity"), 0, "блок одного движка другой не держит");
    });
  }

  // ---------- После сброса очередь будится сама ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-quota-"));
    const projs = [{ id: "doc:quota", name: "Quota", path: dir }] as any[];
    const m = multiSdk();
    const c = new Control({ emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(), query: m.q, persist: false, reportGapMs: 0 });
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

  // ---------- Прогноз окна в панели: по первым минутам окна темпа ещё нет ----------
  {
    const H = 3600e3;
    const now = Date.parse("2026-12-12T12:00:00Z");
    // hours — сколько окна прошло к замеру, процент снят только что; одно и то же окно у Claude и у программы
    const both = [{ id: "claude", title: "Основная", on: true }, { id: "p", title: "Программа", on: true }];
    const limitsAt = (pct: number, hours: number) => {
      const resetsAt = now + (168 - hours) * H;
      return {
        weekly: { pct, at: now, source: "run" }, fiveHour: null, resetsAt, models: [], history: [], guards: null, probe: { running: false, lastError: null, lastAt: null },
        engines: [{ engine: "p", title: "Программа", account: "a", name: "П", guardPct: null, probe: { running: false, lastError: null, lastAt: null }, groups: [{ group: "g", models: ["m"], windows: [{ window: "weekly", label: "неделя", ms: 168 * H, pct, at: now, resetsAt, fresh: true, history: [] }] }] }],
      } as any;
    };
    const alarms = (pct: number, hours: number) => subscriptions(limitsAt(pct, hours), now, "Старшая", both).map((s) => [s.windows[0]!.alarm, s.windows[0]!.atReset]);
    ok("прогноз окна: в первую десятую окна его нет и тревоги тоже; дальше настоящий быстрый темп — тревога, ровный — нет", () => {
      assert.deepEqual(alarms(1, 0.67), [[null, null], [null, null]]);
      assert.deepEqual(alarms(3, 3), [[null, null], [null, null]]);
      assert.deepEqual(alarms(30, 24), [["fast", 210], ["fast", 210]]);
      assert.deepEqual(alarms(10, 24), [[null, 70], [null, 70]]);
    });
    ok("лимиты подписок: только включённые программы, порядок и имена — из списка ядра; группа без моделей к краю не считается", () => {
      const l = limitsAt(30, 24);
      const ids = (programs: typeof both) => subscriptions(l, now, "Старшая", programs).map((s) => s.name);
      assert.deepEqual(ids(both), ["Основная", "П"]);
      assert.deepEqual(ids([both[1]!, both[0]!]), ["П", "Основная"]);
      assert.deepEqual(ids([{ ...both[0]!, on: false }, both[1]!]), ["П"]);
      assert.deepEqual(ids([both[0]!, { ...both[1]!, on: false }]), ["Основная"]);
      assert.deepEqual(ids([]), []);
      const blind = { ...l, engines: [{ ...l.engines[0], groups: [{ ...l.engines[0].groups[0], models: [] }] }] };
      assert.equal(worstWindow(subscriptions(l, now, "Старшая", [both[1]!]))?.sub.id, "p");
      assert.equal(worstWindow(subscriptions(blind, now, "Старшая", [both[1]!])), null);
      // Замера нет или он из прошлой недели — ближайшим к краю окно не называется: сводка «Монитора» не покажет ни 0%, ни старый процент
      assert.equal(worstWindow(subscriptions({ ...l, weekly: null }, now, "Старшая", [both[0]!])), null);
      const past = { ...l, weekly: { ...l.weekly, at: now - 8 * 24 * 3600e3 }, resetsAt: now - 24 * 3600e3 };
      const [sub] = subscriptions(past, now, "Старшая", [both[0]!]);
      assert.deepEqual([sub!.windows[0]!.state, worstWindow([sub!])], ["expired", null]);
    });
    ok("порог лимита: выше общей недели Claude ждёт только то, что ядро начинает само, а карточку ставят свой лимит модели и подписки других программ", () => {
      const l = { ...limitsAt(30, 24), models: [{ name: "Старшая", pct: 30, at: now, source: "run", resetsAt: null }], guards: { weekly: 85, model: 80 } };
      const [plain, other] = subscriptions(l, now, "Старшая", both);
      const [week, own] = plain!.windows;
      assert.deepEqual([week!.guard, own!.guard], [85, 80]);
      assert.match(week!.above, /сводки встают на паузу, исполнители не продолжаются сами, а новые, кому модель не назвали, идут на лёгкой/);
      assert.doesNotMatch(week!.above, /клик|карточк|«да»/);
      assert.match(own!.above, /запуск на Старшая, который начинает сам Джарвис, ждёт твоего клика/);
      assert.match(other!.windows[0]!.above, /запуск на П, который начинает сам Джарвис, ждёт твоего клика/);
    });
    ok("«Уточнить»: выключенная программа ответ ядра не портит; сбой одной из двух — предупреждение с причиной, обеих — ошибка", () => {
      const l = limitsAt(30, 24);
      const down = { ...l, engines: [{ ...l.engines[0], probe: { running: false, lastError: "нет связи", lastAt: null } }] };
      const off = [{ ...both[0]!, on: false }, both[1]!];
      assert.deepEqual(probeNews(l, now, "Старшая", off, "программа выключена"), { tone: "lime", title: "Лимиты уточнены", detail: "П 30% (неделя)" });
      assert.equal(probeNews(l, now, "Старшая", both, null).tone, "lime");
      const half = probeNews(l, now, "Старшая", both, "таймаут");
      assert.deepEqual([half.tone, half.detail], ["amber", "Основная: таймаут · П 30% (неделя)"]);
      assert.equal(probeNews(down, now, "Старшая", both, null).tone, "amber");
      assert.equal(probeNews(down, now, "Старшая", off, null).tone, "coral");
      assert.equal(probeNews(down, now, "Старшая", both, "таймаут").tone, "coral");
    });
  }

  // Сигнал собирается в адаптере: сырое событие Claude Code до Run не доходит
  ok("адаптер Claude: окна под общими именами ядра, процент и срок в мс, своё окно с именем лимита", () => {
    const s = claudeQuota({ status: "allowed", unifiedWindows: { five_hour: { status: "allowed", utilization: 0.25, resetsAt: 2e9 }, seven_day: { utilization: 0.5 }, seven_day_overage_included: { status: "rejected", utilization: 1, resetsAt: 2e9 } } });
    assert.deepEqual(s.windows, [
      { id: "5h", usedPct: 25, resetsAtMs: 2e12, rejected: false },
      { id: "weekly", usedPct: 50, resetsAtMs: null, rejected: false },
      { id: "seven_day_overage_included", own: "Fable", usedPct: 100, resetsAtMs: 2e12, rejected: true },
    ]);
    assert.deepEqual(claudeQuota(null), { rejected: false, scope: "all", untilMs: null, windows: [] });
  });
}
