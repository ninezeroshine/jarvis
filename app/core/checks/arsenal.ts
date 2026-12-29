// Скиллы и MCP: кому какой сервер достаётся, что выключил владелец, что закрыто как секрет. Папки и файлы настроек выдуманы,
// программы подменены. Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AGENT_BROWSER, BUILTIN_BROWSER } from "../browser.ts";
import { MCP_KEYS_RULE, ownerReasons } from "../commands.ts";
import { Control } from "../control.ts";
import { claude } from "../engines/claude.ts";
import type { Engine } from "../engines/types.ts";
import { JARVIS_MCP, mcpRefusal, ownerMcp, pickMcp } from "../mcp.ts";
import { decide, inspectPolicy, type PolicyFacts, preGate } from "../policy.ts";
import { ARSENAL_DEFAULT } from "../schedule.ts";
import { CORE_DIR, emptyServices, fakeSettings, init, multiSdk, ok, snap, tick, until } from "./kit.ts";

const put = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const json = (file: string, v: unknown) => put(file, JSON.stringify(v));
const srv = (command: string) => ({ command });

export async function arsenal() {
  table();
  secrets();
  // Не во временной папке: чтение там разрешено всем, и проверка чтения скилла ничего бы не доказала
  const root = fs.mkdtempSync(path.join(CORE_DIR, "..", ".check-arsenal-"));
  try {
    await runs(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Набор серверов запуска: роль, задача, правила проекта, выключатель владельца, программа. */
function table() {
  const all = { global: { context7: srv("c7"), orders: srv("o"), notes: srv("n"), "chrome-devtools": srv("cd") }, own: { shop: srv("s"), playwright: srv("p") } };
  const pick = (over: Partial<Parameters<typeof pickMcp>[0]>) => {
    const p = pickMcp({ role: "work", delegated: true, docs: "", task: "Поправь текст", ...all, ...over });
    return p && Object.keys(p.servers).sort().join(" ");
  };
  const task = "Сверь orders через chrome-devtools";
  const rows: [string, Partial<Parameters<typeof pickMcp>[0]>, string | null][] = [
    ["работа: свои проекта и «каждому», личные владельца — нет", {}, "context7 playwright shop"],
    ["работа: названное в задаче, браузер — тоже по имени", { task }, "chrome-devtools context7 orders playwright shop"],
    ["работа: названное в правилах проекта, но не браузер", { docs: "Бери notes и chrome-devtools" }, "context7 notes playwright shop"],
    ["работа: «каждому» выбирает владелец", { always: [] }, "playwright shop"],
    ["план: без браузеров и «каждому»", { role: "plan", task }, "orders shop"],
    ["разведка: ничего, даже названное в задаче", { role: "inspect", task }, ""],
    ["разведка: запрошенное ведущим явно", { role: "inspect", ask: ["notes"] }, "notes"],
    ["ручная сессия живёт по настройкам владельца", { delegated: false }, null],
    ["выключенное владельцем — ни по имени, ни по запросу, ни у проекта", { task, ask: ["orders"], off: ["orders", "shop", "context7"] }, "chrome-devtools playwright"],
    ["программа не принимает MCP владельца", { task, refuses: (c) => mcpRefusal({ title: "X", traits: { ownerMcp: false } }, c) }, ""],
    ["после перезапуска: прежние возвращаются, выключенное и не данное — нет", { role: "inspect", named: ["orders (в задаче)", "notes (правила проекта)", "context7 (не дан: x)"], off: ["notes"] }, "orders"],
    ["файл запуска пропал", { own: { shop: srv("C:\\нет\\shop.exe") }, always: [], exists: () => false }, ""],
    ["имя встроенного сервера ядра не занять", { own: { owner: srv("чужой") }, always: [] }, ""],
  ];
  ok("MCP исполнителя: каждая роль получает только своё, выключенное владельцем не возвращается никаким путём", () => {
    for (const [what, over, want] of rows) assert.equal(pick(over), want, what);
  });
}

/** Ключи MCP и личная папка настроек закрыты всем, кто работает без владельца. */
function secrets() {
  const facts = (over: Partial<PolicyFacts>) =>
    ({ kind: "worker", role: "work", mode: "auto", cwd: path.join(CORE_DIR, ".."), planAuto: false, runGrants: true, ownerServer: false, grants: [], browser: () => ({ kind: "free" }), ...over }) as PolicyFacts;
  const v = (name: string, input: Record<string, unknown>, over: Partial<PolicyFacts>) => {
    const x = decide({ name, input }, facts(over)) as any;
    return x.do === "answer" ? x.result.behavior : x.do;
  };
  const dir = path.dirname(JARVIS_MCP);
  ok("ключи MCP в ~/.jarvis/mcp.json: чтение — отказ и на Турбо, поиск по папке — отказ ведущему и разведке, команда — карточка владельца", () => {
    for (const file_path of [JARVIS_MCP, "~/.jarvis/mcp.json"]) {
      for (const over of [{ access: "turbo" }, { kind: "jarvis", role: null }, { role: "inspect", mode: "default", toolPolicy: inspectPolicy }] as Partial<PolicyFacts>[]) assert.equal(v("Read", { file_path }, over), "deny", file_path);
      assert.equal(preGate({ name: "Read", input: { file_path } }, facts({ access: "turbo" }), false)?.decision, "deny");
    }
    for (const over of [{ kind: "jarvis", role: null }, { role: "inspect", mode: "default", toolPolicy: inspectPolicy }] as Partial<PolicyFacts>[])
      for (const p of [dir, "~/.jarvis", "~", "~/.claude"]) assert.equal(v("Grep", { path: p, pattern: "KEY", output_mode: "content" }, over), "deny", p);
    for (const cmd of ["cat ~/.jarvis/mcp.json", "cd ~/.jarvis && cat mcp.json"]) assert.ok(ownerReasons(cmd, "bash").includes(MCP_KEYS_RULE), cmd);
  });
}

/** Те же правила на настоящем пути запуска: что уходит программе. */
async function runs(root: string) {
  const [home, proj] = [path.join(root, "home"), path.join(root, "proj")];
  const skill = (dir: string, name: string) => (put(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: Скилл ${name}\n---\n\nТекст\n`), path.join(dir, name, "SKILL.md"));
  const mine = skill(path.join(home, ".claude", "skills"), "mine");
  const muted = skill(path.join(home, ".claude", "skills"), "muted");
  skill(path.join(proj, ".claude", "skills"), "local");
  fs.mkdirSync(path.join(proj, ".git"));
  json(path.join(proj, ".mcp.json"), { mcpServers: { shop: { command: "shop" }, dropped: { command: "x" } } });
  const [claudeJson, ownFile] = [path.join(root, "claude.json"), path.join(root, "jarvis-mcp.json")];
  json(claudeJson, { mcpServers: { bencho: srv("b"), orders: srv("o") }, projects: { [proj]: { disabledMcpjsonServers: ["dropped"] } } });
  json(ownFile, { mcpServers: { orders: srv("own-o") } });
  const [cs, gx] = [multiSdk(), multiSdk()];
  const gemini: Engine = {
    id: "gx", title: "GX", traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: false, skills: "index", projectRules: false },
    resolve: (n) => (n === "m1" ? n : null), models: async () => [{ id: "m1", title: "M1", hint: "", efforts: [] }], efforts: () => [], available: async () => ({ ok: true }), query: gx.q,
  };
  const settings = fakeSettings({ engines: { gx: { on: true } }, browser: { on: true }, arsenal: { ...ARSENAL_DEFAULT, skillsOff: ["muted", "local"], mcpOff: ["bencho"] } }) as any;
  const make = () => new Control({
    emit: () => undefined, projects: () => [{ id: "doc:p", name: "P", path: proj, kind: "documents", status: "active", sessionIds: [] }] as any[], ...emptyServices, settings: () => settings, query: cs.q, engines: [claude({ query: cs.q }), gemini],
    persist: false, reportGapMs: 0, mcpConfig: claudeJson, mcpOwn: ownFile, builtinBrowser: BUILTIN_BROWSER, skillsHome: home,
  } as any);
  const c = make();
  await c.models();
  const start = async (model: string, o: Record<string, unknown> = {}) => {
    const from = model.startsWith("gx") ? gx : cs;
    const n = from.sessions.length;
    const r = c.startWorker({ projectId: "doc:p", task: "Проверь bencho и orders", model, mode: "auto", ...o } as any);
    await until(() => from.sessions.length > n);
    const s = from.sessions[n]!;
    return { r, s, o: s.options, servers: Object.keys(s.options.mcpServers ?? {}).sort() };
  };
  try {
    const work = await start("opus", { role: "work" });
    const manual = await start("opus");
    const foreign = await start("gx/m1", { role: "work" });
    ok("запуск: исполнитель получает строгий список своих серверов, запись для Jarvis сильнее личной, отключённое проектом и владельцем — нет; ручной сессии выключенный сервер закрыт", () => {
      assert.deepEqual([work.servers, work.o.strictMcpConfig, work.o.mcpServers.orders.command], [["orders", "owner", "shop"], true, "own-o"]);
      assert.deepEqual(manual.o.settings.deniedMcpServers, [{ serverName: "bencho" }]);
      assert.deepEqual(foreign.servers, ["owner"]);
    });
    ok("скилл, выключенный владельцем, погашен у Claude Code и не попадает в список другой программе; свои скиллы проекта остаются", () => {
      assert.equal(work.o.settings.skillOverrides.muted, "off");
      const text = String(foreign.o.systemPrompt?.append ?? "");
      assert.ok(text.includes("mine") && text.includes("local"));
      assert.ok(!text.includes("- muted"));
    });
    const signal = () => ({ signal: new AbortController().signal, toolUseID: "t" });
    const read = (await work.o.canUseTool("Read", { file_path: mine }, signal())).behavior;
    const asked = work.o.canUseTool("Read", { file_path: muted }, signal());
    await tick();
    const card = work.r.items.findLast((x) => x.k === "permission") as any;
    if (card) c.decide(work.r.id, card.id, { kind: "permission", allow: false });
    const closed = (await asked).behavior;
    ok("файл включённого скилла читается сам, выключенного — только карточкой", () => assert.deepEqual([read, !!card, closed], ["allow", true, "deny"]));

    const no: [string, string | null, RegExp][] = [
      ["выключенный владельцем", c.mcpAsk(proj, "work", ["bencho"], "opus"), /выключены в Арсенале/],
      ["которого нет", c.mcpAsk(proj, "work", ["ordres"], "opus"), /не найден/],
      ["программе, которая их не принимает", c.mcpAsk(proj, "work", ["orders"], "gx/m1"), /не принимает/],
      ["браузерный разведке", (json(claudeJson, { mcpServers: { playwright: srv("p") } }), c.mcpAsk(proj, "inspect", ["playwright"], "opus")), /только исполнителю с правками/],
    ];
    ok("сервер, который исполнитель не получил бы, ведущему не обещают: отказ с причиной; годный проходит", () => {
      for (const [what, said, re] of no) assert.match(said ?? "", re, what);
      assert.equal(c.mcpAsk(proj, "work", ["playwright"], "opus"), null);
    });

    const browser = await start("opus", { role: "work", browser: true });
    settings.arsenal.mcpOff = [AGENT_BROWSER];
    assert.throws(() => c.browserFor("work"), /выключен в Арсенале/);
    settings.arsenal.mcpOff = [];
    settings.browser.on = false;
    const off = await start("opus", { role: "work", task: "Открой chrome-devtools" });
    ok("браузер исполнителя идёт с закрытыми адресами панели; выключенный владельцем по имени в задаче не открывается", () => {
      assert.ok(browser.o.mcpServers[AGENT_BROWSER].args.some((x: string) => x.startsWith("--blockedUrlPattern=")));
      assert.ok(!off.servers.includes(AGENT_BROWSER));
    });

    // Перезапуск ядра: продолжение поднимает те же серверы, кроме выключенных за это время
    json(claudeJson, { mcpServers: { orders: srv("o"), notes: srv("n") } });
    settings.browser.on = true;
    const scout = await start("opus", { role: "inspect", mode: "default", mcp: ["orders", "notes"] });
    init(scout.s, "scout");
    await tick();
    const saved = snap(scout.r);
    settings.arsenal.mcpOff = ["notes"];
    const again = make();
    await again.models();
    again.restoreAll([saved]);
    const n = cs.sessions.length;
    again.sendRun(scout.r.id, "Продолжай");
    await until(() => cs.sessions.length > n);
    const back = Object.keys(cs.sessions[n]!.options.mcpServers ?? {}).sort();
    for (const r of again.runs.values()) r.stop();
    ok("после перезапуска ядра исполнитель продолжает со своими серверами; выключенный владельцем за это время не возвращается", () => {
      assert.deepEqual([scout.servers, back], [["notes", "orders", "owner"], ["orders", "owner"]]);
    });
  } finally {
    for (const r of c.runs.values()) r.stop();
    await tick();
  }
  ok("битый файл настроек Claude Code: исполнитель стартует без личных серверов, а не падает", () => {
    put(claudeJson, "{ битый");
    assert.deepEqual(ownerMcp(claudeJson).global, {});
  });
}
