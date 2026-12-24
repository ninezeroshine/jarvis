// Равные движки (план подписок, фаза 5): выключатель у Claude Code, роли по способностям программы, служебные вызовы
// ждут Claude. Подменённые SDK и программа, настоящий Claude Code не запускается.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Briefs } from "../briefs.ts";
import { Control } from "../control.ts";
import { claude } from "../engines/claude.ts";
import type { Engine } from "../engines/types.ts";
import { fakeSettings, multiSdk, ok, picks, tick } from "./kit.ts";

export async function equalEngines() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-equal-"));
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj);
  const projs = [{ id: "doc:eq", name: "Eq", path: proj, kind: "documents", status: "active", lastAt: Date.now() - 86400e3, sessionIds: [] }] as any[];

  // Каждый вызов Agent SDK (разговор, список моделей, служебный процесс) — здесь: у выключенного Claude их ноль
  const sdk = multiSdk();
  const claudeCalls: string[] = [];
  const q = (p: any) => (claudeCalls.push(p.options?.model ?? "служебный"), sdk.q(p));
  const otherSdk = multiSdk();
  const other: Engine = {
    id: "other", title: "Other CLI", account: "Other Sub",
    traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: false, worker: true, ownerMcp: false, projectRules: false },
    resolve: (n) => (n === "m1" ? n : null), models: async () => [{ id: "m1", title: "M1", hint: "", efforts: [] }], efforts: () => [], available: async () => ({ ok: true }),
    query: otherSdk.q,
  };

  // Старый leads.json (переезд на уровни уже прошёл, отметка есть) и помощник на Claude: чтение файла не трогает
  const leadsFile = path.join(root, "leads.json");
  const oldLeads = JSON.stringify({ tiersRev: 1, leads: [{ id: "abcd1234", name: "Пятница", model: "tier:mid", effort: "", projectIds: ["doc:eq"], about: "", createdAt: 1, closedAt: null }] }, null, 2);
  fs.writeFileSync(leadsFile, oldLeads);
  const settings = fakeSettings({ engines: { claude: { on: false }, other: { on: true } } as Record<string, { on: boolean }>, mainEngine: "claude", roles: picks({ lead: { model: "tier:mid" }, inspect: { model: "tier:low" }, service: { model: "tier:low" } }) });
  const make = () =>
    new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => settings, query: q, engines: [claude({ query: q }), other], persist: false, reportGapMs: 0, leadsFile,
    });
  const ctl = make();
  const tiersRev = JSON.parse(fs.readFileSync(leadsFile, "utf8")).tiersRev;
  const models = await ctl.models();
  const fail = (fn: () => unknown) => {
    try {
      fn();
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };
  const jarvisOff = fail(() => ctl.catalog.leadModelValue("tier:mid", "Джарвису"));
  const inspectOff = fail(() => ctl.catalog.leadModelValue("claude/haiku", "утреннему обходу и разведке"));
  const otherLead = fail(() => ctl.catalog.leadModelValue("other/m1", "помощнику"));
  ok("выключатель Claude Code: список моделей — только включённых программ, у Claude Code ни одного вызова; ведущему его модель не годится со словами ядра", () => {
    assert.deepEqual(models.map((m) => m.value), ["other/m1"]);
    assert.deepEqual(claudeCalls, []);
    assert.equal(models[0]!.leadWhy, "Модель Other CLI пока работает только исполнителем: ведущему нужны инструменты Jarvis, а Other CLI их ещё не получает");
    assert.match(jarvisOff ?? "", /^Claude выключен в настройках/);
    assert.match(inspectOff ?? "", /^Claude выключен в настройках/);
    assert.match(otherLead ?? "", /^Модель Other CLI пока работает только исполнителем: помощнику нужны инструменты Jarvis/);
    assert.deepEqual(ctl.engineList().map((e) => [e.id, e.on, e.lead, e.limited]), [["claude", false, true, false], ["other", true, false, false]]);
  });
  ok("выключатель Claude Code: сводки и утренний обход ждут его и говорят об этом; старый leads.json прочитан без изменений", () => {
    assert.equal(ctl.serviceWait(), "ждут Claude: программа выключена в настройках");
    assert.equal(ctl.meterWait(), "Claude выключен в настройках");
    assert.equal(ctl.morningWait(), "ждёт Claude: программа выключена в настройках");
    assert.equal(fs.readFileSync(leadsFile, "utf8"), oldLeads);
    assert.equal(tiersRev, 1);
  });

  // «Коротко» по проектам: выключенный Claude не зовётся даже кнопкой «Обновить» (tick(true) мимо предохранителя квоты)
  const briefCalls: string[] = [];
  const claudeEngine = ctl.engines.get("claude")!;
  claudeEngine.ask = async (o) => (briefCalls.push(`${o.model} ${o.effort}`), { now: "Идёт работа", next: "Дальше", you: "ничего" });
  const changed: number[] = [];
  const serviceDir = path.join(root, "service");
  const briefs = new Briefs({
    projects: () => projs, sessionsOf: () => [], titleOf: () => "", canSpend: () => true, waits: () => ctl.serviceWait(),
    onChange: () => void changed.push(1), ask: (o) => ctl.roles.ask({ ...o, cwd: serviceDir }), persist: false,
  });
  briefs.force("doc:eq");
  await briefs.tick(true);
  const offCalls = briefCalls.length;
  const offPending = briefs.pending;
  // Обратная сторона: владелец включил Claude Code — та же очередь уходит модели
  settings.engines = { other: { on: true } };
  await briefs.tick(true);
  ok("«коротко» и выключенный Claude Code: ни одного вызова, очередь сохраняется; включённый — очередь уходит модели", () => {
    assert.deepEqual([offCalls, offPending], [0, 1]);
    assert.deepEqual(briefCalls, ["sonnet low"], "модель без префикса и не ссылкой, мышление — совет программы");
    assert.equal(briefs.pending, 0);
    assert.equal(briefs.store["doc:eq"]?.now, "Идёт работа");
    assert.equal(ctl.serviceWait(), null);
    assert.equal(ctl.meterWait(), null);
    assert.equal(ctl.morningWait(), null);
  });
  // Сводки отдали программе без служебных вызовов: ждут и говорят об этом, а не уходят на Claude молча
  settings.roles.service.model = "other/m1";
  briefs.force("doc:eq");
  await briefs.tick(true);
  const otherWait = [ctl.serviceWait(), briefCalls.length];
  // Научилась — сводка уходит ей: имя модели без префикса, папка — которую назвал вызывающий
  const otherAsked: any[] = [];
  other.ask = async (o) => (otherAsked.push(o), { now: "На другой программе", next: "", you: "" });
  await briefs.tick(true);
  const otherSaid = [briefs.store["doc:eq"]?.now, briefCalls.length];
  delete other.ask;
  settings.roles.service.model = "tier:low";
  ok("«коротко» идёт на программе роли «Сводки»: без служебных вызовов — ждёт со словами, с ними — зовёт её, а не Claude", () => {
    assert.deepEqual(otherWait, ["ждут: Other CLI не умеет служебные вызовы: сводки на ней не пишутся", 1]);
    assert.deepEqual(otherSaid, ["На другой программе", 1]);
    assert.deepEqual([otherAsked[0].model, otherAsked[0].effort, otherAsked[0].cwd], ["m1", "", serviceDir]);
  });

  // Лимит программы исчерпан или первый запуск не пройден: ждёт и кнопка, вызова нет. Обратно — сразу зовётся
  const held: (string | null)[][] = [];
  const tryNow = async () => {
    const n = briefCalls.length;
    briefs.force("doc:eq");
    await briefs.tick(true);
    held.push([ctl.serviceWait(), ctl.morningWait(), String(briefCalls.length - n)]);
  };
  ctl.quota.set("claude", Date.now() + 3600e3);
  await tryNow();
  ctl.quota.set("claude", 0);
  settings.setupDone = false;
  await tryNow();
  settings.setupDone = true;
  await tryNow();
  ok("«коротко»: лимит программы исчерпан — ждёт сброса словами и сроком, до конца первого запуска ни сводок, ни обхода; после — зовётся", () => {
    assert.match(held[0]![0]!, /^ждут сброса: Лимит подписки Claude исчерпан, ядро ждёт сброса до /);
    assert.deepEqual(held.map((h) => h[2]), ["0", "0", "1"]);
    assert.deepEqual([held[1]!.slice(0, 2), held[2]!.slice(0, 2)], [["ждут конца первого запуска", "ждёт конца первого запуска"], [null, null]]);
  });

  // Повторный запуск ядра на том же leads.json и включённом Claude Code: второй проход ничего не меняет
  const ctl2 = make();
  await ctl2.models();
  ok("старый leads.json: второй проход ничего не меняет; включённому Claude Code модели помощника снова годятся", () => {
    assert.equal(fs.readFileSync(leadsFile, "utf8"), oldLeads);
    assert.equal(ctl2.catalog.leadModelValue("Opus", "Джарвису"), "opus");
    assert.equal(ctl2.catalog.leadModelValue("claude/tier:mid", "Джарвису"), "tier:mid");
  });

  // MCP владельца: явная просьба о сервере у программы без ownerMcp — отказ до старта, у Claude Code проверка идёт дальше
  const mcpOther = ctl2.mcpAsk(proj, "work", ["context7"], "other/m1");
  const mcpClaude = ctl2.mcpAsk(proj, "work", ["context7"], "opus");
  const mcpNone = ctl2.mcpAsk(proj, "work", [], "other/m1");
  ok("MCP владельца: программа, которая их не принимает, — отказ с причиной до старта, а не молча потерянный сервер; у Claude Code и без просьбы отказа по программе нет", () => {
    assert.match(mcpOther ?? "", /^MCP-серверы владельца \(context7\) программа Other CLI не принимает: исполнитель на модели M1 их не получил бы/);
    assert.ok(!/не принимает/.test(mcpClaude ?? ""), mcpClaude ?? "");
    assert.equal(mcpNone, null);
  });
  const sent = ctl2.startWorker.bind(ctl2);
  const startOther = (() => {
    try {
      sent({ projectId: "doc:eq", task: "Работа с сервером", model: "other/m1", mode: "auto", mcp: ["context7"] });
      return "запущен";
    } catch (e) {
      return `${(e as { code?: number }).code} ${(e as Error).message}`;
    }
  })();
  await tick();
  ok("MCP владельца: ручной запуск на программе без ownerMcp с параметром mcp не стартует — отказ 400, процесс программы не поднят", () => {
    assert.match(startOther, /^400 MCP-серверы владельца \(context7\) программа Other CLI не принимает/);
    assert.equal(otherSdk.sessions.length, 0);
  });
  const keyed = ctl2.startWorker({ projectId: "doc:eq", task: "Работа по ключу", model: "other/m1", mode: "auto" });
  await tick();
  otherSdk.sessions[0]!.push({ type: "system", subtype: "init", session_id: "k", apiKeySource: "Other CLI: вход по ключу" });
  await tick();
  ok("остановка из-за ключа API зовёт войти в подписку той программы, которая вела запуск", () => {
    assert.equal(keyed.status, "error");
    assert.match(keyed.error ?? "", /^Запуск через ключ API \(Other CLI: вход по ключу\) заблокирован[^]*Войди в Other Sub: Настройки → Подписки — и повтори$/);
  });
  for (const r of [...ctl.runs.values(), ...ctl2.runs.values()]) r.stop();
}
