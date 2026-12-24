// Захват папки проекта и запись настроек (фаза 8 плана подписок): один писатель в папке при утверждении плана, смене
// режима, продолжении и «Запустить всё равно»; смена режима по возможностям программы; правка настроек на копии;
// атомарная запись; повреждённый leads.json не затирается.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SettingsPatch } from "../contract.ts";
import { Control } from "../control.ts";
import { Claims, writes } from "../claim.ts";
import { placeKey } from "../paths.ts";
import { claude } from "../engines/claude.ts";
import type { Engine } from "../engines/types.ts";
import { readJson, writeAtomic } from "../files.ts";
import { Run } from "../runner.ts";
import { commitPatch, planSettings, storeSettings, type PatchHost } from "../settings-patch.ts";
import { DEFAULT_SETTINGS, type Settings } from "../schedule.ts";
import { endTurn, fakeSettings, init, multiSdk, ok, reply, say, snap, tick } from "./kit.ts";

const opts = () => ({ signal: new AbortController().signal });
const notes = (r: Run) => r.items.filter((x) => x.k === "note").map((x) => (x as { text: string }).text);
const fail = async (fn: () => unknown): Promise<[number | undefined, string] | null> => {
  try {
    await fn();
  } catch (e) {
    return [(e as { code?: number }).code, (e as Error).message];
  }
  return null;
};

export async function claim() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-claim-")));
  try {
    await folder(dir);
    await modeByEngine(dir);
    await settingsPatch();
    files(dir);
    await brokenLeads(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Сценарий А из ТЗ и его соседи: утверждение плана, смена режима, продолжение, «Запустить всё равно», перезапуск. */
async function folder(root: string) {
  const lab = path.join(root, "lab");
  fs.mkdirSync(lab);
  // та же папка через ссылку (junction на Windows) и в другом регистре — одна рабочая копия
  const link = path.join(root, "lab-link");
  fs.symlinkSync(lab, link, "junction");
  const projs = [
    { id: "doc:lab", name: "Lab", path: lab, kind: "documents", status: "active" },
    { id: "doc:link", name: "LabLink", path: process.platform === "win32" ? link.toUpperCase() : link, kind: "documents", status: "active" },
  ] as any[];
  ok("ключ папки: ссылка и регистр Windows ведут к той же рабочей копии, другая папка — к своей", () => {
    assert.equal(placeKey(projs[1].path), placeKey(lab));
    assert.equal(placeKey(lab + path.sep), placeKey(lab));
    assert.notEqual(placeKey(root), placeKey(lab));
  });

  const { sessions, q } = multiSdk();
  const make = () =>
    new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ autoChainLimit: 5 }), query: q, persist: false, reportGapMs: 0, leadsFile: path.join(root, "leads.json"),
    });
  const c = make();
  await c.models();
  const fri = c.createLead({ name: "Пятница", model: "claude-sonnet-5-5", projectIds: ["doc:lab"] });
  const wed = c.createLead({ name: "Среда", model: "claude-sonnet-5-5", projectIds: ["doc:lab", "doc:link"] });
  c.sendLead(fri.id, "Правь лабораторию");
  c.sendLead(wed.id, "И ты правь лабораторию");
  await tick();
  const start = (title: string, lead: string, role: "work" | "plan", mode: string, projectId = "doc:lab") => {
    const r = c.startWorker({ projectId, task: title, model: "claude-sonnet-5-5", mode, role, lead });
    return { r, s: sessions.at(-1)! };
  };
  const held = (r: Run) => c.list().find((v) => v.id === r.id)!.blockedBy;
  const writers = () => [...c.runs.values()].filter((r) => writes(r) && r.isActive && placeKey(r.cwd) === placeKey(lab));
  const conv = (id: string) => c.runs.get(c.leads.open(id).runId!)!;
  /** Интерактивный план: ExitPlanMode ждёт клика владельца, карточка открыта. */
  const askPlan = async (x: { r: Run; s: (typeof sessions)[number] }, text: string) => {
    init(x.s, `s-${x.r.id}`);
    const answer = x.s.options.canUseTool("ExitPlanMode", { plan: text }, opts()) as Promise<{ behavior: string }>;
    await tick();
    const card = x.r.items.find((it) => it.k === "plan" && it.state === "open")!;
    return { answer, card };
  };

  // 1. Пятница правит, обычная правка Среды ждёт старта
  const a = start("Правка А", fri.id, "work", "acceptEdits");
  init(a.s, "a-1");
  const b = start("Правка Б", wed.id, "work", "acceptEdits");
  ok("сценарий А, шаг 1: правка Среды в папке, где правит Пятница, ждёт старта", () => assert.deepEqual([a.r.status, b.r.status, held(b.r)?.runId], ["working", "queued", a.r.id]));

  // 2. Интерактивный план Среды (role plan, mode plan, без planAuto) утверждён владельцем через Control.decide
  const p = start("План Среды", wed.id, "plan", "plan", "doc:link");
  const pp = await askPlan(p, "1. Поправить сборку");
  let answered = false;
  void pp.answer.then(() => (answered = true));
  c.decide(p.r.id, pp.card.id, { kind: "plan", approve: true, mode: "acceptEdits" });
  await tick();
  const pItem = p.r.items.find((it) => it.id === pp.card.id) as any;
  ok("сценарий А, шаг 2: утверждённый план при занятой папке не получает запись — режим plan, ответ модели не ушёл, один писатель", () => {
    assert.equal(p.r.mode, "plan");
    assert.equal(answered, false);
    assert.equal(p.r.status, "waiting");
    assert.deepEqual(p.r.planHeld, { itemId: pp.card.id, mode: "acceptEdits" });
    assert.deepEqual([pItem.state, pItem.held], ["approved", true]);
    assert.deepEqual(writers().map((r) => r.id), [a.r.id]);
  });
  ok("ждущий план: понятная строка в ленте и у ведущего, причина и «Запустить всё равно» в снимке, карточку второй раз не утвердить", () => {
    assert.ok(notes(p.r).some((t) => t.startsWith("План утверждён, но правки не начинаются: ждёт: в проекте правит исполнитель помощника «Пятница»") && t.includes("«Запустить всё равно»")));
    assert.ok(notes(conv(wed.id)).some((t) => t.startsWith(`Исполнитель #/r/${p.r.id} «План Среды»: план утверждён, но правки ждут: в проекте правит исполнитель помощника «Пятница»`)));
    assert.equal(held(p.r)?.runId, a.r.id);
    assert.equal(p.r.pendingSummary(true), "утверждённый план ждёт свободной папки");
    assert.throws(() => c.decide(p.r.id, pp.card.id, { kind: "plan", approve: true }), /уже утверждён/);
  });

  // 3. Пятница закончила — план Среды получает запись первым, обычная правка Среды (тот же ведущий) тоже идёт
  reply(a.s, say("Готово."));
  await endTurn(a.s);
  await tick();
  ok("сценарий А, шаг 3: Пятница закончила — план Среды получил свой режим и ответ на ExitPlanMode, ожидание снято", () => {
    assert.equal(a.r.status, "idle");
    assert.equal(p.r.mode, "acceptEdits");
    assert.equal(answered, true);
    assert.equal(p.r.planHeld, null);
    assert.equal((p.r.items.find((it) => it.id === pp.card.id) as any).held, undefined);
    assert.equal(held(p.r), undefined);
    assert.equal(b.r.status, "working");
  });

  // 4. Смена режима: план Пятницы в той же папке не переходит в запись, пока правит Среда
  const qq = start("План Пятницы", fri.id, "plan", "plan");
  init(qq.s, "q-1");
  const toEdits = await fail(() => c.setMode(qq.r.id, "acceptEdits"));
  const toDefault = await fail(() => c.setMode(qq.r.id, "default"));
  ok("ручная смена режима при занятой папке: 409 со словами, режим прежний", () => {
    assert.equal(toEdits?.[0], 409);
    assert.match(toEdits![1], /^Режим не сменился: в проекте правит исполнитель помощника «Среда»/);
    assert.equal(toDefault?.[0], 409);
    assert.equal(qq.r.mode, "plan");
  });
  void qq.s.options.canUseTool("Bash", { command: "git push origin main" }, opts());
  await tick();
  const bash = qq.r.items.find((it) => it.k === "permission" && it.state === "open")!;
  c.decide(qq.r.id, bash.id, { kind: "permission", allow: true, always: true, forRun: false });
  await tick();
  ok("«Разрешать правки до конца» из режима плана при занятой папке — режим plan остаётся, строка в ленте", () => {
    assert.equal(qq.r.mode, "plan");
    assert.ok(notes(qq.r).some((t) => t.startsWith("Правки до конца не включены: ждёт: в проекте правит исполнитель помощника «Среда»")));
  });
  // Обратный случай: смена режима, которая папку не захватывает, проходит
  await c.setMode(b.r.id, "plan");
  ok("уход из записи в план проходит всегда", () => assert.equal(b.r.mode, "plan"));

  // 5. Продолжение при занятой папке: сообщение Пятнице встаёт в очередь
  c.sendRun(a.r.id, "Продолжай");
  ok("продолжение исполнителя Пятницы при занятой папке — ждёт старта с причиной", () => assert.deepEqual([a.r.status, held(a.r)?.runId], ["queued", p.r.id]));
  c.stopRun(a.r.id);

  // 6. «Запустить всё равно» на ждущем плане — исключение владельца в журнале
  const rr = start("Второй план Пятницы", fri.id, "plan", "plan");
  const rp = await askPlan(rr, "1. Ещё правка");
  c.decide(rr.r.id, rp.card.id, { kind: "plan", approve: true, mode: "default" });
  await tick();
  const savedHeld = snap(rr.r);
  ok("второй ждущий план Пятницы: режим plan, писатели — только исполнители Среды", () => {
    assert.equal(rr.r.mode, "plan");
    assert.ok(writers().every((r) => r.lead === wed.id));
  });
  c.startAnyway(rr.r.id);
  await tick();
  const line = notes(rr.r).find((t) => t.startsWith("Владелец пустил правки по утверждённому плану"));
  ok("«Запустить всё равно»: план получает режим сразу, исключение владельца — в журнале запуска и в разговоре ведущего", () => {
    assert.equal(rr.r.mode, "default");
    assert.equal(rr.r.planHeld, null);
    assert.match(line ?? "", new RegExp(`не дожидаясь исполнителя другого ведущего в этом проекте \\(#/r/${p.r.id} «План Среды»\\): два писателя в одной папке — исключение владельца$`));
    assert.ok((snap(rr.r).items as { text?: string }[]).some((it) => it.text === line));
    assert.ok(notes(conv(fri.id)).some((t) => t.includes(line!)));
  });

  // 7. Перезапуск ядра: ждавший план без процесса — карточка истекла, сам ничего не стартует
  const n = sessions.length;
  const c2 = make();
  c2.restoreAll([savedHeld as any]);
  const back = c2.runs.get(rr.r.id)!;
  ok("после перезапуска ждавший план истёк: без отметки ожидания, без процесса", () => {
    const it = back.items.find((x) => x.id === rp.card.id) as any;
    assert.deepEqual([it.state, it.held, back.planHeld, back.status, sessions.length], ["expired", undefined, null, "stopped", n]);
  });
  for (const r of c.runs.values()) r.stop();

  // Решение без ядра управления: Claims отвечает за переход и за ждущего
  ok("захват: разведка и ручная сессия владельца не пишут; переход живого в план не захватывает", () => {
    const claims = new Claims(new Map());
    const fake = (o: Partial<Run>) => ({ kind: "worker", role: "work", mode: "acceptEdits", status: "working", lead: "x", cwd: lab, isActive: true, openSurvey: () => null, planHeld: null, id: "f", ...o }) as unknown as Run;
    assert.equal(writes(fake({ role: "inspect" })), false);
    assert.equal(writes(fake({ role: null })), false);
    assert.equal(writes(fake({}), "plan"), false);
    assert.equal(claims.holder(fake({ status: "working" })), null, "работающий не ждёт — без режима вопрос не задаётся");
  });
}

/** Смена режима проходит ту же проверку возможностей программы, что старт: plan у программы без него — 400. */
async function modeByEngine(root: string) {
  const sdk = multiSdk();
  const other: Engine = {
    id: "other", title: "Other CLI", account: "Other Sub", traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: false, worker: true, ownerMcp: false, projectRules: false },
    resolve: (n) => (n === "m1" ? n : null), models: async () => [{ id: "m1", title: "M1", hint: "", efforts: [] }], efforts: () => [], available: async () => ({ ok: true }), query: sdk.q,
  };
  const c = new Control({
    emit: () => undefined, projects: () => [{ id: "doc:p", name: "P", path: root, kind: "documents", status: "active" }] as any[], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
    settings: () => fakeSettings({ engines: { other: { on: true } } }), query: sdk.q, engines: [claude({ query: sdk.q }), other], persist: false, reportGapMs: 0,
  });
  await c.models();
  const w = c.startWorker({ projectId: "doc:p", task: "Работа на другой программе", model: "other/m1", mode: "default", role: "work" });
  const r = await fail(() => c.setMode(w.id, "plan"));
  await c.setMode(w.id, "acceptEdits");
  ok("смена режима в plan у программы без режима плана — 400 с причиной, режим прежний; доступная смена проходит", () => {
    assert.equal(r?.[0], 400);
    assert.match(r![1], /нет режима плана с утверждением/);
    assert.equal(w.mode, "acceptEdits");
  });
  w.stop();
}

/** Правка настроек на копии: отказ любого поля ничего не меняет и последствий не даёт. */
async function settingsPatch() {
  const host: PatchHost = {
    models: async () => [],
    // Роли проверяет RoleDesk (тема role-desk); здесь — только то, что правка доходит до копии и до последствий
    planRoles: (_live: Settings, next: Settings, b: SettingsPatch) => (Object.assign(next.roles.lead, b.roles?.lead), b.roles?.lead ? { model: true, effort: true } : {}),
    engineProblem: async () => null,
    engineList: () => [],
    hasEngine: () => true,
    engineTiersProblem: () => null,
  } as unknown as PatchHost;
  const cons = { has: () => true, hasEffort: () => true, canDraft: () => true };
  const live = structuredClone(DEFAULT_SETTINGS);
  live.morning = { enabled: false, time: "09:00" };
  live.roles.lead.effort = "max";
  const before = structuredClone(live);
  const none = new Map<string, string | null>();
  const bad = await fail(() => planSettings(live, { morning: { enabled: true, time: "25:99" } }, host, cons, none));
  const bad2 = await fail(() => planSettings(live, { morning: { enabled: true }, browser: { on: true }, limitGuardPct: 10 }, host, cons, none));
  ok("правка с неверным временем и enabled: true — 400, живые настройки не тронуты (тот же отказ в конце длинной правки)", () => {
    assert.deepEqual(bad, [400, "Время в формате ЧЧ:ММ"]);
    assert.deepEqual(bad2, [400, "Порог лимита от 50 до 100%"]);
    assert.deepEqual(live, before);
  });
  const good = planSettings(live, { morning: { enabled: true, time: "07:30" }, roles: { lead: { model: "tier:mid", effort: "" } }, reportWaitMin: 5, browser: { on: !live.browser.on } }, host, cons, none);
  ok("верная правка — новая копия и список последствий, живые настройки не тронуты до записи", () => {
    assert.deepEqual(live, before);
    assert.deepEqual(good.next.morning, { enabled: true, time: "07:30" });
    assert.deepEqual(good.next.roles.lead, { model: "tier:mid", effort: "", fallbacks: [] });
    assert.deepEqual(good.effects, { enginesOn: [], leadModel: true, leadEffort: true, reportWait: true, browser: true });
  });

  // Две правки разом: первая ждёт список моделей, вторая успевает целиком, а обход отмечает день
  const both = structuredClone(DEFAULT_SETTINGS);
  both.jarvisAccess = "turbo";
  const disk: Settings[] = [];
  const save = (s: Settings) => void disk.push(structuredClone(s));
  let release!: () => void;
  const slow = { ...host, models: () => new Promise<never[]>((r) => (release = () => r([]))) } as unknown as PatchHost;
  const first = commitPatch(both, { roles: { lead: { model: "tier:top" } } }, slow, cons, save);
  await commitPatch(both, { jarvisAccess: "normal", limitGuardPct: 70 }, host, cons, save);
  storeSettings(both, { lastMorning: "2026-12-20" }, save);
  release();
  await first;
  ok("правка настроек, ждавшая список моделей, не возвращает на место то, что изменилось за это время", () => {
    for (const s of [both, disk.at(-1)!]) assert.deepEqual([s.roles.lead.model, s.jarvisAccess, s.limitGuardPct, s.lastMorning], ["tier:top", "normal", 70, "2026-12-20"]);
  });
  const was = structuredClone(both);
  const noDisk = () => { throw Object.assign(new Error("нет места"), { code: "ENOSPC" }); };
  const lost = await fail(() => commitPatch(both, { limitGuardPct: 90 }, host, cons, noDisk));
  const lost2 = await fail(async () => storeSettings(both, { projectStatus: { "doc:a": "archived" } }, noDisk));
  ok("настройки не записались — отказ словами, память прежняя", () => {
    assert.deepEqual(lost, [500, "Настройки не записаны на диск (ENOSPC): ничего не изменилось"]);
    assert.deepEqual(lost2, lost);
    assert.deepEqual(both, was);
  });
}

/** Общий помощник записи: замена целиком, сбой не портит прежний файл и не оставляет временных. */
function files(root: string) {
  const d = path.join(root, "files");
  const f = path.join(d, "a.json");
  writeAtomic(f, '{"v":1}');
  writeAtomic(f, '{"v":2}');
  const blocked = path.join(d, "dir.json");
  fs.mkdirSync(blocked);
  const err = (() => {
    try {
      writeAtomic(blocked, '{"v":3}');
    } catch (e) {
      return (e as NodeJS.ErrnoException).code;
    }
    return null;
  })();
  fs.writeFileSync(path.join(d, "bad.json"), "{не json");
  ok("атомарная запись: новое содержимое целиком, при сбое — ошибка вызывающему и ни одного временного файла", () => {
    assert.deepEqual(readJson(f), { v: 2 });
    assert.ok(err);
    assert.deepEqual(fs.readdirSync(d).filter((x) => x.endsWith(".tmp")), []);
  });
  ok("чтение данных: нет файла — null, повреждённый — исключение со словами", () => {
    assert.equal(readJson(path.join(d, "none.json")), null);
    assert.throws(() => readJson(path.join(d, "bad.json")), /bad\.json повреждён: это не JSON/);
  });

  // Журнал запуска: сбой записи — строка в консоли один раз, хеш не сдвинут — следующая попытка пишет
  const run = new Run(
    { kind: "worker", title: "Журнал", cwd: root, projectId: "doc:x", parentRunId: null, role: null, model: "claude-opus-5-5", effort: "low", mode: "auto", maxTurns: 10, options: {} },
    { query: (() => { throw new Error("модель в проверке не зовётся"); }) as never, emit: () => undefined, onQuota: () => undefined },
  );
  const logs: string[] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => void logs.push(a.join(" "));
  try {
    const asFile = path.join(d, "runs-as-file");
    fs.writeFileSync(asFile, "");
    run.save(asFile);
    run.save(asFile);
  } finally {
    console.error = was;
  }
  const good = path.join(d, "runs");
  run.save(good);
  ok("журнал запуска: сбой записи не проглочен молча — одна строка в консоли; потом запись проходит", () => {
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, new RegExp(`журнал запуска ${run.id} не записан`));
    assert.ok(fs.readdirSync(good).some((x) => x.startsWith(run.id)));
  });
}

/** Повреждённый leads.json не считается отсутствующим и не затирается пустым состоянием. */
async function brokenLeads(root: string) {
  const d = path.join(root, "broken");
  fs.mkdirSync(d);
  const file = path.join(d, "leads.json");
  const text = '{"tiersRev":2,"leads":[{"id":"abcdef12","name":"Пятн';
  fs.writeFileSync(file, text);
  const { sessions, q } = multiSdk();
  const make = () =>
    new Control({
      emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings(), query: q, persist: false, reportGapMs: 0, leadsFile: file,
    });
  const errs: string[] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => void errs.push(a.join(" "));
  let c: Control;
  try {
    c = make();
  } finally {
    console.error = was;
  }
  await c.models();
  const made = await fail(() => c.createLead({ name: "Новый", model: "claude-sonnet-5-5", projectIds: [] }));
  c.sendJarvis("Привет");
  await tick();
  init(sessions.at(-1)!, "j-1");
  const saved = [...c.runs.values()].map((r) => snap(r));
  for (const r of c.runs.values()) r.stop();
  console.error = () => undefined;
  let c2: Control;
  try {
    c2 = make();
  } finally {
    console.error = was;
  }
  c2.restoreAll(saved as any);
  const jarvis = c2.runs.get(c2.leads.senior.runId!)!;
  ok("битый leads.json: файл цел, новые помощники не заводятся (409 со словами), ошибка в консоли и в разговоре Джарвиса", () => {
    assert.equal(fs.readFileSync(file, "utf8"), text);
    assert.equal(made?.[0], 409);
    assert.match(made![1], /^Файл помощников не прочитан: leads\.json повреждён: это не JSON .*файл не тронут/);
    assert.ok(errs.some((t) => t.includes("Файл помощников не прочитан")));
    assert.ok(notes(jarvis).some((t) => t.startsWith("Файл помощников не прочитан")));
    assert.deepEqual(c2.leads.helpers(), []);
  });
  for (const r of c2.runs.values()) r.stop();
}
