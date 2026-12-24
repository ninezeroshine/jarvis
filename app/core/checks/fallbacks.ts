// Резервы и продолжение (план подписок, Ф9): маршрут запуска, переход вкладки ведущего на резерв при пустой квоте,
// ожидание сброса без резерва, резерв нового исполнителя, продолжение исполнителя (continueOf). Ящик отчётов при
// перезапуске — в core/checks/workers-delivery.ts (блок пачки отчётов). Подменённые SDK и программы, модели не зовутся.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { claude } from "../engines/claude.ts";
import type { Engine } from "../engines/types.ts";
import type { Tier } from "../engines/tiers.ts";
import { route, type RouteFacts } from "../route.ts";
import { endTurn, fakeMsg, fakeSettings, init, jarvisTools, multiSdk, ok, picks, reply, say, tick, workSpare } from "./kit.ts";
import type { ModelOption, RoleView, Settings } from "../../web/src/lib/types.ts";
import { modelName, setModelTitles } from "../../web/src/lib/format.ts";
import { MODEL_OPTIONS, goneOption, leadPick, mainRef, pickNow, pickProgram, pickTier, planStart, roleStart, sessionPick, tierRefs, tierState } from "../../web/src/lib/tierpick.ts";

/** Программа на подменённом SDK: модели «<id>-mid» и «<id>-top» с уровнями. */
function fakeEngine(id: string, title: string, q: Engine["query"], traits: Partial<Engine["traits"]>): Engine {
  const tiers: Record<string, Tier> = { [`${id}-mid`]: "mid", [`${id}-top`]: "top" };
  return {
    id, title, account: title,
    traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: false, lead: false, worker: false, ownerMcp: false, projectRules: false, ...traits },
    resolve: (n) => (n in tiers ? n : null),
    tierOf: (m) => tiers[m] ?? null,
    tierModel: (t) => Object.keys(tiers).find((m) => tiers[m] === t) ?? null,
    models: async () => Object.keys(tiers).map((m) => ({ id: m, title: m, hint: "", efforts: [], tier: tiers[m] })),
    efforts: () => [],
    available: async () => ({ ok: true }),
    query: q,
  };
}

export async function fallbacks() {
  // ---------- Маршрут: чистая функция, правила в обе стороны ----------
  {
    const closed: Record<string, number> = {};
    const off = new Set<string>();
    const tier: Record<string, Tier> = { a: "mid", b: "top", c: "mid", d: "low" };
    const f: RouteFacts = {
      resolve: (r) => (r in tier ? r : null),
      off: (r) => (/^off/.test(r) ? "OFF выключен" : null),
      unlisted: (r) => (/^mute/.test(r) ? "Войди в MUTE" : null),
      problem: (m) => (off.has(m) ? "программа выключена" : null),
      closedUntil: (m) => closed[m] ?? 0,
      closedWords: (m) => `лимит ${m} исчерпан`,
      tier: (m) => tier[m] ?? null,
    };
    const open = route({ refs: ["a", "c"], source: "owner" }, f);
    closed.a = 5000;
    const toC = route({ refs: ["a", "b", "c"], source: "owner" }, f);
    const morning = route({ refs: ["a", "c"], source: "morning" }, f);
    closed.c = 3000;
    const allShut = route({ refs: ["a", "c"], source: "owner" }, f);
    const none = route({ refs: ["a"], source: "owner" }, f);
    const typo = route({ refs: ["zz", "c"], source: "owner" }, f);
    const mute = [route({ refs: ["mute/tier:mid", "d"], source: "owner" }, f), route({ refs: ["a", "mute/tier:mid", "d"], source: "owner" }, f)];
    off.add("a");
    delete closed.c;
    const offToC = route({ refs: ["a", "c"], source: "owner" }, f);
    ok("маршрут: открытый выбор идёт сам; закрытый квотой — первый годный резерв, старший уровень пропущен с причиной", () => {
      assert.deepEqual(open, { kind: "start", model: "a", why: "", skipped: [] });
      assert.equal(toC.kind === "start" && toC.model, "c");
      assert.deepEqual(toC.kind === "start" && toC.skipped.map((s) => s.ref), ["a", "b"]);
      assert.match(toC.kind === "start" ? toC.skipped[1]!.why : "", /выше уровнем, чем выбор: резерв уровень не повышает/);
      assert.match(toC.kind === "start" ? toC.why : "", /^лимит a исчерпан: идёт резерв c$/);
    });
    ok("маршрут: утренний обход резерв не берёт; все закрыты квотой — ждать ближайшего сброса; без резерва — ждать с причиной", () => {
      assert.deepEqual([morning.kind, morning.kind === "wait" && morning.recheckAtMs], ["wait", 5000]);
      assert.deepEqual([allShut.kind, allShut.kind === "wait" && allShut.recheckAtMs, allShut.kind === "wait" && allShut.model], ["wait", 3000, "c"]);
      assert.match(none.kind === "wait" ? none.why : "", /резерва в списке нет/);
    });
    // Выключенная программа для реестра не существует: модель выбора не разобрана, но её уровень назван самой ссылкой
    tier["off/tier:mid"] = "mid";
    delete closed.a;
    const gone: RouteFacts = { ...f, resolve: (r) => (r.startsWith("off") ? null : f.resolve(r)) };
    const goneToC = route({ refs: ["off/tier:mid", "b", "c"], source: "lead" }, gone);
    const goneAlone = route({ refs: ["off/tier:mid"], source: "lead" }, gone);
    const goneMorning = route({ refs: ["off/tier:mid", "c"], source: "morning" }, gone);
    const goneSpare = route({ refs: ["c", "off/tier:mid"], source: "lead" }, { ...gone, closedUntil: () => 7000 });
    ok("маршрут: опечатка в выборе — отказ без подмены; выключенная программа выбора названа причиной и уступает резерву не выше уровнем; без резерва и в обходе — отказ с этой причиной", () => {
      assert.deepEqual(typo, { kind: "blocked", why: "Неизвестная модель «zz»: резерв опечатку не заменяет" });
      assert.deepEqual(mute[0], { kind: "blocked", why: "Войди в MUTE" }, "программа молчит о своих моделях — её причина, а не «неизвестная модель»");
      assert.deepEqual(mute[1]!.kind === "start" && mute[1]!.skipped[1], { ref: "mute/tier:mid", why: "Войди в MUTE" });
      assert.equal(offToC.kind === "start" && offToC.model, "c");
      assert.deepEqual(goneToC, { kind: "start", model: "c", why: "OFF выключен: идёт резерв c", skipped: [{ ref: "off/tier:mid", why: "OFF выключен" }, { ref: "b", why: "выше уровнем, чем выбор: резерв уровень не повышает" }] });
      assert.deepEqual([goneAlone, goneMorning], [{ kind: "blocked", why: "OFF выключен" }, { kind: "blocked", why: "OFF выключен" }]);
      assert.deepEqual([goneSpare.kind, goneSpare.kind === "wait" && goneSpare.model], ["wait", "c"], "выключенный резерв сброса не ждёт");
    });
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-fallbacks-"));
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj);
  const projs = [{ id: "doc:fb", name: "Fb", path: proj, kind: "documents", status: "active" }] as any[];
  const stand = (over: { fallbacks?: string[]; autoHandoff?: Record<string, unknown> } = {}, deps: Record<string, unknown> = {}) => {
    const cs = multiSdk();
    const xs = multiSdk();
    const gs = multiSdk();
    const notices: any[] = [];
    // cx — ведущий без исполнителя (как Codex), gm — и ведущий, и исполнитель на чтение (как Antigravity)
    const engines = [claude({ query: cs.q }), fakeEngine("cx", "CX CLI", xs.q, { lead: true }), fakeEngine("gm", "GM CLI", gs.q, { lead: true, worker: true, readOnly: true })];
    const settings = fakeSettings({ engines: { cx: { on: true }, gm: { on: true } }, roles: picks({ lead: { model: "tier:mid", fallbacks: over.fallbacks ?? [] }, ...workSpare(over.fallbacks ?? []) }), autoChainLimit: 3, ...(over.autoHandoff ? { autoHandoff: over.autoHandoff } : {}) });
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, onNotice: (n) => void notices.push(n), query: cs.q, engines, persist: false, reportGapMs: 0, outboxFile: path.join(root, `box-${Math.random().toString(36).slice(2)}.json`), ...deps,
    });
    return { c, cs, xs, gs, notices, settings };
  };
  const text = (r: any) => r.content[0].text as string;
  // Разговор ведущего на Claude Code: первые сессии SDK бывают служебными (список моделей)
  const talk = (sdk: ReturnType<typeof multiSdk>) => sdk.sessions.find((s) => s.options?.mcpServers?.jarvis)!;
  const reports = (r: any) => r.items.filter((x: any) => x.k === "report");

  // ---------- Готово из плана: Claude ведущего исчерпан посреди разбора, вкладка продолжает на резерве другой программы ----------
  {
    const t = stand({ fallbacks: ["cx/tier:mid", "gm/tier:mid"] });
    await t.c.models();
    const j = t.c.sendJarvis("Разведай проект");
    await tick();
    const js = talk(t.cs);
    init(js, "j-1");
    // ход уже на глубине 1: исполнитель — второго поколения, разбор его отчёта — глубина 2
    t.c.turnDepth = 1;
    const sent = text(await jarvisTools(js).dispatch_worker.handler({ project: "Fb", role: "inspect", model: "gm/tier:mid", task: "Разведай устройство проекта" }, {}));
    reply(js, say("Отправил."));
    await endTurn(js);
    const w = [...t.c.runs.values()].find((r) => r.kind === "worker")!;
    const ws = t.gs.sessions[0]!;
    init(ws, "w-1");
    reply(ws, say("Итог разведки: всё на месте."));
    await endTurn(ws);
    const askedClaude = js.prompts.length;
    // Claude Code: событие лимита «отклонено» и оборванный ход 429
    js.push({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
    const LIMIT = "API Error: 429 You have hit your usage limit.";
    js.push({ type: "assistant", error: "rate_limit", message: { id: `fb${++fakeMsg.id}`, model: "<synthetic>", content: [say(LIMIT)] } });
    js.push({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: LIMIT, terminal_reason: "api_error", duration_ms: 10, num_turns: 1, user_message_uuids: js.attempts.splice(0) });
    await tick();
    await tick();
    const g = t.c.jarvis();
    const xsess = t.xs.sessions.at(-1);
    const xp = xsess?.prompts.at(-1) ?? "";
    const hand = g.items.find((x) => x.k === "handoff") as any;
    ok("Ф9 готово: исполнитель Gemini закончил, ход Джарвиса оборвала квота Claude — вкладка перешла на резерв CX пересменкой с разделителем, отчёт ушёл туда один раз", () => {
      assert.match(sent, /^Агент-исполнитель запущен/);
      assert.equal(askedClaude, 2);
      assert.notEqual(g.id, j.id);
      assert.equal(g.model, "cx/cx-mid");
      assert.match(hand?.program ?? "", /^Claude → CX CLI; Лимит подписки .* исчерпан: идёт резерв cx\/tier:mid$/);
      assert.ok(xsess, "процесс резерва поднят");
      // Текст отчёта идёт ровно один раз из очереди независимо от размера пакета переноса.
      assert.ok(xp.startsWith("(Продолжение после пересменки контекста (смена программы вкладки: Claude → CX CLI;"), xp.slice(0, 200));
      assert.equal(xp.split("Итог разведки: всё на месте.").length - 1, 1);
      assert.equal((t.c as any).outbox.all().length, 1);
      assert.equal(xsess!.prompts.length, 1);
      assert.match(hand?.summary ?? "", /^Смена программы: Claude → CX CLI/);
      assert.equal(js.prompts.length, askedClaude, "прежняя программа ход больше не получила");
      assert.ok(j.items.some((x: any) => x.k === "note" && /Вкладка переходит на резерв: Claude → CX CLI \(Лимит подписки .* исчерпан\)/.test(x.text)));
      assert.ok(!j.items.some((x: any) => x.k === "actions"), "кнопки «Продолжить» о неразобранном отчёте нет");
    });
    ok("Ф9: счётчик автоцепочки смену программы переживает — разбор на резерве той же глубины, а не следующей и не нулевой", () => {
      assert.equal(t.c.turnDepth, 2);
      assert.equal(t.c.chainOf.get(w.id), 2);
      assert.ok(!xp.includes("Лимит автоцепочки исчерпан"));
    });
    // первый ход («Отправил.») шёл на глубине 1, поставленной проверкой: его уведомление «разобрал» не считаем
    const seen = t.notices.length;
    reply(xsess!, say("Разобрал: всё на месте."));
    await endTurn(xsess!);
    ok("Ф9: отчёт разобран один раз — одно уведомление «разобрал», ни одного «не разобрал», ящик пуст", () => {
      const after = t.notices.slice(seen);
      assert.equal(after.filter((n) => n.title === "Джарвис разобрал отчёт агента").length, 1);
      assert.equal(t.notices.filter((n) => n.title === "Джарвис не разобрал отчёт агента").length, 0);
      assert.equal((t.c as any).outbox.all().length, 0);
    });
    // Запуск, уже сделавший шаг, сам программу не меняет: исполнитель на Claude стоит на своей модели
    const cw = t.c.startWorker({ projectId: "doc:fb", task: "Работа на Claude", model: "tier:mid", mode: "default", lead: "jarvis", role: "work", parentRunId: g.id });
    ok("Ф9: исполнитель, созданный при закрытом Claude, идёт на резерве вкладки, который умеет его роль (CX пропущен — не исполнитель), с заметкой", () => {
      assert.equal(cw.model, "gm/gm-mid");
      assert.ok(cw.items.some((x: any) => x.k === "note" && /^Запуск на резерве роли: Лимит подписки .* исчерпан: идёт резерв gm\/tier:mid$/.test(x.text)));
    });
    for (const r of t.c.runs.values()) r.stop();
  }

  // ---------- Исполнитель, сделавший шаг, программу не меняет; продолжение — новым запуском с выжимкой ----------
  {
    const t = stand({ fallbacks: ["gm/tier:mid"] });
    await t.c.models();
    t.c.sendJarvis("Сделай работу");
    await tick();
    const js = talk(t.cs);
    init(js, "j-1");
    await jarvisTools(js).dispatch_worker.handler({ project: "Fb", role: "inspect", task: "Посмотри файлы проекта и опиши" }, {});
    const w = [...t.c.runs.values()].find((r) => r.kind === "worker")!;
    const was = w.model;
    const ws = t.cs.sessions.at(-1)!;
    init(ws, "w-1");
    t.c.sendRun(w.id, "OWNER_CORRECTION API экспорта сохрани");
    await tick();
    reply(ws, say("Прочитал половину файлов."));
    ws.push({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
    const LIMIT = "API Error: 429 You have hit your usage limit.";
    ws.push({ type: "assistant", error: "rate_limit", message: { id: `fb${++fakeMsg.id}`, model: "<synthetic>", content: [say(LIMIT)] } });
    ws.push({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: LIMIT, terminal_reason: "api_error", duration_ms: 10, num_turns: 1 });
    await tick();
    await tick();
    ok("Ф9: исполнитель, уже сделавший шаг, при пустой квоте сам программу не меняет — остаётся на своей модели, процесс резерва не поднят", () => {
      assert.equal(w.model, was);
      assert.equal(t.gs.sessions.length, 0);
    });
    // Продолжение — решение ведущего: новый запуск на другой программе с выжимкой прежнего
    const g = t.c.jarvis();
    const unknown = t.c.dispatchRun(g, { project: "Fb", role: "inspect", model: "gm/tier:mid", task: "Продолжи разведку файлов", continueOf: "nope1234" }, false);
    const go = t.c.dispatchRun(g, { project: "Fb", role: "inspect", model: "gm/tier:mid", task: "Продолжи разведку файлов", continueOf: w.id }, false);
    await tick();
    const first = t.gs.sessions.find((s) => (s.prompts[0] ?? "").includes("Продолжение работы исполнителя"))?.prompts[0] ?? "";
    ok("Ф9: continueOf — новый исполнитель получает задачу и последний отчёт прежнего в рамке и напоминание про git status; чужой id — отказ", () => {
      assert.match(unknown.text, /^Не отправил: запуск nope1234 не найден среди твоих исполнителей/);
      assert.equal(go.ok, true, go.text);
      assert.ok(first.startsWith(`Продолжение работы исполнителя #/r/${w.id}`), first.slice(0, 200));
      assert.ok(first.includes("Посмотри файлы проекта и опиши") && first.includes("начни с git status"));
      assert.equal(first.split("OWNER_CORRECTION").length, 2);
      assert.match(first, /\[Начало выжимки прежнего исполнителя · метка [0-9a-f]{12}/);
      assert.ok(first.trimEnd().endsWith("Продолжи разведку файлов"));
    });
    for (const r of t.c.runs.values()) r.stop();
  }

  // ---------- Без резерва: отчёт виден владельцу и ждёт сброса, хода нет; после сброса уходит один раз ----------
  {
    const t = stand();
    await t.c.models();
    const j = t.c.sendJarvis("Разведай");
    await tick();
    const js = talk(t.cs);
    init(js, "j-1");
    await jarvisTools(js).dispatch_worker.handler({ project: "Fb", role: "inspect", model: "gm/tier:mid", task: "Разведай устройство проекта" }, {});
    reply(js, say("Отправил."));
    await endTurn(js);
    t.c.quota.set("claude", Date.now() + 3600e3);
    const ws = t.gs.sessions[0]!;
    init(ws, "w-1");
    reply(ws, say("Итог: готово."));
    await endTurn(ws);
    (t.c as any).flushReports(); // повторная проверка заметку не дублирует
    const held = reports(j);
    ok("Ф9: без резерва отчёт лежит в ленте с причиной и сроком, ход не начат, одна заметка и одно уведомление", () => {
      assert.equal(js.prompts.length, 1);
      assert.equal(t.xs.sessions.length, 0);
      assert.equal(held.length, 1);
      assert.equal(held[0].wait?.why, "разберёт после сброса лимита");
      assert.equal(j.items.filter((x: any) => x.k === "note" && /Отчёт ждёт: Лимит подписки .* исчерпан, резерва в списке нет/.test(x.text)).length, 1);
      assert.equal(t.notices.filter((n) => n.title === "Отчёт агента ждёт сброса лимита Джарвиса").length, 1);
      assert.equal((t.c as any).outbox.all().length, 1);
    });
    t.c.quota.set("claude", 0);
    (t.c as any).flushReports();
    await tick();
    ok("Ф9: квота открылась — отчёт уходит Джарвису один раз, пометка ожидания снята, приём ещё не подтверждён", () => {
      assert.equal(js.prompts.length, 2);
      assert.equal((js.prompts.at(-1) ?? "").split("Итог: готово.").length - 1, 1);
      assert.deepEqual(reports(j).map((r: any) => !!r.wait), [false]);
      assert.equal((t.c as any).outbox.all().length, 1);
    });
    await endTurn(js);
    ok("Ф9: итог по этому сообщению снимает отчёт", () => assert.equal((t.c as any).outbox.all().length, 0));
    for (const r of t.c.runs.values()) r.stop();
  }

  // ---------- Ход по реплике владельца оборвала квота: новый разговор на резерве продолжает ответ ----------
  {
    const t = stand({ fallbacks: ["cx/tier:mid"] });
    await t.c.models();
    const j = t.c.sendJarvis("Сколько проектов в работе?");
    await tick();
    const js = talk(t.cs);
    init(js, "j-1");
    js.push({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
    const LIMIT = "API Error: 429 You have hit your usage limit.";
    js.push({ type: "assistant", error: "rate_limit", message: { id: `fb${++fakeMsg.id}`, model: "<synthetic>", content: [say(LIMIT)] } });
    js.push({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: LIMIT, terminal_reason: "api_error", duration_ms: 10, num_turns: 1 });
    await tick();
    await tick();
    const xp = t.xs.sessions.at(-1)?.prompts.at(-1) ?? "";
    ok("Ф9: ход по реплике владельца оборвала квота — вкладка на резерве, новый разговор получил реплику в пакете и просьбу продолжить ответ", () => {
      assert.notEqual(t.c.jarvis().id, j.id);
      assert.ok(xp.includes("Сколько проектов в работе?"));
      assert.ok(xp.includes("Продолжи ответ владельцу с того места, не повторяя сделанного."));
      assert.equal(t.xs.sessions.at(-1)!.prompts.length, 1);
    });
    for (const r of t.c.runs.values()) r.stop();
  }

  // ---------- Список резервов от владельца проверяется как модель ведущего ----------
  {
    const t = stand();
    await t.c.models();
    const bad = (raw: unknown) => {
      try {
        t.c.catalog.fallbacksValue(raw, "Джарвису");
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    };
    ok("Ф9: резервы — модели ведущего: известная программа-ведущий проходит ссылкой, неизвестная модель, не список и больше четырёх — отказ", () => {
      assert.deepEqual(t.c.catalog.fallbacksValue(["cx/tier:mid", "cx/tier:mid"], "Джарвису"), ["cx/tier:mid"]);
      assert.equal(bad(["nope"]), "Неизвестная модель");
      assert.equal(bad("cx/tier:mid"), "Резервы — список моделей");
      assert.match(bad(["cx/tier:mid", "gm/tier:mid", "cx/tier:top", "gm/tier:top", "tier:mid"]) ?? "", /не больше 4/);
    });
  }

  // ---------- Вложение ведущему меряется по программе, которая его получит ----------
  {
    // Скан без текста: Claude читает PDF сам, CX нужны страницы картинками, и они ещё не готовы
    const attachments = {
      checkMessage: (ids: string[]) => ids, compose: (text: string) => ({ content: text, mediaBytes: 0 }), refs: (ids: string[]) => ids.map((id) => ({ id, name: id, kind: "pdf", size: 1 })),
      markSent: () => undefined, meta: (id: string) => ({ id, name: id, kind: "pdf", size: 1 }), documentProblem: (_ids: string[], native: boolean) => (native ? null : "Страницы PDF ещё готовятся"),
    };
    const t = stand({ fallbacks: ["cx/tier:mid"] }, { attachments });
    await t.c.models();
    const j = t.c.sendJarvis("Посмотри скан", ["scan"]);
    await tick();
    const js = talk(t.cs);
    init(js, "j-1");
    reply(js, say("Посмотрел."));
    await endTurn(js);
    t.c.quota.set("claude", Date.now() + 3600e3);
    let refused = "";
    try {
      t.c.sendJarvis("И этот", ["scan"]);
    } catch (e) {
      refused = (e as Error).message;
    }
    ok("вложение ведущему: на Claude скан уходит, а при закрытой квоте меряется по резерву — отказ до переезда, разговор прежний", () => {
      assert.equal(js.prompts.length, 1);
      assert.equal(refused, "Страницы PDF ещё готовятся");
      assert.deepEqual([t.c.jarvis().id, j.status, t.xs.sessions.length], [j.id, "idle", 0]);
    });
    for (const r of t.c.runs.values()) r.stop();

    // Страница разговора (sendRun) по маршруту свободный разговор не переносит: сообщение получает его же программа
    const onPage = async (over: Record<string, unknown>, shut = false) => {
      const p = stand(over, { attachments });
      await p.c.models();
      if (shut) p.c.quota.set("claude", Date.now() + 3600e3);
      const run = p.c.sendJarvis("Привет");
      await tick();
      const sdk = (shut ? p.xs : p.cs).sessions.find((s) => s.options?.mcpServers?.jarvis)!;
      init(sdk, "p-1");
      reply(sdk, say("Слушаю."));
      await endTurn(sdk);
      p.c.quota.set("claude", 0);
      const send = () => {
        try {
          return p.c.sendRun(run.id, "Посмотри скан", ["scan"]).model;
        } catch (e) {
          return (e as Error).message;
        }
      };
      /** Разговор большой, и последний ход кончился давно: следующая реплика владельца начнёт новый. */
      const age = () => {
        (run.items.findLast((x) => x.k === "result") as any).t = Date.now() - 120 * 60e3;
        run.ctx = 300_000;
      };
      return { ...p, run, sdk, send, age };
    };
    const NOT_READY = "Страницы PDF ещё готовятся";
    const reserve = await onPage({ fallbacks: ["cx/tier:mid"] }, true);
    const toReserve = [reserve.run.model, reserve.send(), reserve.run.status, reserve.sdk.prompts.length];
    const stays = await onPage({});
    stays.settings.roles.lead.model = "cx/tier:mid";
    const toClaude = [stays.send(), stays.run.status, stays.xs.sessions.length];
    ok("вложение со страницы разговора меряется программой самого разговора: на резерве — отказ, хотя квота выбора уже открылась; на Claude скан уходит, хотя вкладке выбрана другая программа", () => {
      assert.deepEqual(toReserve, ["cx/cx-mid", NOT_READY, "idle", 1]);
      assert.deepEqual(toClaude, [stays.run.model, "working", 0]);
    });
    const autoHandoff = { enabled: true, minCtx: 200_000, heavyCtx: 0 };
    const leaves = await onPage({ autoHandoff });
    leaves.settings.roles.lead.model = "cx/tier:mid";
    leaves.age();
    const dueToCx = [leaves.send(), leaves.c.jarvis().id === leaves.run.id];
    leaves.c.stayLead("jarvis");
    const kept = [leaves.send(), leaves.c.jarvis().id === leaves.run.id];
    const returns = await onPage({ autoHandoff, fallbacks: ["cx/tier:mid"] }, true);
    returns.age();
    const dueToClaude = [returns.send(), returns.c.jarvis().id === returns.run.id];
    ok("вложение со страницы разговора, когда реплика начнёт новый: меряется маршрутом вкладки в обе стороны; «Остаться в старом» — снова самим разговором", () => {
      assert.deepEqual(dueToCx, [NOT_READY, true]);
      assert.deepEqual(kept, [leaves.run.model, true]);
      assert.deepEqual(dueToClaude, [stays.run.model, false]);
    });
    const passing = await onPage({});
    passing.settings.roles.lead.model = "cx/tier:mid";
    passing.c.handoffLead("jarvis");
    const midway = [passing.c.leads.senior.handingOff, passing.send(), passing.c.leads.senior.hasLate];
    ok("вложение со страницы разговора посреди пересменки ждёт нового разговора и меряется его программой: отказ сразу, а не после пересменки", () => {
      assert.deepEqual(midway, [true, NOT_READY, false]);
    });
    for (const p of [reserve, stays, leaves, returns, passing]) for (const r of p.c.runs.values()) r.stop();
  }

  // ---------- Ф10: маршрут словами для панели и резервы одного запуска из окна новой сессии ----------
  {
    const t = stand({ fallbacks: ["cx/tier:mid"] });
    await t.c.models();
    const jv = () => t.c.leadsView().find((l) => l.senior)!.route;
    const calm = jv();
    const openRun = t.c.runRoute({ model: "tier:mid", mode: "default" });
    const reset = Date.now() + 3600e3;
    t.c.quota.set("claude", reset);
    const shut = jv();
    // Окно новой сессии: свои резервы запуска вместо резервов роли; CX не исполнитель — пропущен, GM берёт работу на чтение
    const viaOwn = t.c.runRoute({ model: "tier:mid", mode: "default", fallbacks: ["cx/tier:mid", "gm/tier:mid"] });
    const viaPlan = t.c.runRoute({ model: "tier:mid", mode: "plan", fallbacks: ["gm/tier:mid"] });
    const viaNone = t.c.runRoute({ model: "tier:mid", mode: "default", fallbacks: [] });
    const viaLead = t.c.runRoute({ model: "tier:mid", mode: "default" });
    ok("Ф10: маршрут вкладки для панели — при открытой квоте без причины; закрыта — резерв с подписью, причина про выбор без ссылки на резерв, срок сброса", () => {
      assert.deepEqual([calm.why, calm.until, calm.waiting], ["", undefined, undefined]);
      assert.equal(shut.model, "cx/cx-mid");
      assert.ok(shut.label && !shut.label.includes("tier:"), shut.label);
      assert.match(shut.why, /^Лимит подписки .* исчерпан/);
      assert.ok(!shut.why.includes("идёт резерв"), shut.why);
      assert.equal(shut.until, reset);
    });
    ok("Ф10: маршрут окна новой сессии — открытая модель идёт сама; свои резервы запуска заменяют резервы роли, пустой список — ожидание с флагом", () => {
      assert.deepEqual([openRun.why, openRun.waiting], ["", undefined]);
      assert.equal(viaOwn.model, "gm/gm-mid");
      assert.match(viaOwn.why, /^Лимит подписки .* исчерпан$/);
      // режима плана у GM нет: резерв пропущен, запуск ждёт сброса
      assert.equal(viaPlan.waiting, true);
      assert.match(viaPlan.why, /резервы тоже недоступны$/);
      assert.deepEqual([viaNone.waiting, viaNone.until], [true, reset]);
      assert.match(viaNone.why, /резерва в списке нет$/);
      // резерв роли — CX, он исполнителем не бывает: запуск ждёт сброса
      assert.equal(viaLead.waiting, true);
    });
    const bad = (raw: unknown) => {
      try {
        t.c.runFallbacksValue(raw);
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    };
    ok("Ф10: резервы запуска — любые модели реестра (и без права вести разговор), неизвестная, не список и больше четырёх — отказ", () => {
      assert.deepEqual(t.c.runFallbacksValue(["gm/tier:mid", "gm/tier:mid", "tier:low"]), ["gm/tier:mid", "tier:low"]);
      assert.equal(bad(["nope"]), "Неизвестная модель резерва «nope»");
      assert.equal(bad("gm/tier:mid"), "Резервы — список моделей");
      assert.match(bad(["gm/tier:mid", "gm/tier:low", "tier:low", "tier:mid", "gm/tier:top"]) ?? "", /не больше 4/);
    });
    // Запуск из окна: свои резервы применяются при создании, пустой список — отказ по лимиту, как без резервов
    const own = t.c.startWorker({ projectId: "doc:fb", task: "Разведка из окна", model: "tier:mid", mode: "default", role: "inspect", fallbacks: ["gm/tier:mid"] });
    let refused = "";
    try {
      t.c.startWorker({ projectId: "doc:fb", task: "Работа из окна", model: "tier:mid", mode: "default", fallbacks: [] });
    } catch (e) {
      refused = (e as Error).message;
    }
    ok("Ф10: запуск из окна новой сессии идёт на своём резерве с заметкой; пустой список резервов при закрытой квоте — отказ словами лимита", () => {
      assert.equal(own.model, "gm/gm-mid");
      assert.ok(own.items.some((x: any) => x.k === "note" && /^Запуск на своём резерве: Лимит подписки .* исчерпан: идёт резерв gm\/tier:mid$/.test(x.text)));
      assert.match(refused, /исчерпан.* до сброса не стартуют/);
    });
    for (const r of t.c.runs.values()) r.stop();
  }

  // ---------- Окна новой сессии и помощника: одна кнопка на уровень, программа — отдельным выбором ----------
  {
    const r = (value: string, group: string, tier: "top" | "mid" | "low") => ({ value, label: `${tier} — ${value}`, hint: "", group, tier, ref: true });
    const list = [r("tier:mid", "Claude Code", "mid"), r("tier:low", "Claude Code", "low"), r("tier:top", "Claude Code", "top"), r("cx/tier:mid", "ChatGPT", "mid"), r("cx/tier:top", "ChatGPT", "top"), { value: "claude-x", label: "X", hint: "" }];
    const shape = tierRefs(list);
    ok("Ф10: быстрый выбор — уровни без повторов, программы по порядку ядра; смена программы держит уровень, а без него берёт её первый", () => {
      assert.deepEqual(shape.tiers, ["mid", "low", "top"]);
      assert.deepEqual(shape.programs, ["Claude Code", "ChatGPT"]);
      assert.deepEqual(tierState(list, "cx/tier:top"), { tier: "top", program: "ChatGPT" });
      assert.deepEqual(tierState(list, "claude-x"), { tier: "", program: "" });
      assert.equal(pickProgram(list, "tier:top", "ChatGPT"), "cx/tier:top");
      assert.equal(pickProgram(list, "tier:low", "ChatGPT"), "cx/tier:mid");
      assert.equal(pickProgram(list, "claude-x", "ChatGPT"), "cx/tier:mid");
    });
    ok("Ф10: быстрый выбор — уровень остаётся в выбранной программе; у неё уровня нет — первая программа с ним; модель из меню — первая программа", () => {
      assert.equal(pickTier(list, "cx/tier:mid", "top"), "cx/tier:top");
      assert.equal(pickTier(list, "cx/tier:mid", "low"), "tier:low");
      assert.equal(pickTier(list, "claude-x", "mid"), "tier:mid");
      assert.equal(pickTier(list, "tier:mid", "nope"), null);
    });

    // С чего начинают окна: роль из снимка ядра, поверх — выбор владельца в самом окне
    const lv: ModelOption[] = list.map((m) => ({ ...m, efforts: m.value === "tier:low" ? [] : ["low", "medium", "high"] }));
    const role = (pick: Partial<RoleView["pick"]>, now: Partial<NonNullable<RoleView["now"]>> | null): RoleView => ({
      id: "plan", title: "План", about: "", tier: "mid", problem: null, advice: null, pick: { model: "", effort: "", fallbacks: [], ...pick },
      now: now && { engine: "cx", engineTitle: "ChatGPT", model: "cx/sol", modelLabel: "Sol", tier: "mid", effort: "medium", effortFrom: "advice", ...now },
    });
    ok("окна запуска и помощника: модель, мышление и резервы — из роли, «авто» — ссылкой на уровень программы роли; откуда взято, сказано", () => {
      assert.deepEqual(roleStart(lv, role({}, {})), { model: "cx/tier:mid", effort: "medium", fallbacks: [], from: "Из роли «План» · авто" });
      assert.deepEqual(roleStart(lv, role({ model: "claude-x", effort: "high", fallbacks: ["cx/tier:mid"] }, {})), { model: "claude-x", effort: "high", fallbacks: ["cx/tier:mid"], from: "Из роли «План» · твой выбор" });
    });
    ok("окна запуска и помощника: программа роли выключена — рабочая модель основной программы и слова об этом; ролей нет — та же рабочая молча", () => {
      const lost = roleStart(lv, role({ model: "gone/tier:top" }, null), "ChatGPT");
      assert.equal(lost.model, "cx/tier:mid");
      assert.match(lost.from, /роли «План» сейчас недоступна/);
      assert.deepEqual(roleStart(lv, undefined), { model: "tier:mid", effort: "", fallbacks: [], from: "" });
      // Без основной — программа, которая ведёт разговор; одна подписка-исполнитель — она, а не пустая ссылка
      const worker = lv.filter((m) => m.group === "ChatGPT").map((m) => ({ ...m, leadWhy: "только исполнитель" }));
      assert.equal(mainRef([...worker, ...lv.filter((m) => m.group !== "ChatGPT")]), "tier:mid");
      assert.equal(mainRef(worker), "cx/tier:mid");
    });
    ok("окна запуска и помощника: списка моделей от ядра ещё нет (запасной или пустой) — ни модели, ни слов про роль; прислано ядром — выбор есть", () => {
      const none = { model: "", effort: "", fallbacks: [], from: "" };
      const cl = { engine: "claude", engineTitle: "Claude Code", model: "claude-x" };
      for (const wait of [MODEL_OPTIONS, []]) {
        assert.deepEqual(roleStart(wait, role({ effort: "high", fallbacks: ["cx/tier:mid"] }, {}), "ChatGPT"), none);
        assert.deepEqual(planStart(wait, role({}, cl), "Claude Code"), none);
        // «Перевести на основную» берёт цель отсюда же: пусто — кнопки нет
        assert.equal(mainRef(wait, "ChatGPT"), "");
      }
      assert.equal(roleStart(lv, role({}, cl)).model, "tier:mid");
      assert.equal(mainRef(lv, "ChatGPT"), "cx/tier:mid");
    });

    // Режим плана с утверждением есть не у всех программ: в этом списке — у Claude Code, но не у ChatGPT
    const pl = lv.map((m) => ({ ...m, group: m.group ?? "Claude Code", plan: m.group !== "ChatGPT" }));
    const onCx = (id: "plan" | "work", pick: Partial<RoleView["pick"]> = {}) => ({ ...role(pick, {}), id });
    const onCl = (id: "plan" | "work", pick: Partial<RoleView["pick"]> = {}) => ({ ...role(pick, { engine: "claude", engineTitle: "Claude Code", model: "claude-x", effort: "high" }), id });
    const starts = (plan: RoleView, work: RoleView, from: ModelOption[] = pl) => ({ plan: planStart(from, plan, "ChatGPT"), work: roleStart(from, work, "ChatGPT") });
    const pickOf = (r: ReturnType<typeof sessionPick>) => [r.mode, r.model, r.plan];
    ok("«Новая сессия»: «План» на программе без режима плана, «Работа» на другой — окно открывается в работе, «Сначала план» включается на программе с этим режимом и говорит об этом", () => {
      const s = starts(onCx("plan"), onCl("work"));
      assert.deepEqual(pickOf(sessionPick(pl, s, {}, null)), ["default", "tier:mid", true]);
      const on = sessionPick(pl, s, {}, "plan");
      assert.deepEqual(pickOf(on), ["plan", "tier:mid", true]);
      assert.equal(on.start.from, "Режима «Сначала план» у ChatGPT нет — взята рабочая модель Claude Code");
      // Совет по мышлению был для другой программы; названное владельцем остаётся
      assert.equal(on.effort, "");
      assert.equal(sessionPick(pl, starts(onCx("plan", { effort: "low" }), onCl("work")), {}, "plan").effort, "low");
    });
    ok("«Новая сессия»: «План» на программе с режимом плана, «Работа» на программе без него — план остаётся на выбор из любого режима", () => {
      const s = starts(onCl("plan"), onCx("work"));
      assert.deepEqual(pickOf(sessionPick(pl, s, {}, null)), ["plan", "tier:mid", true]);
      assert.deepEqual(pickOf(sessionPick(pl, s, {}, "auto")), ["auto", "cx/tier:mid", true]);
      assert.deepEqual(pickOf(sessionPick(pl, s, {}, "plan")), ["plan", "tier:mid", true]);
    });
    ok("«Новая сессия»: модель без режима плана выбрана в окне или другой программы нет — плана в списке нет и режим «С подтверждением»; вернулись к роли — план на месте", () => {
      const s = starts(onCl("plan"), onCl("work"));
      assert.deepEqual(pickOf(sessionPick(pl, s, { model: "cx/tier:top" }, "plan")), ["default", "cx/tier:top", false]);
      assert.deepEqual(pickOf(sessionPick(pl, s, {}, "plan")), ["plan", "tier:mid", true]);
      const only = pl.filter((m) => m.group === "ChatGPT");
      const one = sessionPick(only, starts(onCx("plan"), onCx("work"), only), {}, "plan");
      assert.deepEqual(pickOf(one), ["default", "cx/tier:mid", false]);
      assert.equal(one.start.from, "Из роли «План» · авто");
    });

    ok("модель, которой нет в списке, — словами: уровень и программа из ссылки, а не служебный id; до списка ядра недоступной не называется", () => {
      assert.equal(goneOption(lv, "tier:mid").label, "Рабочая — сейчас недоступна");
      assert.equal(goneOption(lv, "gm/tier:top").label, "Старшая (gm) — сейчас недоступна");
      assert.equal(goneOption(lv, "gm/some-pro").label, "some-pro — сейчас недоступна");
      // Полное имя модели Claude Code работает и вне списка: названа, но не объявлена недоступной
      assert.equal(goneOption(lv, "claude-y-5-1").label, "y 5.1");
      assert.equal(goneOption(lv, "default").label, "По умолчанию");
      assert.deepEqual(goneOption(MODEL_OPTIONS, "gm/tier:mid"), { value: "gm/tier:mid", label: "Рабочая (gm)", hint: "" });
      setModelTitles([{ value: "gm/tier:mid", label: "Рабочая — сейчас Pro" }]);
      assert.equal(modelName("gm/tier:mid"), "Рабочая · Pro");
      setModelTitles([]);
    });

    ok("вкладка ведущего: у Джарвиса — роль, даже если ядро прислало и прежние настройки; снимка нет — роль из настроек, ролей нет — прежние настройки; у помощника — его профиль", () => {
      const own = { model: "cx/sol", effort: "low", fallbacks: ["tier:mid"] };
      const old = { jarvisModel: "claude-x", jarvisEffort: "high", jarvisFallbacks: ["tier:low"] };
      assert.deepEqual(leadPick(own, { model: "cx/tier:mid", effort: "", fallbacks: [] }, old), { model: "cx/tier:mid", effort: "", fallbacks: [] });
      const roles = { lead: { model: "tier:low", effort: "low", fallbacks: [] } } as unknown as Settings["roles"];
      assert.deepEqual(leadPick(null, undefined, { ...old, roles }), { model: "tier:low", effort: "low", fallbacks: [] });
      assert.deepEqual(leadPick(own, undefined, old), { model: "claude-x", effort: "high", fallbacks: ["tier:low"] });
      assert.deepEqual(leadPick(own, undefined, undefined), own);
      assert.deepEqual(leadPick(null, undefined, undefined), { model: "default", effort: "", fallbacks: undefined });
    });
    ok("окна запуска и помощника: выбор в окне сильнее роли; ушедшая модель возвращается к роли, лишний уровень — «по умолчанию», резерв роли на выключенной программе и сам выбор в резервы не идут", () => {
      const start = roleStart(lv, role({ fallbacks: ["tier:mid", "gone/tier:mid"] }, {}));
      assert.deepEqual(pickNow(lv, start, {}), { model: "cx/tier:mid", effort: "medium", fallbacks: ["tier:mid"] });
      assert.deepEqual(pickNow(lv, start, { model: "tier:low" }), { model: "tier:low", effort: "", fallbacks: ["tier:mid"] });
      assert.deepEqual(pickNow(lv, start, { model: "gone/x", effort: "" }), { model: "cx/tier:mid", effort: "", fallbacks: ["tier:mid"] });
      assert.deepEqual(pickNow(lv, start, { model: "tier:mid", fallbacks: ["tier:mid", "cx/tier:mid"] }).fallbacks, ["cx/tier:mid"]);
    });
  }

  fs.rmSync(root, { recursive: true, force: true });
}
