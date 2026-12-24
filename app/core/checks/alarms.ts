// Будильники ведущих (core/alarms.ts): порог по свежему и старому замеру, защёлка, отказ квоты как срабатывание, сброс,
// ступени замеров, циклы, срок жизни; в ядре — мягкая остановка только своих исполнителей на моделях окна, удержанные
// отчёты без хода, один ход после сброса на глубине gen + 1, реплика владельца забирает удержанное, отказы инструмента,
// карточка в «спрашивать всё», перезапуск, закрытие помощника. Подменённые часы, замеры и SDK: модель не зовётся.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { claude } from "../engines/claude.ts";
import type { Engine } from "../engines/types.ts";
import type { Tier } from "../engines/tiers.ts";
import { ALARM_CAPS, Alarms, PROBE_GAPS, RUN_MIN, findWindow, probeDue, resetSeen, thresholdHit, type Alarm, type AlarmHost } from "../alarms.ts";
import { fiveHourOf, limitWindows, quotaReadings, recordReadings, usageReadings, windowHas, type EngineLimitsView, type LimitWindow } from "../limits.ts";
import { handoffPack } from "../handoff.ts";
import { CARD_RULE, OWNER_WAKE, TIERS, ownWake } from "../policy.ts";
import { callTool } from "../tools/types.ts";
import { leadTools } from "../tools/lead.ts";
import { alarmRoutes } from "../routes/leads.ts";
import { askRoutes, endTurn, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, tick } from "./kit.ts";

const MIN = 60e3;
const T0 = Date.parse("2026-12-13T10:00:00Z");
const H5 = 5 * 3600e3;

/** Окно лимита программы cx для чистых проверок. */
const win = (o: Partial<LimitWindow> = {}): LimitWindow => ({ engine: "cx", group: "codex", window: "5h", label: "5 часов", models: ["cx/cx-mid"], pct: 60, at: T0, resetsAt: T0 + 3 * 3600e3, fresh: true, ...o });

/** Хост будильников с ручными часами и журналом вызовов. */
function fakeHost() {
  const s = { t: T0, ws: [win()] as LimitWindow[], quota: 0, busy: true, probeErr: null as string | null, wakeOk: true };
  const log = { measure: [] as [string, number][], stop: [] as { lead: string; models: readonly string[]; why: string; id: string }[], wake: [] as { id: string; body: string; quiet: boolean }[], release: [] as string[], note: [] as string[], notice: [] as string[] };
  const host: AlarmHost = {
    now: () => s.t,
    windows: () => s.ws,
    resolve: (m) => (m === "cx/tier:mid" || m === "cx/cx-mid" ? "cx/cx-mid" : null),
    engineOf: (m) => m.split("/")[0]!,
    ownLimit: () => null,
    quotaUntil: () => s.quota,
    busy: () => s.busy,
    measure: (e, g) => void log.measure.push([e, g]),
    probeError: () => s.probeErr,
    // Кого остановил бы хост: из трёх моделей — те, что входят в окно
    stop: (lead, has, why, id) => (log.stop.push({ lead, models: ["cx/cx-mid", "cx/cx-top", "claude-opus"].filter(has), why, id }), [{ id: "w1", title: "Фаза 2" }]),
    wake: (a, _t, body, quiet) => (log.wake.push({ id: a.id, body, quiet }), s.wakeOk),
    release: (id) => void log.release.push(id),
    note: (_l, text) => void log.note.push(text),
    notice: (_l, _tone, title, detail) => void log.notice.push(`${title}: ${detail}`),
    changed: () => undefined,
  };
  return { s, log, host };
}

/** Программа на подменённом SDK: исполнитель и ведущий, модели «cx-mid» и «cx-top». */
function fakeEngine(id: string, q: Engine["query"]): Engine {
  const tiers: Record<string, Tier> = { [`${id}-mid`]: "mid", [`${id}-top`]: "top" };
  return {
    id, title: "CX CLI", account: "CX",
    traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: false, projectRules: false },
    resolve: (n) => (n in tiers ? n : null),
    tierOf: (m) => tiers[m] ?? null,
    tierModel: (t) => Object.keys(tiers).find((m) => tiers[m] === t) ?? null,
    models: async () => Object.keys(tiers).map((m) => ({ id: m, title: m, hint: "", efforts: [], tier: tiers[m] })),
    efforts: () => [],
    available: async () => ({ ok: true }),
    query: q,
  };
}

export async function alarms() {
  // ---------- Чистые функции: порог, сброс, ступени замера ----------
  ok("порог: свежий замер не ниже порога — срабатывание; старый — нет; отказ квоты этого окна — срабатывание, чужого окна — нет", () => {
    assert.deepEqual(thresholdHit(85, win({ pct: 86 }), 0, T0), { pct: 86, resetsAt: T0 + 3 * 3600e3, refusal: false });
    assert.equal(thresholdHit(85, win({ pct: 84 }), 0, T0), null);
    assert.equal(thresholdHit(85, win({ pct: 97, fresh: false }), 0, T0), null, "старый замер порог не трогает");
    const until = T0 + 3 * 3600e3 + 2 * MIN;
    assert.deepEqual(thresholdHit(85, win({ pct: 70 }), until, T0), { pct: 70, resetsAt: T0 + 3 * 3600e3, refusal: true });
    assert.equal(thresholdHit(85, win({ pct: 70, resetsAt: T0 + 6 * 86400e3, window: "weekly" }), until, T0), null, "отказ пятичасового окна недельный будильник не трогает");
    assert.equal(thresholdHit(85, null, until, T0)?.refusal, true, "окна в замерах нет — отказ квоты всё равно срабатывание");
  });
  ok("сброс: замер новее срабатывания и срок сброса сдвинулся вперёд либо процент упал на 5 п.п.; старый замер и тот же срок — не сброс", () => {
    const hit = { at: T0, pct: 86, resetsAt: T0 + H5, runs: [] };
    assert.equal(resetSeen(hit, win({ at: T0 + H5 + MIN, resetsAt: T0 + 2 * H5, pct: 3 })), true);
    assert.equal(resetSeen(hit, win({ at: T0 + MIN, resetsAt: T0 + H5 + 20e3, pct: 90 })), false, "срок дрогнул на секунды — не сброс");
    assert.equal(resetSeen(hit, win({ at: T0 + MIN, resetsAt: null, pct: 80 })), true, "без срока — по падению процента");
    assert.equal(resetSeen(hit, win({ at: T0 + MIN, resetsAt: null, pct: 82 })), false);
    assert.equal(resetSeen(hit, win({ at: T0, resetsAt: T0 + 2 * H5, pct: 0 })), false, "замер не новее срабатывания");
    assert.equal(resetSeen(hit, null), false);
  });
  {
    const armed = (pct: number): Alarm => ({ id: "a", lead: "jarvis", gen: 0, note: "", createdAt: T0, expiresAt: T0 + 86400e3, cycles: 1, when: { kind: "window", model: "cx/cx-mid", window: "5h", pct }, engine: "cx", do: "pause", onReset: false, phase: "armed", fired: 0 });
    const latched: Alarm = { ...armed(85), phase: "latched", hit: { at: T0, pct: 86, resetsAt: T0 + H5, runs: [] } };
    ok("ступени замера: до порога больше 15 п.п. — 10 мин, 5–15 — 3 мин, меньше 5 — 90 с, на программе никто не работает — 15 мин; после срабатывания — срок + 30 с, дальше 2, 5 и по 10 мин", () => {
      assert.equal(probeDue(armed(85), win({ pct: 60 }), true)!.gap, PROBE_GAPS.far);
      assert.equal(probeDue(armed(85), win({ pct: 75 }), true)!.gap, PROBE_GAPS.near);
      assert.equal(probeDue(armed(85), win({ pct: 82 }), true)!.gap, PROBE_GAPS.edge);
      assert.equal(probeDue(armed(85), win({ pct: 82 }), false)!.gap, PROBE_GAPS.idle);
      assert.equal(probeDue(armed(85), win({ pct: 60 }), true)!.at, T0 + PROBE_GAPS.far, "замер моложе промежутка нового не просит");
      const steps = [T0, T0 + H5 + 30e3, T0 + H5 + 150e3, T0 + H5 + 450e3].map((at) => probeDue(latched, win({ at }), true)!.at - T0 - H5);
      assert.deepEqual(steps, [30e3, 150e3, 450e3, 1050e3]);
      assert.equal(probeDue({ ...latched, hit: { ...latched.hit!, resetsAt: null } }, win({ at: T0 }), true)!.at, T0 + 10 * MIN);
      assert.equal(probeDue({ ...armed(85), when: { kind: "time", atMs: T0 + H5 } }, null, true), null);
    });
  }

  // ---------- Модуль на ручных часах: остановка, защёлка, сброс, циклы, срок жизни, отказы ----------
  {
    const { s, log, host } = fakeHost();
    const al = new Alarms(host, null);
    const set = (inp: Record<string, unknown>, lead = "jarvis", gen = 0) => al.set(lead, gen, inp as any);
    const unknown = set({ model: "cx/cx-mid", window: "weekly", pct: 85 });
    const twoConds = set({ model: "cx/cx-mid", window: "5h", pct: 85, inMin: 30 });
    const soon = set({ inMin: 3 });
    const pauseByTime = set({ inMin: 30, do: "pause" });
    const badModel = set({ model: "zz/zz", window: "5h", pct: 85 });
    const r = set({ model: "cx/tier:mid", window: "5 часов", pct: 85, do: "pause", note: "мастерская: стоп на 85" });
    const a = r.alarm!;
    ok("постановка: окно по подписи («5 часов») и модели по ссылке уровня; отказы словами — неизвестное окно со списком окон, два условия, ближе 5 минут, pause по времени, неизвестная модель", () => {
      assert.equal(r.ok, true, r.text);
      assert.deepEqual(a.when, { kind: "window", model: "cx/cx-mid", window: "5h", pct: 85 });
      assert.equal(a.engine, "cx");
      assert.match(r.text, /сейчас 60 %/);
      assert.match(unknown.text, /нет замеренного окна «weekly».*Окна лимита: cx · группа «codex» \(модели cx\/cx-mid\) · window «5h» — 60 %/);
      assert.match(twoConds.text, /ровно одно/);
      assert.match(soon.text, /не ближе чем через 5 минут/);
      assert.match(pauseByTime.text, /только с порогом окна/);
      assert.match(badModel.text, /Модель «zz\/zz» не найдена/);
      assert.ok([unknown, twoConds, soon, pauseByTime, badModel].every((x) => !x.ok));
    });
    // Старый замер выше порога — молчит; замер просится по ступени
    s.ws = [win({ pct: 97, fresh: false, at: T0 - 6 * 3600e3 })];
    s.t = T0 + MIN;
    al.tick();
    const quietOnStale = log.stop.length;
    const askedStale = log.measure.slice();
    // Свежий 86 %: остановка, защёлка; второй замер выше — второго срабатывания нет
    s.ws = [win({ pct: 86, at: s.t })];
    al.tick();
    s.t += MIN;
    s.ws = [win({ pct: 93, at: s.t })];
    al.tick();
    ok("порог: старый замер 97 % молчит (замер просится); свежий 86 % — мягкая остановка своих на моделях группы, защёлка: 93 % второго срабатывания не даёт; хода у порога нет", () => {
      assert.equal(quietOnStale, 0);
      assert.deepEqual(askedStale, [["cx", PROBE_GAPS.near]]);
      assert.equal(log.stop.length, 1);
      assert.deepEqual(log.stop[0], { lead: "jarvis", models: ["cx/cx-mid"], why: "окно «5 часов» — 86 % при пороге 85 %", id: a.id });
      assert.equal(a.phase, "latched");
      assert.deepEqual(a.hit?.runs, [{ id: "w1", title: "Фаза 2" }]);
      assert.equal(log.wake.length, 0, "у порога ведущий не будится");
      assert.match(log.note.at(-1)!, /остановил мягко 1: #\/r\/w1 «Фаза 2».*разбужу после сброса окна около/);
      assert.equal(al.holds(a.id), true);
    });
    // Сброс: срок сдвинулся вперёд
    s.t = T0 + 3 * 3600e3 + MIN;
    s.ws = [win({ pct: 2, at: s.t, resetsAt: s.t + H5 })];
    al.tick();
    ok("сброс подтверждён: один ход ведущего с перечнем остановленных и путём продолжения, удержанные отпущены, будильник отработал", () => {
      assert.equal(log.wake.length, 1);
      assert.match(log.wake[0]!.body, /^\[Ход по будильнику, без владельца\] Будильник [\w-]+: окно «5 часов» модели cx\/cx-mid сброшено — сейчас 2 %/);
      assert.match(log.wake[0]!.body, /остановило твоих исполнителей: #\/r\/w1 «Фаза 2».*message_worker.*continueOf/s);
      assert.match(log.wake[0]!.body, /Твоя заметка при постановке: «мастерская: стоп на 85»/);
      assert.equal(log.wake[0]!.quiet, false);
      assert.deepEqual(log.release, [a.id]);
      assert.equal(a.phase, "done");
      assert.equal(al.holds(a.id), false);
    });

    // Отказ квоты как срабатывание; циклы: после сброса снова взведён
    log.stop.length = 0;
    log.wake.length = 0;
    const c2 = set({ model: "cx/cx-mid", window: "5h", pct: 99, do: "pause", cycles: 2 }).alarm!;
    s.quota = s.t + H5 - 30e3;
    al.tick();
    const byRefusal = c2.phase;
    s.quota = 0;
    s.t += H5;
    s.ws = [win({ pct: 1, at: s.t, resetsAt: s.t + H5 })];
    al.tick();
    ok("отказ квоты этого окна — срабатывание без замера процента; после сброса будильник с двумя циклами снова взведён", () => {
      assert.equal(byRefusal, "latched");
      assert.match(log.stop[0]!.why, /программа отказала по квоте окна «5 часов»/);
      assert.equal(log.wake.length, 1);
      assert.match(log.wake[0]!.body, /Будильник снова взведён \(циклов осталось 1\)/);
      assert.equal(c2.phase, "armed");
      assert.equal(c2.hit, undefined);
    });
    al.cancel(c2.id, null);

    // Разбудить на пороге без остановки; по времени; сброс; срок жизни; потолок вкладки
    log.wake.length = 0;
    const wk = set({ model: "cx/cx-mid", window: "5h", pct: 50, note: "проверь фазу" }).alarm!;
    const tm = set({ inMin: 10, note: "сверь сборку" }).alarm!;
    const rs = set({ model: "cx/cx-mid", window: "5h", reset: true }).alarm!;
    const capped = set({ inMin: 60 });
    const capped2 = set({ inMin: 60 });
    // срок сброса прежний: будильник на сброс молчит, порог 50 % пройден
    const base = s.ws[0]!.resetsAt!;
    s.t += 11 * MIN;
    s.ws = [win({ pct: 55, at: s.t, resetsAt: base })];
    al.tick();
    const wakes = log.wake.map((w) => w.id);
    s.t += H5;
    s.ws = [win({ pct: 4, at: s.t, resetsAt: base + H5 })];
    al.tick();
    ok("разбудить на пороге — ход сразу, будильник отработал; по времени — ход в срок; на сброс — ход после сдвига срока; пятый будильник вкладки — отказ", () => {
      assert.equal(wk.phase, "done");
      assert.deepEqual(wakes.sort(), [tm.id, wk.id].sort());
      assert.equal(tm.phase, "done");
      assert.equal(rs.phase, "done");
      assert.equal(log.wake.filter((w) => w.id === rs.id).length, 1);
      assert.match(log.wake.find((w) => w.id === rs.id)!.body, /окно «5 часов» модели cx\/cx-mid сброшено — сейчас 4 %/);
      assert.equal(capped.ok, true, capped.text);
      assert.match(capped2.text, /^У вкладки уже 4 взведённых будильника/);
    });
    const ex = set({ model: "cx/cx-mid", window: "5h", pct: 99, ttlHours: 1 }).alarm!;
    s.t = ex.expiresAt + 1;
    al.tick();
    ok("срок жизни истёк — будильник закрыт с заметкой и уведомлением, хода нет", () => {
      assert.equal(ex.phase, "expired");
      assert.match(log.note.at(-1)!, /истёк/);
      assert.match(log.notice.at(-1)!, /^Будильник истёк/);
    });
    // Окно пропало из замеров: заметка через 30 минут, один раз; программа молчит час — уведомление владельцу
    const ms = set({ model: "cx/cx-mid", window: "5h", pct: 99 }).alarm!;
    s.ws = [];
    s.probeErr = "Программа не отдала остаток лимита";
    al.tick();
    s.t += 31 * MIN;
    al.tick();
    al.tick();
    s.t += 31 * MIN;
    al.tick();
    ok("окна нет в замерах 30 минут — одна заметка ведущему; программа не отвечает на замер час — одно уведомление владельцу", () => {
      assert.equal(log.note.filter((n) => n.includes(`Будильник ${ms.id}: окна «5 часов»`)).length, 1);
      assert.equal(log.notice.filter((n) => n.startsWith("Будильник без замеров")).length, 1);
    });
    ok("потолки — константы: 4 на вкладку, 12 всего, 6 циклов, 7 дней, не ближе 5 минут", () =>
      assert.deepEqual([ALARM_CAPS.perLead, ALARM_CAPS.total, ALARM_CAPS.cycles, ALARM_CAPS.ttlHours, ALARM_CAPS.minAheadMs], [4, 12, 6, 168, 5 * MIN]));
  }

  // ---------- Перезапуск: фаза сохранена, повторного срабатывания нет, просроченный по времени — без хода ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-alarms-"));
    const file = path.join(dir, "alarms.json");
    const a1 = new Alarms(fakeHost().host, file);
    a1.start();
    const one = fakeHost();
    const al = new Alarms(one.host, file);
    al.start();
    const latched = al.set("jarvis", 0, { model: "cx/cx-mid", window: "5h", pct: 50, do: "pause" }).alarm!;
    const timed = al.set("jarvis", 0, { inMin: 30 }).alarm!;
    const two = fakeHost();
    two.s.t = T0 + 40 * MIN;
    const back = new Alarms(two.host, file);
    // до start (ведущие ещё не восстановлены) тик ничего не делает
    back.tick();
    const beforeStart = two.log.wake.length;
    back.start();
    back.tick();
    ok("перезапуск: защёлкнутый будильник остаётся защёлкнутым без второй остановки; просроченный по времени ложится ведущему без хода; до start тика нет", () => {
      assert.equal(latched.phase, "latched");
      assert.equal(beforeStart, 0);
      assert.equal(back.get(latched.id)!.phase, "latched");
      assert.equal(two.log.stop.length, 0);
      assert.deepEqual(two.log.wake.map((w) => [w.id, w.quiet]), [[timed.id, true]]);
      assert.match(two.log.wake[0]!.body, /прошло, пока ядро Jarvis было выключено/);
      assert.equal(back.get(timed.id)!.phase, "done");
    });
    fs.writeFileSync(file, "{битый");
    const broken = new Alarms(fakeHost().host, file);
    ok("битый файл будильников — пустой список и причина словами, ядро не падает", () => {
      assert.equal(broken.all().length, 0);
      assert.match(broken.problem ?? "", /^Файл будильников не прочитан/);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- В ядре: мягкая остановка, удержанные отчёты, ход после сброса, инструмент, карточка, закрытие ----------
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-alarms-core-"));
    const proj = path.join(root, "proj");
    fs.mkdirSync(proj);
    const proj2 = path.join(root, "proj2");
    fs.mkdirSync(proj2);
    // у помощника своя папка: в общей его исполнитель ждал бы чужого (захват папки)
    const projs = [{ id: "doc:al", name: "Al", path: proj, kind: "documents", status: "active" }, { id: "doc:al2", name: "Al2", path: proj2, kind: "documents", status: "active" }] as any[];
    const cs = multiSdk();
    const xs = multiSdk();
    let reading = { pct: 60, at: Date.now(), resetsAt: Date.now() + 3 * 3600e3 };
    const views = (): EngineLimitsView[] => [
      { engine: "cx", title: "CX CLI", account: "CX", name: "CX", guardPct: 95, probe: { running: false, lastError: null, lastAt: reading.at }, groups: [{ group: "codex", models: ["cx/cx-mid"], windows: [{ window: "5h", label: "5 часов", ms: H5, pct: reading.pct, at: reading.at, resetsAt: reading.resetsAt, fresh: true, history: [] }] }] },
    ];
    const measured: [string, number][] = [];
    const notices: any[] = [];
    const settings = fakeSettings({ engines: { cx: { on: true } }, autoChainLimit: 2 });
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, onNotice: (n) => void notices.push(n), query: cs.q, engines: [claude({ query: cs.q }), fakeEngine("cx", xs.q)], persist: false, reportGapMs: 0,
      engineLimits: views, measureLimits: (id, gap) => void measured.push([id, gap]), outboxFile: path.join(root, "box.json"),
    });
    await c.models();
    const fri = c.createLead({ name: "Мастерская", model: "claude-sonnet-5-5", projectIds: ["doc:al2"] });
    const talk = () => cs.sessions.filter((s) => s.options?.mcpServers?.jarvis);
    const j = c.sendJarvis("Начнём");
    await tick();
    const js = talk()[0]!;
    init(js, "j-al");
    const tools = jarvisTools(js);
    const text = (r: any) => r.content[0].text as string;
    // Свой исполнитель на cx, свой на Claude, исполнитель помощника на cx
    const mine = c.startWorker({ projectId: "doc:al", task: "Фаза 2 мастерской", model: "cx/cx-mid", mode: "default", role: "work", parentRunId: j.id });
    const other = c.startWorker({ projectId: "doc:al", task: "Сводка на Claude", model: "claude-haiku-5-5", mode: "default", role: "work", parentRunId: j.id });
    const foreign = c.startWorker({ projectId: "doc:al2", task: "Чужая фаза", model: "cx/cx-mid", mode: "default", role: "work", lead: fri.id, parentRunId: c.leadsView().find((l) => l.id === fri.id)!.runId ?? "x" });
    await tick();
    for (const [i, s] of xs.sessions.entries()) init(s, `x-${i}`);
    const set = text(await tools.alarm.handler({ action: "set", model: "cx/tier:mid", window: "5h", pct: 85, do: "pause", note: "стоп мастерской" }, {}));
    const id = /Будильник ([\w-]+) поставлен/.exec(set)?.[1] ?? "";
    reply(js, say("Будильник стоит."));
    await endTurn(js);
    const jarvisTurns = js.prompts.length;
    // Порог: свежий замер 88 %
    reading = { pct: 88, at: Date.now(), resetsAt: Date.now() + 3 * 3600e3 };
    c.alarms.tick();
    await tick();
    const mineSession = xs.sessions.find((s) => s.prompts[0]?.includes("Фаза 2 мастерской"))!;
    const foreignSession = xs.sessions.find((s) => s.prompts[0]?.includes("Чужая фаза"))!;
    ok("порог в ядре: мягко остановлен только свой исполнитель на модели окна — сообщением ядра и отметкой; Claude и исполнитель помощника не тронуты; Джарвис хода не получил", () => {
      assert.match(set, /^Будильник [\w-]+ поставлен: окно «5 часов» модели cx\/cx-mid ≥ 85 %/);
      assert.equal(mine.softStop?.kind, "limit");
      assert.equal(mine.softStop?.alarm, id);
      assert.match(mineSession.prompts.at(-1) ?? "", /^Пауза от ядра Jarvis \(будильник ведущего\): окно «5 часов» — 88 % при пороге 85 %\..*Ведущий продолжит тебя после сброса лимита/);
      assert.equal(other.softStop, null);
      assert.equal(foreign.softStop, null);
      assert.equal(foreignSession.prompts.length, 1);
      assert.equal(js.prompts.length, jarvisTurns);
      assert.ok(notices.some((n) => /^Будильник: остановлено 1/.test(n.title)));
    });
    // Исполнитель отчитался: отчёт удержан, хода нет
    reply(mineSession, say("Закоммитил фазу 2 наполовину, осталось: экспорт."));
    await endTurn(mineSession);
    await tick();
    const held = c.jarvis().items.filter((x) => x.k === "report");
    ok("отчёт остановленного удержан: лежит в ленте ведущего с пометкой ожидания сброса, хода не начинает; шапка называет остановку", () => {
      assert.equal(js.prompts.length, jarvisTurns);
      assert.equal(held.length, 1);
      const it = held[0] as any;
      assert.match(it.wait?.why ?? "", /после сброса лимита \(будильник\)/);
      assert.match(it.text, /остановлен мягко по просьбе ядра \(окно «5 часов» — 88 % при пороге 85 %\)/);
    });
    // Сброс: срок сдвинулся
    reading = { pct: 3, at: Date.now() + 1000, resetsAt: Date.now() + 4 * 3600e3 };
    c.alarms.tick();
    await tick();
    const wakePrompt = js.prompts.at(-1) ?? "";
    const depth = c.leads.senior.turnDepth;
    ok("сброс в ядре: ровно один ход Джарвиса на глубине gen + 1 — с ходом по будильнику и удержанным отчётом вместе", () => {
      assert.equal(js.prompts.length, jarvisTurns + 1);
      assert.match(wakePrompt, /\[Ход по будильнику, без владельца\]/);
      assert.match(wakePrompt, /Закоммитил фазу 2 наполовину/);
      assert.match(wakePrompt, /#\/r\/[\w-]+ «Фаза 2 мастерской»/);
      assert.equal(depth, 1);
      assert.equal(c.alarms.get(id)!.phase, "done");
    });
    reply(js, say("Продолжаю фазу 2."));
    await endTurn(js);

    // Реплика владельца забирает удержанный отчёт раньше сброса
    const set2 = text(await tools.alarm.handler({ action: "set", model: "cx/cx-mid", window: "5h", pct: 50, do: "pause" }, {}));
    c.sendRun(mine.id, "Продолжай экспорт");
    await tick();
    const cleared = mine.softStop;
    const id2 = /Будильник ([\w-]+) поставлен/.exec(set2)?.[1] ?? "";
    reading = { pct: 60, at: Date.now() + 2000, resetsAt: Date.now() + 4 * 3600e3 };
    c.alarms.tick();
    await tick();
    reply(mineSession, say("Экспорт начат, сохранил."));
    await endTurn(mineSession);
    await tick();
    const before = js.prompts.length;
    c.sendJarvis("Как там мастерская?");
    await tick();
    ok("реплика владельца забирает удержанный отчёт раньше сброса; новое сообщение исполнителю сняло прежнюю отметку остановки", () => {
      assert.equal(cleared, null);
      assert.match(set2, /поставлен/);
      assert.equal(c.alarms.get(id2)!.phase, "latched");
      assert.equal(js.prompts.length, before + 1);
      assert.match(js.prompts.at(-1)!, /Экспорт начат, сохранил\./);
    });
    reply(js, say("Всё идёт."));
    await endTurn(js);

    // Отказы инструмента: закрытая цепочка, утренний обход, чужой будильник; карточка в «спрашивать всё»
    c.leads.senior.setDepthForChecks(2);
    const chainNo = text(await tools.alarm.handler({ action: "set", inMin: 30 }, {}));
    c.leads.senior.setDepthForChecks(0);
    const alarmTool = leadTools(true).find((t) => t.name === "alarm")!;
    const morning = await callTool(alarmTool, { action: "list" } as any, { run: c.jarvis(), lead: c.leads.senior, morning: true, signal: new AbortController().signal, callId: "x", host: c as any });
    const friAlarm = c.alarms.set(fri.id, 0, { inMin: 30 }).alarm!;
    const notMine = text(await tools.alarm.handler({ action: "cancel", id: friAlarm.id }, {}));
    const gate = (input: Record<string, unknown>) => (c as any).jarvisGate("mcp__jarvis__alarm", input, false, c.leads.senior);
    const delegate = gate({ action: "set", inMin: 30 });
    settings.autonomy = "propose";
    const card = gate({ action: "set", model: "cx/cx-mid", window: "5h", pct: 85, do: "pause" });
    const listNoCard = gate({ action: "list" });
    settings.autonomy = "delegate";
    ok("отказы: в ходе с исчерпанной автоцепочкой будильник не ставится; в утреннем обходе — отказ словами; чужой будильник не снять. «Спрашивать всё» — карточка владельца на постановку (на любом уровне допуска), список без карточки; в «делегирует» карточки нет", () => {
      assert.match(chainNo, /^Лимит автоцепочки исчерпан/);
      assert.deepEqual(morning, { ok: false, text: "В утреннем обходе будильники не ставятся и не снимаются: владельца рядом нет. Что стоит отследить, напиши в сводке." });
      assert.match(notMine, /не найден среди твоих/);
      assert.equal(delegate?.card, undefined);
      assert.equal(card?.card?.rule, CARD_RULE.alarm);
      assert.match(card?.card?.detail ?? "", /мягко остановить исполнителей/);
      assert.equal(listNoCard?.card, undefined);
      assert.deepEqual(TIERS[CARD_RULE.alarm], { normal: "card", auto: "card", turbo: "card" });
    });

    // Свой pause_worker без тревоги памяти; закрытие помощника снимает его будильники
    const own = text(await tools.pause_worker.handler({ runId: other.id, why: "смена плана" }, {}));
    c.closeLead(fri.id, true);
    ok("pause_worker своего исполнителя — мягкая остановка без тревоги памяти, с причиной; закрытие помощника снимает его будильники", () => {
      assert.match(own, /^На паузе: .*Сводка на Claude/);
      assert.equal(other.softStop?.kind, "lead");
      assert.match(other.softStop?.why ?? "", /просит Джарвис: смена плана/);
      assert.equal(c.alarms.get(friAlarm.id)!.phase, "cancelled");
    });
    // Замер окна старше промежутка: будильник просит новый у программы окна (служебный вызов, модель не зовётся)
    const askedBefore = measured.length;
    reading = { pct: 10, at: Date.now() - 20 * MIN, resetsAt: Date.now() + 4 * 3600e3 };
    c.alarms.set("jarvis", 0, { model: "cx/cx-mid", window: "5h", pct: 99 });
    ok("замер старше промежутка — будильник просит новый у программы своего окна; свежий — не просит", () => {
      assert.equal(askedBefore, 0, "замеры моложе промежутка нового не просили");
      assert.deepEqual(measured.at(-1)?.[0], "cx");
    });
    for (const r of [...c.runs.values()]) r.stop();

    // Перезапуск ядра: будильник по времени, просроченный за простой, ложится Джарвису в ленту без хода и уходит с репликой
    const file = path.join(root, "alarms.json");
    const overdue: Alarm = { id: "late0001", lead: "jarvis", gen: 0, note: "сверь печать", createdAt: Date.now() - 3600e3, expiresAt: Date.now() + 3600e3, cycles: 1, when: { kind: "time", atMs: Date.now() - 60e3 }, engine: null, do: "wake", onReset: false, phase: "armed", fired: 0 };
    fs.writeFileSync(file, JSON.stringify({ alarms: [overdue] }));
    const rs = multiSdk();
    const c2 = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, query: rs.q, persist: false, reportGapMs: 0, alarmsFile: file, outboxFile: path.join(root, "box2.json"),
    });
    c2.alarms.tick();
    const beforeStart = c2.alarms.get("late0001")!.phase;
    c2.restoreAll([]);
    await tick();
    const lying = c2.jarvis().items.find((x) => x.k === "report") as any;
    const idleTalks = rs.sessions.filter((s) => s.options?.mcpServers?.jarvis).length;
    c2.sendJarvis("Я вернулся");
    await tick();
    const first = rs.sessions.find((s) => s.options?.mcpServers?.jarvis)?.prompts[0] ?? "";
    ok("перезапуск в ядре: тик до восстановления ведущих молчит; просроченный будильник — элемент в ленте Джарвиса с пометкой, без хода; уходит с первой репликой владельца", () => {
      assert.equal(beforeStart, "armed");
      assert.match(lying?.wait?.why ?? "", /пока ядро было выключено/);
      assert.equal(idleTalks, 0);
      assert.match(first, /Сработали твои будильники.*время .* прошло, пока ядро Jarvis было выключено.*«сверь печать»/s);
      assert.equal(c2.alarms.get("late0001")!.phase, "done");
    });
    for (const r of [...c2.runs.values()]) r.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }

  await phase3();
  await phase4();
}

/**
 * Фаза 4: будильник исполнителя для себя (wake_me). Модуль на ручных часах — границы, замена, срабатывание, снятие,
 * перезапуск; политика в обе стороны; в ядре — ход без отчёта, пробуждение, отчёт с отложенным текстом, снятие
 * сообщением, остановкой и владельцем.
 */
async function phase4() {
  // ---------- Модуль ----------
  {
    const { s, log, host } = fakeHost();
    const freed: string[] = [];
    const al = new Alarms({ ...host, runFreed: (id) => void freed.push(id) }, null);
    const w = { id: "w1", title: "Сборка" };
    const zero = al.setForRun("jarvis", w, { inMin: 0 });
    const huge = al.setForRun("jarvis", w, { inMin: RUN_MIN.max + 1 });
    const first = al.setForRun("jarvis", w, { inMin: 30, note: "проверь CI" }).alarm!;
    const second = al.setForRun("jarvis", w, { inMin: 10, note: "проверь CI раньше" });
    // будильники исполнителей не занимают места ведущего: четыре своих он ставит как раньше
    const leadOk = [1, 2, 3, 4].map((i) => al.set("jarvis", 0, { inMin: 30 + i }).ok);
    s.t += 9 * MIN;
    al.tick();
    const early = log.wake.length;
    s.t += 2 * MIN;
    al.tick();
    ok("будильник исполнителя: от 1 до 720 минут, один на запуск (новый снимает прежний), место ведущего не занимает; до срока молчит, в срок будит сам запуск сообщением с заметкой", () => {
      assert.deepEqual([zero.ok, huge.ok], [false, false]);
      assert.match(zero.text, /inMin — от 1 до 720/);
      assert.equal(first.phase, "cancelled");
      assert.match(second.text, /прежний [\w-]+ снят/);
      assert.deepEqual(leadOk, [true, true, true, true]);
      assert.equal(early, 0);
      assert.equal(log.wake.length, 1);
      assert.match(log.wake[0]!.body, /^\[Ядро Jarvis: твой будильник [\w-]+\] Время пришло.*Твоя заметка: «проверь CI раньше»/);
      assert.equal(log.wake[0]!.quiet, false);
      assert.equal(al.ofRun("w1"), null);
    });
    const third = al.setForRun("jarvis", { id: "w2", title: "Выкладка" }, { inMin: 20 }).alarm!;
    al.cancel(third.id, null);
    const byRun = al.setForRun("jarvis", { id: "w3", title: "Очередь" }, { inMin: 20 }).alarm!;
    const dropped = al.dropRun("w3", "исполнителю написали раньше срока");
    ok("снятие: владелец или ведущий — отложенный отчёт исполнителя уходит ведущему (runFreed); сообщение или остановка (dropRun) — без этого, исполнитель и так работает", () => {
      assert.deepEqual(freed, ["w2"]);
      assert.equal(dropped, true);
      assert.equal(byRun.phase, "cancelled");
      assert.equal(al.dropRun("w3", "ещё раз"), false);
    });
    // Машина спала и проснулась на два часа позже срока, когда срок жизни будильника уже вышел
    const slept = al.setForRun("jarvis", { id: "w6", title: "Рендер" }, { inMin: 10 }).alarm!;
    const sleepAt = log.wake.length;
    s.t += 130 * MIN;
    al.tick();
    ok("сон машины дольше часа после срока: будильник исполнителя будит его, а не истекает", () => {
      assert.equal(slept.phase, "done");
      assert.ok(log.wake.slice(sleepAt).some((w) => w.id === slept.id && !w.quiet));
    });
    // Перезапуск: проспанный за простой — строка ведущему без хода; не наступивший — ждёт и будит запуск
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-alarms-f4-"));
    const file = path.join(dir, "alarms.json");
    const one = fakeHost();
    const a1 = new Alarms(one.host, file);
    a1.start();
    const late = a1.setForRun("jarvis", { id: "w4", title: "Генерация" }, { inMin: 10, note: "забери картинки" }).alarm!;
    const later = a1.setForRun("jarvis", { id: "w5", title: "Сборка" }, { inMin: 60 }).alarm!;
    const two = fakeHost();
    two.s.t = T0 + 20 * MIN;
    const back = new Alarms(two.host, file);
    back.start();
    two.s.t = T0 + 61 * MIN;
    back.tick();
    fs.rmSync(dir, { recursive: true, force: true });
    ok("перезапуск: проспанный за простой будильник исполнителя — строка ведущему без хода (quiet) с путём через message_worker; будильник после простоя будит запуск в срок", () => {
      assert.deepEqual(two.log.wake.map((x) => [x.id, x.quiet]), [[late.id, true], [later.id, false]]);
      assert.match(two.log.wake[0]!.body, /Исполнитель #\/r\/w4 «Генерация» ждал своего будильника.*«забери картинки».*ядро Jarvis в это время было выключено.*message_worker/);
    });
    ok("будильник исполнителя — правило без карточки только для инструмента, который дало ядро: ownWake в обе стороны", () => {
      assert.equal(ownWake(OWNER_WAKE, { kind: "worker", ownerWake: true }), true);
      assert.deepEqual([ownWake(OWNER_WAKE, { kind: "worker" }), ownWake(OWNER_WAKE, { kind: "jarvis", ownerWake: true }), ownWake("mcp__owner__survey", { kind: "worker", ownerWake: true })], [false, false, false]);
    });
  }

  // ---------- В ядре ----------
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-alarms-f4c-"));
    const projs = ["a", "b", "c", "d"].map((n) => {
      const p = path.join(root, n);
      fs.mkdirSync(p);
      return { id: `doc:w${n}`, name: `W${n}`, path: p, kind: "documents", status: "active" };
    }) as any[];
    const cs = multiSdk();
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ autoChainLimit: 2 }), query: cs.q, persist: false, reportGapMs: 0, outboxFile: path.join(root, "box.json"),
    });
    const j = c.sendJarvis("Начнём");
    await tick();
    const js = cs.sessions.find((x) => x.options?.mcpServers?.jarvis)!;
    init(js, "j-f4");
    reply(js, say("Начинаю."));
    await endTurn(js);
    const text = (r: any) => r.content[0].text as string;
    const start = async (p: string, task: string) => {
      const r = c.startWorker({ projectId: p, task, model: "claude-haiku-5-5", mode: "default", role: "work", parentRunId: j.id });
      await tick();
      const s = cs.sessions.find((x) => x.prompts[0]?.includes(task))!;
      init(s, `w-${p}`);
      return { r, s, wake: s.options.mcpServers.owner.instance._registeredTools.wake_me };
    };
    const signal = () => ({ signal: new AbortController().signal });
    const a = await start("doc:wa", "Дождись сборки в CI");
    const canUse = await a.s.options.canUseTool(OWNER_WAKE, { inMin: 15 }, signal());
    const subHook = await a.s.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: OWNER_WAKE, tool_input: { inMin: 15 }, agent_id: "sub-1" });
    const set = text(await a.wake.handler({ inMin: 15, note: "проверь статус CI" }, {}));
    const id = /Будильник ([\w-]+) поставлен/.exec(set)?.[1] ?? "";
    reply(a.s, say("Запушил, CI идёт, жду результата."));
    await endTurn(a.s);
    await tick();
    const turns = js.prompts.length;
    const reportsBefore = c.jarvis().items.filter((x) => x.k === "report").length;
    const list = text(await jarvisTools(js).list_workers.handler({}, {}));
    const chip = c.alarms.view().find((x) => x.id === id);
    ok("исполнитель поставил будильник: вызов без карточки (субагенту — отказ), ход отчёта ведущему не дал, ведущий видит ожидание в list_workers и в будильниках вкладки (чип панели)", () => {
      assert.equal(canUse.behavior, "allow");
      assert.equal(subHook.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(set, /^Будильник [\w-]+ поставлен: ядро напишет тебе в/);
      assert.equal(js.prompts.length, turns);
      assert.equal(reportsBefore, 0);
      assert.match(a.r.doing ?? "", /^ждёт своего будильника · .* · проверь статус CI$/);
      assert.match(list, new RegExp(`#/r/${a.r.id} .*ждёт своего будильника`));
      assert.match(list, new RegExp(`Твои будильники:\\n- ${id} · исполнитель #/r/${a.r.id} «[^»]+» проснётся в`));
      assert.equal(chip?.lead, "jarvis");
      assert.equal(chip?.run?.id, a.r.id);
    });
    // Срок пришёл: ядро пишет исполнителю, его итог уходит ведущему вместе с текстом отложенного хода
    (c.alarms.get(id)!.when as { atMs: number }).atMs = Date.now() - 1;
    c.alarms.tick();
    await tick();
    const wakePrompt = a.s.prompts.at(-1) ?? "";
    reply(a.s, say("CI зелёный, задача закончена."));
    await endTurn(a.s);
    await tick();
    const report = js.prompts.at(-1) ?? "";
    ok("в срок ядро будит исполнителя сообщением с его заметкой; отчёт ведущему после пробуждения несёт и отложенный ход, и итог", () => {
      assert.match(wakePrompt, /твой будильник .*Твоя заметка: «проверь статус CI»/);
      assert.equal(js.prompts.length, turns + 1);
      assert.match(report, /Запушил, CI идёт, жду результата\.[\s\S]*CI зелёный, задача закончена\./);
      assert.equal(a.r.doing, null);
    });
    reply(js, say("Принял."));
    await endTurn(js);

    // Сообщение раньше срока снимает будильник; остановка снимает; снятие владельцем отдаёт отложенный отчёт
    const b = await start("doc:wb", "Жди выкладку");
    const bSet = text(await b.wake.handler({ inMin: 30 }, {}));
    const bId = /Будильник ([\w-]+) поставлен/.exec(bSet)?.[1] ?? "";
    reply(b.s, say("Выкладка идёт."));
    await endTurn(b.s);
    c.sendRun(b.r.id, "Не жди, проверь сейчас");
    await tick();
    const cc = await start("doc:wc", "Жди генерацию");
    const cId = /Будильник ([\w-]+) поставлен/.exec(text(await cc.wake.handler({ inMin: 30 }, {})))?.[1] ?? "";
    reply(cc.s, say("Генерация идёт."));
    await endTurn(cc.s);
    c.stopRun(cc.r.id);
    const d = await start("doc:wd", "Жди очередь");
    const dId = /Будильник ([\w-]+) поставлен/.exec(text(await d.wake.handler({ inMin: 30 }, {})))?.[1] ?? "";
    reply(d.s, say("Стою в очереди, позиция 4."));
    await endTurn(d.s);
    await tick();
    const beforeCancel = js.prompts.length;
    c.alarms.cancel(dId, null);
    await tick();
    ok("сообщение исполнителю раньше срока будит его и снимает будильник; остановка снимает; снятие владельцем — отложенный отчёт сразу уходит ведущему", () => {
      assert.equal(c.alarms.get(bId)!.phase, "cancelled");
      assert.match(b.s.prompts.at(-1) ?? "", /Не жди, проверь сейчас/);
      assert.equal(c.alarms.get(cId)!.phase, "cancelled");
      assert.equal(c.alarms.get(cId)!.why, "запуск остановлен");
      assert.equal(js.prompts.length, beforeCancel + 1);
      assert.match(js.prompts.at(-1)!, /Стою в очереди, позиция 4\./);
    });
    for (const r of [...c.runs.values()]) r.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Фаза 3 плана: окна программы по умолчанию (Claude Code) в учёте окон, обрыв хода по квоте, исполнитель, оборванный
 * квотой, в перечне будильника, удержание старта под защёлкой, будильники в list_workers и пакете пересменки.
 */
async function phase3() {
  // ---------- Окна Claude: «5 часов» со сроком, свои лимиты моделей, общая неделя ----------
  {
    const now = T0;
    const claudeL = {
      weekly: { pct: 40, at: now - MIN, source: "usage" as const },
      fiveHour: { pct: 70, at: now - MIN, source: "run" as const, resetsAt: now + 2 * 3600e3 },
      resetsAt: now + 3 * 86400e3,
      models: [{ name: "Fable 5.2 weekly", pct: 91, at: now - MIN, source: "usage" as const, resetsAt: now + 2 * 86400e3 }],
    };
    const ws = limitWindows([], { engine: "claude", title: "Claude Max", limits: claudeL }, now);
    const opus = { engine: "claude", own: null };
    const fable = { engine: "claude", own: "Fable" };
    const pick = (model: string, w: string, who: { engine: string; own: string | null }) => findWindow(ws, model, w, who.engine, who.own);
    ok("окна Claude: свой лимит модели первым, «5 часов» со сроком из события запуска, общая неделя; модель со своим лимитом находит своё недельное окно, без него — общее; чужая программа в окна Claude не входит", () => {
      assert.deepEqual(ws.map((w) => [w.group, w.window, w.pct, !!w.whole, w.own ?? null]), [["Fable 5.2 weekly", "weekly", 91, true, "Fable 5.2 weekly"], ["Claude Max", "5h", 70, true, null], ["Claude Max", "weekly", 40, true, null]]);
      assert.equal(ws[1]!.resetsAt, now + 2 * 3600e3);
      assert.equal(ws.every((w) => w.fresh), true);
      assert.equal(pick("claude-fable-5-2", "weekly", fable)?.pct, 91);
      assert.equal(pick("claude-opus-5-5", "weekly", opus)?.pct, 40);
      assert.equal(pick("claude-fable-5-2", "5h", fable)?.pct, 70, "пятичасовое окно общее и для модели со своим лимитом");
      assert.equal(pick("cx/cx-mid", "5h", { engine: "cx", own: null }), null);
      assert.equal(windowHas(ws[0]!, "claude-opus-5-5", "claude", null), false, "свой лимит Fable не держит Opus");
    });
    const desk = { pct: 72, at: now, source: "desktop" as const, resetsAt: null };
    const sl = { pct: 60, at: now - 30 * MIN, source: "statusline" as const, resetsAt: now + 3600e3 };
    const old = { pct: 99, at: now - 6 * 3600e3, source: "statusline" as const, resetsAt: now - 3600e3 + 5 * MIN };
    ok("пятичасовое окно из источников: процент — самого свежего; замер без срока берёт срок другого источника, только если попадает в его окно", () => {
      assert.deepEqual(fiveHourOf([desk, sl]), { ...desk, resetsAt: now + 3600e3 });
      assert.deepEqual(fiveHourOf([desk, old]), desk, "срок прошлого окна новому замеру не подходит");
      assert.equal(fiveHourOf([null, null]), null);
    });
    ok("показания «5 часов»: из сигнала квоты запуска и из запроса использования — процент и срок; окно без процента в показания не идёт", () => {
      const m = quotaReadings({ rejected: false, scope: "all", untilMs: null, windows: [{ id: "5h", usedPct: 64, resetsAtMs: now + 3600e3, rejected: false }, { id: "weekly", usedPct: 30, resetsAtMs: null, rejected: false }] });
      assert.deepEqual(m.fiveHour, { pct: 64, resetsAt: now + 3600e3 });
      assert.equal(quotaReadings({ rejected: false, scope: "all", untilMs: null, windows: [{ id: "5h", usedPct: null, resetsAtMs: now, rejected: false }] }).fiveHour, undefined);
      const u = usageReadings({ rate_limits: { five_hour: { utilization: 55.5, resets_at: new Date(now + 3600e3).toISOString() }, seven_day: { utilization: 20, resets_at: null } } });
      assert.deepEqual(u.fiveHour, { pct: 55.5, resetsAt: now + 3600e3 });
      assert.equal(usageReadings({ rate_limits: { seven_day: { utilization: 20 } } }).fiveHour, undefined);
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-alarms-5h-"));
    const file = path.join(dir, "probe.json");
    await recordReadings({ fiveHour: { pct: 33, resetsAt: Date.now() + 3600e3 } }, "run", file);
    await recordReadings({ fiveHour: { pct: 35, resetsAt: null } }, "run", file);
    const stored = JSON.parse(fs.readFileSync(file, "utf8")).fiveHour;
    fs.rmSync(dir, { recursive: true, force: true });
    ok("замер «5 часов» записывается в учёт; новый замер без срока держит срок прежнего того же окна", () => {
      assert.equal(stored.pct, 35);
      assert.ok(stored.resetsAt > Date.now(), "срок прежнего замера остался");
    });
    // Будильник на окне Claude: постановка и остановка только моделей программы
    const { s, log, host } = fakeHost();
    s.ws = limitWindows([], { engine: "claude", title: "Claude Max", limits: { ...claudeL, fiveHour: { ...claudeL.fiveHour, at: T0 } } }, T0);
    const cl: AlarmHost = { ...host, resolve: (m) => (m === "opus" ? "claude-opus" : host.resolve(m)), engineOf: (m) => (m.includes("/") ? m.split("/")[0]! : "claude") };
    const al = new Alarms(cl, null);
    const r = al.set("jarvis", 0, { model: "opus", window: "5h", pct: 65, do: "pause" });
    ok("будильник на «5 часов» Claude ставится по модели; порог пройден сразу — остановлены только модели Claude, исполнители другой программы — нет", () => {
      assert.equal(r.ok, true, r.text);
      assert.equal(r.alarm!.engine, "claude");
      assert.equal(r.alarm!.phase, "latched");
      assert.deepEqual(log.stop[0]!.models, ["claude-opus"]);
    });
  }

  // ---------- Маршруты владельца: DELETE и PATCH только с x-jarvis ----------
  {
    const { host } = fakeHost();
    const al = new Alarms(host, null);
    const a = al.set("jarvis", 0, { model: "cx/cx-mid", window: "5h", pct: 90 }).alarm!;
    const url = `/api/alarms/${a.id}`;
    const own = { "x-jarvis": "1", "content-type": "application/json" };
    const ask = (method: string, p: string, headers: Record<string, string> = own, body: unknown = { pct: 70 }) => askRoutes(alarmRoutes(al), method, p, headers, [Buffer.from(JSON.stringify(body))]);
    const patchNo = await ask("PATCH", url, { "content-type": "application/json" });
    const delNo = await ask("DELETE", url, {});
    const pctAfterNo = (a.when as { pct: number }).pct;
    const patchYes = await ask("PATCH", url);
    const bad = await ask("PATCH", url, own, { pct: 500 });
    const noTime = await ask("PATCH", url, own, { at: "" });
    const list = await ask("GET", "/api/alarms", {});
    const delYes = await ask("DELETE", url);
    const delAgain = await ask("DELETE", url);
    ok("маршруты будильников: PATCH и DELETE без x-jarvis — 403, будильник прежний; с заголовком — правка и снятие проходят, неверный порог — 400 словами, повторное снятие — 409; список без заголовка — 200", () => {
      assert.deepEqual([patchNo.code, delNo.code], [403, 403]);
      assert.equal(pctAfterNo, 90);
      assert.equal(patchYes.code, 200);
      assert.equal((a.when as { pct: number }).pct, 70);
      assert.equal(bad.code, 400);
      assert.match(bad.json.error, /Порог — от 1 до 100/);
      assert.equal(noTime.code, 400);
      assert.equal(list.code, 200);
      assert.deepEqual([delYes.code, delAgain.code], [200, 409]);
      assert.equal(a.phase, "cancelled");
    });
  }

  // ---------- В ядре: обрыв по квоте, перечень будильника, удержание старта, list_workers, пересменка ----------
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-alarms-q-"));
    const projs = ["a", "b", "c", "d"].map((n) => {
      const p = path.join(root, n);
      fs.mkdirSync(p);
      return { id: `doc:q${n}`, name: `Q${n}`, path: p, kind: "documents", status: "active" };
    }) as any[];
    const cs = multiSdk();
    const xs = multiSdk();
    let reading = { pct: 60, at: Date.now(), resetsAt: Date.now() + 3 * 3600e3 };
    const views = (): EngineLimitsView[] => [
      { engine: "cx", title: "CX CLI", account: "CX", name: "CX", guardPct: 99, probe: { running: false, lastError: null, lastAt: reading.at }, groups: [{ group: "codex", models: ["cx/cx-mid"], windows: [{ window: "5h", label: "5 часов", ms: H5, pct: reading.pct, at: reading.at, resetsAt: reading.resetsAt, fresh: true, history: [] }] }] },
    ];
    const settings = fakeSettings({ engines: { cx: { on: true } }, autoChainLimit: 2 });
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, query: cs.q, engines: [claude({ query: cs.q }), fakeEngine("cx", xs.q)], persist: false, reportGapMs: 0,
      engineLimits: views, measureLimits: () => undefined, outboxFile: path.join(root, "box.json"),
    });
    await c.models();
    const j = c.sendJarvis("Начнём");
    await tick();
    const js = cs.sessions.find((s) => s.options?.mcpServers?.jarvis)!;
    init(js, "j-q");
    const tools = jarvisTools(js);
    const text = (r: any) => r.content[0].text as string;
    // Обрыв сервером без квоты — прежний вид api (обратная сторона правила)
    const plain = c.startWorker({ projectId: "doc:qa", task: "Сбой сервера", model: "cx/cx-mid", mode: "default", role: "work", parentRunId: j.id });
    await tick();
    const ps = xs.sessions.at(-1)!;
    init(ps, "x-plain");
    ps.push({ type: "assistant", isApiErrorMessage: true, message: { id: "e1", content: [{ type: "text", text: "API Error: 500 internal" }] } });
    await endTurn(ps);
    await tick();
    const plainCut = plain.turnCut?.kind;
    reply(js, say("Принял."));
    await endTurn(js);

    const set = text(await tools.alarm.handler({ action: "set", model: "cx/cx-mid", window: "5h", pct: 99, do: "pause", note: "держать 5 часов" }, {}));
    const id = /Будильник ([\w-]+) поставлен/.exec(set)?.[1] ?? "";
    reply(js, say("Будильник стоит."));
    await endTurn(js);
    const turns = js.prompts.length;
    const cut = c.startWorker({ projectId: "doc:qb", task: "Экспорт моделей", model: "cx/cx-mid", mode: "default", role: "work", parentRunId: j.id });
    await tick();
    const qs = xs.sessions.at(-1)!;
    init(qs, "x-quota");
    reply(qs, say("Начал экспорт."));
    // Программа отказала по квоте: сигнал (закрывает подписку до сброса окна), причина сбоя, реплика ошибки, итог
    qs.push({ type: "quota", signal: { rejected: true, scope: "all", untilMs: reading.resetsAt, windows: [] } });
    qs.push({ type: "failure", kind: "quota", text: "usage limit reached for 5h window" });
    qs.push({ type: "assistant", isApiErrorMessage: true, message: { id: "e2", content: [{ type: "text", text: "API Error: usage limit reached" }] } });
    await endTurn(qs);
    await tick();
    const a = c.alarms.get(id)!;
    const report = c.jarvis().items.filter((x) => x.k === "report").at(-1) as any;
    ok("обрыв по квоте: вид quota с причиной программы; отчёт называет причину и два пути (после сброса message_worker, сейчас continueOf); обрыв сервером без квоты — прежний вид api", () => {
      assert.equal(plainCut, "api");
      assert.equal(cut.turnCut?.kind, "quota");
      assert.match(cut.turnCut?.why ?? "", /^лимит подписки исчерпан \(usage limit reached for 5h window\)/);
      assert.match(report?.text ?? "", /Лимит подписки CX исчерпан, ядро ждёт сброса до .*Два пути: после сброса — message_worker.*сейчас — dispatch_worker с continueOf/s);
    });
    ok("оборванный квотой встаёт в перечень взведённого будильника ведущего: будильник защёлкнут отказом, отчёт удержан до сброса, хода у Джарвиса нет", () => {
      assert.equal(a.phase, "latched");
      assert.ok(a.hit!.runs.some((r) => r.id === cut.id));
      assert.match(report?.wait?.why ?? "", /после сброса лимита \(будильник\)/);
      assert.match(report?.text ?? "", new RegExp(`будильник ${id} разбудит тебя после сброса`));
      assert.equal(js.prompts.length, turns);
    });
    // Под защёлкой: новый исполнитель на модели окна ждёт сброса, на модели Claude — стартует
    c.quota.set("cx", 0);
    const held = c.startWorker({ projectId: "doc:qc", task: "Новая фаза", model: "cx/cx-mid", mode: "default", role: "work", parentRunId: j.id });
    const free = c.startWorker({ projectId: "doc:qd", task: "Сводка Claude", model: "claude-haiku-5-5", mode: "default", role: "work", parentRunId: j.id });
    await tick();
    const heldWhy = c.waitWords(held);
    const list = text(await tools.list_workers.handler({}, {}));
    const pack = handoffPack({ why: "manual", trigger: "owner", from: "r0", ctx: 0, items: [], workers: [], waiting: [], saved: 0, sent: 0, sentCut: 0, alarms: c.alarms.brief("jarvis") });
    ok("под защёлкой мягкой остановки новый исполнитель ведущего на модели окна ждёт сброса со словами будильника; на модели другой программы — стартует сразу", () => {
      assert.equal(held.status, "queued");
      assert.match(heldWhy, new RegExp(`ждёт сброса окна «5 часов».*будильник ${id}`));
      assert.notEqual(free.status, "queued");
    });
    ok("list_workers и пакет пересменки называют будильники и остановленных: строка будильника с перечнем, «оборван квотой» у исполнителя", () => {
      assert.match(list, new RegExp(`#/r/${cut.id} .*оборван квотой`));
      assert.match(list, new RegExp(`Твои будильники:\\n- ${id} · .*«держать 5 часов».*остановлены до сброса: #/r/${cut.id}`));
      assert.match(pack.text, new RegExp(`Твои будильники \\(ядро следит само.*${id} · `));
    });
    // Сброс окна: удержанный отчёт и ход по будильнику — одним ходом; ждавший старта стартует
    reading = { pct: 2, at: Date.now() + 1000, resetsAt: Date.now() + 8 * 3600e3 };
    c.alarms.tick();
    await tick();
    ok("сброс: один ход Джарвиса с перечнем (в нём оборванный квотой) и его отчётом; ждавший защёлки исполнитель стартовал", () => {
      assert.equal(js.prompts.length, turns + 1);
      assert.match(js.prompts.at(-1)!, new RegExp(`#/r/${cut.id} «Экспорт моделей»`));
      assert.match(js.prompts.at(-1)!, /Два пути: после сброса/);
      assert.notEqual(held.status, "queued");
    });
    for (const r of [...c.runs.values()]) r.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
