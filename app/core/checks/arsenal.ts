// Арсенал: каталог скиллов, раздача скиллов и MCP запускам, выключатели владельца, чтение файлов скилла, браузер из
// репозитория. Всё на выдуманных папках: настоящие скиллы, ~/.claude.json и браузер владельца здесь не читаются.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { readArsenal } from "../arsenal.ts";
import { AGENT_BROWSER, BUILTIN_BROWSER } from "../browser.ts";
import { MCP_KEYS_RULE, ownerReasons } from "../commands.ts";
import { Control } from "../control.ts";
import { claude } from "../engines/claude.ts";
import { prepareDir } from "../engines/antigravity/setup.ts";
import { settingRoots } from "../owned.ts";
import type { Engine } from "../engines/types.ts";
import { JARVIS_MCP, mcpRefusal, ownerMcp, pickMcp } from "../mcp.ts";
import { decide, inspectPolicy, isSecretPath, preGate, type PolicyFacts } from "../policy.ts";
import { ARSENAL_DEFAULT, cleanArsenal, DEFAULT_SETTINGS } from "../schedule.ts";
import { planSettings, type PatchHost } from "../settings-patch.ts";
import { catalog, INDEX_DESC, INDEX_MAX, plugins, runSkills, skillIndex, withoutSkills } from "../skills.ts";
import { CORE_DIR, endTurn, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, tick } from "./kit.ts";

const md = (name: string, description: string, extra = "") => `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nТекст ${name}\n`;
const put = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const json = (file: string, v: unknown) => put(file, JSON.stringify(v));

/** Выдуманная домашняя папка и проект со скиллами всех видов. */
function world(root: string) {
  const home = path.join(root, "home");
  const proj = path.join(root, "proj");
  const claudeDir = path.join(home, ".claude", "skills");
  const agents = path.join(home, ".agents", "skills");
  put(path.join(claudeDir, "same", "SKILL.md"), md("same", "Одинаковый"));
  put(path.join(agents, "same", "SKILL.md"), md("same", "Одинаковый").replace(/\n/g, "\r\n"));
  put(path.join(claudeDir, "split", "SKILL.md"), md("split", "Личный"));
  put(path.join(agents, "split", "SKILL.md"), md("split", "Общий"));
  put(path.join(proj, ".claude", "skills", "split", "SKILL.md"), md("split", "Проектный"));
  put(path.join(proj, ".agents", "skills", "local", "SKILL.md"), md("local", "Свой у проекта"));
  put(path.join(agents, "common", "SKILL.md"), md("common", "Только в общей папке"));
  put(path.join(agents, "linked", "SKILL.md"), md("linked", "По ссылке"));
  fs.symlinkSync(path.join(agents, "linked"), path.join(claudeDir, "linked"), "junction");
  put(path.join(claudeDir, "manual", "SKILL.md"), md("manual", "Зовёт человек", "disable-model-invocation: true\n"));
  put(path.join(claudeDir, "muted", "SKILL.md"), md("muted", "Выключен в Claude Code"));
  put(path.join(claudeDir, "README.md"), "не скилл");
  put(path.join(claudeDir, "synced", "bucket", "report", "SKILL.md"), md("report", "Скилл аккаунта"));
  put(path.join(claudeDir, "synced", "manifest.json"), "{}");
  const plugin = (name: string) => {
    const dir = path.join(home, ".claude", "plugins", "cache", name);
    put(path.join(dir, "skills", "run", "SKILL.md"), md("run", `Плагин ${name}`));
    return dir;
  };
  json(path.join(home, ".claude", "plugins", "installed_plugins.json"), {
    plugins: {
      "live@m": [{ scope: "user", installPath: plugin("live"), version: "1.0.0" }],
      "dead@m": [{ scope: "user", installPath: plugin("dead"), version: "1.0.0" }],
      "mine@m": [{ scope: "project", projectPath: proj, installPath: plugin("mine"), version: "1.0.0" }],
    },
  });
  json(path.join(home, ".claude", "settings.json"), { enabledPlugins: { "live@m": true, "dead@m": false }, skillOverrides: { muted: "off", same: "name-only" } });
  // Свой репозиторий: иначе проектом считалась бы вся рабочая копия Jarvis, где лежит эта выдуманная домашняя папка
  fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
  json(path.join(proj, ".claude", "settings.json"), { enabledPlugins: { "mine@m": true } });
  return { home, proj, claudeDir, agents };
}

export async function arsenal() {
  // Не во временной папке: чтение там разрешено всем, и проверка чтения скилла ничего бы не доказала
  const root = fs.mkdtempSync(path.join(CORE_DIR, "..", ".check-arsenal-"));
  try {
    await run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function run(root: string) {
  const { home, proj, claudeDir, agents } = world(root);
  const by = (list: ReturnType<typeof catalog>) => new Map(list.map((s) => [s.name, s]));

  // ---------- Каталог ----------
  const cat = by(catalog(proj, [], home));
  const personal = by(catalog(null, [], home));
  ok("каталог: проект → ~/.claude/skills → ~/.agents/skills; копия с другим переводом строк — не конфликт, разное содержание — конфликт с местами остальных, ссылка — не дубль", () => {
    assert.deepEqual([cat.get("split")!.scope, cat.get("split")!.description, cat.get("split")!.state], ["project", "Проектный", "conflict"]);
    assert.deepEqual(cat.get("split")!.also, ["~/.claude/skills/split", "~/.agents/skills/split"]);
    assert.deepEqual([personal.get("split")!.scope, personal.get("split")!.description], ["user", "Личный"]);
    assert.deepEqual([cat.get("same")!.state, cat.get("same")!.differs, cat.get("same")!.also], ["on", false, ["~/.agents/skills/same"]]);
    assert.deepEqual([cat.get("linked")!.also, cat.get("linked")!.native, cat.get("common")!.native], [[], true, false]);
    assert.ok(!personal.has("local"), "скилл проекта вне проекта не виден");
  });
  ok("каталог: плагин выключен или поставлен для другого проекта — его скиллов нет; включённый — «плагин:скилл», аккаунт — с приставкой; выключенное в Claude Code — off", () => {
    assert.deepEqual([...cat.keys()].filter((n) => n.includes(":")).sort(), ["anthropic-skills:report", "live:run", "mine:run"]);
    assert.deepEqual([...personal.keys()].filter((n) => n.includes(":")).sort(), ["anthropic-skills:report", "live:run"]);
    assert.deepEqual(plugins(null, home).map((p) => [p.name, p.enabled]), [["live", true], ["dead", false], ["mine", false]]);
    assert.deepEqual([cat.get("muted")!.state, cat.get("muted")!.offBy, cat.get("same")!.state], ["off", "claude", "on"]);
  });
  const offCat = by(catalog(proj, ["common", "split", "local", "live:run"], home));
  ok("выключатель владельца гасит личные скиллы и плагины, а свои скиллы проекта — нет", () => {
    assert.deepEqual(["common", "split", "local", "live:run"].map((n) => [offCat.get(n)!.state, offCat.get(n)!.offBy]), [["off", "jarvis"], ["conflict", undefined], ["on", undefined], ["off", "jarvis"]]);
  });

  // ---------- Список программе без своих скиллов ----------
  const idx = skillIndex([...cat.values()], (n) => (n === "common" ? 5 : 0));
  ok("список скиллов: свои проекта первыми, дальше по частоте; плагинов, аккаунта, выключенных и «зовёт человек» в нём нет; у каждого — путь к SKILL.md", () => {
    assert.deepEqual(idx.listed.map((s) => s.name), ["local", "split", "common", "linked", "same"]);
    assert.match(idx.note, /- split — Проектный — .*proj\/\.claude\/skills\/split\/SKILL\.md/);
    assert.ok(!/live:run|report|muted|manual|Не вошло/.test(idx.note));
    assert.equal(skillIndex([]).note, "");
  });
  const many = Array.from({ length: 60 }, (_, i) => ({ ...cat.get("common")!, name: `s${i}`, description: "я".repeat(900) }));
  const big = skillIndex(many);
  ok("список скиллов не длиннее потолка, описание обрезано, остаток назван числом", () => {
    assert.ok(big.note.length <= INDEX_MAX && big.note.length > INDEX_MAX * 0.8, String(big.note.length));
    assert.ok(big.listed.length > 5 && big.listed.length < 60);
    assert.ok(big.note.includes(`Не вошло в список: ${60 - big.listed.length}.`));
    assert.ok(!big.note.includes("я".repeat(INDEX_DESC)) && big.note.includes(`${"я".repeat(INDEX_DESC - 1)}…`));
  });
  ok("Claude Code: выключенные названы поимённо, остальное в настройках запуска цело; у скиллов плагинов закрыт и вызов; ничего не выключено — параметры прежние", () => {
    const native = runSkills("native", [...offCat.values()]);
    assert.deepEqual([native.note, native.off.sort()], ["", ["common", "live:run", "split"]]);
    assert.deepEqual(withoutSkills({ settings: { claudeMdExcludes: ["x"] }, disallowedTools: ["Agent"] }, native.off), {
      settings: { claudeMdExcludes: ["x"], skillOverrides: { common: "off", "live:run": "off", split: "off" } },
      disallowedTools: ["Agent", "Skill(live:run)"],
    });
    assert.deepEqual(withoutSkills({ disallowedTools: ["Agent"] }, []), {});
    const index = runSkills("index", [...offCat.values()]);
    assert.deepEqual([index.off, /- common —/.test(index.note)], [[], false]);
  });
  ok("одно имя у проекта и у владельца: включённое — Claude Code читает без карточки все копии, которые видит; выключенное — гасится у него целиком (иначе он взял бы личную), остальным программам остаётся копия проекта", () => {
    const own = path.join(proj, ".claude", "skills", "split");
    const personalCopy = path.join(claudeDir, "split");
    const of = (kind: "native" | "index", off: string[]) => {
      const s = runSkills(kind, catalog(proj, off, home));
      return [s.off.includes("split"), s.dirs.filter((d) => path.basename(d) === "split"), s.note.includes("- split — Проектный")];
    };
    assert.deepEqual([of("native", []), of("native", ["split"])], [[false, [own, personalCopy], false], [true, [], false]]);
    assert.deepEqual([of("index", []), of("index", ["split"])], [[false, [own], true], [false, [own], true]]);
    // Личной копии Claude Code не видит — и гасить у него нечего: проектная остаётся
    assert.deepEqual(runSkills("native", catalog(proj, ["local"], home)).off, []);
  });
  const gem = path.join(root, "gem");
  json(path.join(gem, "config", "skills.json"), { entries: [{ path: "x" }], exclude: ["старый"] });
  prepareDir(gem, [home, proj]);
  ok("Antigravity: свой список программы погашен её же полем exclude — именами папок .agents/skills; прочее в файле цело", () => {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(gem, "config", "skills.json"), "utf8")), { entries: [{ path: "x" }], exclude: ["common", "linked", "local", "same", "split", "старый"] });
  });
  {
    // Монорепозиторий: рабочая папка — пакет, скиллы лежат у него, у родителей и дома под всеми именами папки
    const mono = path.join(root, "mono");
    const pkg = path.join(mono, "packages", "app");
    fs.mkdirSync(path.join(mono, ".git"), { recursive: true });
    const house = path.join(root, "house");
    fs.mkdirSync(path.join(house, ".git"), { recursive: true });
    const skill = (base: string, agentsDir: string, name: string, text = name) => put(path.join(base, agentsDir, "skills", name, "SKILL.md"), md(name, text));
    skill(pkg, ".agent", "low");
    skill(pkg, "_agent", "twin", "Ближний");
    skill(path.join(mono, "packages"), "_agents", "mid");
    skill(mono, "_agent", "top");
    skill(mono, ".agents", "twin", "Дальний");
    skill(root, ".agents", "beyond");
    skill(pkg, "agents", "code");
    skill(house, "_agents", "mine");
    fs.mkdirSync(path.join(house, "notes"), { recursive: true });
    const all = catalog(pkg, ["low", "mine"], house);
    const byName = by(all);
    const atHome = by(catalog(path.join(house, "notes"), ["mine"], house));
    const dir = path.join(root, "gem-mono");
    prepareDir(dir, [house, ...settingRoots(pkg)]);
    const hidden = JSON.parse(fs.readFileSync(path.join(dir, "config", "skills.json"), "utf8")).exclude;
    ok("общая папка агентов — под четырьмя именами и у родителей до корня репозитория: каталог и гашение списка Antigravity видят одно и то же; ближний скилл сильнее; выше корня и в папке agents без знака не ищут", () => {
      assert.deepEqual([...byName.keys()].sort(), ["low", "mid", "mine", "top", "twin"]);
      assert.deepEqual(hidden, [...byName.keys()].sort());
      assert.deepEqual([byName.get("twin")!.description, byName.get("twin")!.state, byName.get("top")!.scope], ["Ближний", "conflict", "project"]);
      // Claude Code этих папок не читает: гасить у него нечего, и своего списка они ему не добавляют
      assert.deepEqual([all.some((s) => s.native), runSkills("native", all).dirs, runSkills("index", all).dirs.length], [false, [], 4]);
      // Домашняя папка под git: её скиллы остаются личными, и выключатель владельца их гасит
      assert.deepEqual([byName.get("low")!.state, byName.get("mine")!.state, atHome.get("mine")!.scope, atHome.get("mine")!.state], ["on", "off", "agents", "off"]);
    });
  }

  // ---------- Чтение файлов скилла ----------
  {
    const common = path.join(agents, "common");
    put(path.join(common, "references", "api.md"), "справка");
    const guarded = path.join(agents, "same");
    put(path.join(guarded, ".env"), "KEY=fake");
    put(path.join(guarded, "secrets.json"), "{}");
    put(path.join(root, "outside", "note.md"), "чужое");
    fs.symlinkSync(path.join(root, "outside"), path.join(agents, "linked", "out"), "junction");
    const dirs = [common, guarded, path.join(claudeDir, "linked")];
    const facts = (over: Partial<PolicyFacts> = {}): PolicyFacts => ({ kind: "worker", role: "work", mode: "auto", cwd: proj, planAuto: false, runGrants: true, ownerServer: false, grants: [], browser: () => ({ kind: "free" }), skills: dirs, ...over });
    const solo = { engine: { classifier: false } };
    const roles: Partial<PolicyFacts>[] = [{}, solo, { ...solo, role: "plan" }, { ...solo, mode: "default", role: null }];
    const v = (name: string, input: Record<string, unknown>, over: Partial<PolicyFacts>) => {
      const x = decide({ name, input }, facts(over)) as any;
      return x.do === "answer" ? x.result.behavior : x.do;
    };
    ok("файлы включённого скилла читаются без карточки: SKILL.md, вложенные, по ссылке и по настоящему пути, списком и поиском — у любой программы и у плана", () => {
      for (const over of roles) {
        for (const f of [path.join(common, "SKILL.md"), path.join(common, "references", "api.md"), path.join(claudeDir, "linked", "SKILL.md"), path.join(agents, "linked", "SKILL.md")]) assert.equal(v("Read", { file_path: f }, over), "allow", f);
        assert.equal(v("Glob", { path: common, pattern: "**/*.md" }, over), "allow");
        assert.equal(v("Grep", { path: common, pattern: "../x" }, over), "allow");
      }
      for (const over of [{}, solo, { ...solo, role: "plan" as const }]) {
        assert.equal(v("PowerShell", { command: `Get-Content -Raw '${path.join(common, "SKILL.md")}'` }, over), "allow");
        assert.equal(v("Bash", { command: `cat ${path.join(common, "SKILL.md").replace(/\\/g, "/")}` }, over), "allow");
      }
    });
    ok("не проходят: секретные имена в папке скилла, поиск по папке с ними, выход по ссылке и через «..», выключенный скилл, запись, папка .agents целиком", () => {
      const closed: [string, Record<string, unknown>][] = [
        ["Read", { file_path: path.join(guarded, ".env") }],
        ["Read", { file_path: path.join(guarded, "secrets.json") }],
        ["Grep", { path: guarded, pattern: "KEY" }],
        ["Glob", { path: common, pattern: "../**/*.md" }],
        ["Glob", { path: common, pattern: "**/.env" }],
        ["Read", { file_path: path.join(claudeDir, "linked", "out", "note.md") }],
        ["Grep", { path: path.join(agents, "linked"), pattern: "x" }],
        ["Read", { file_path: path.join(agents, "split", "SKILL.md") }],
        ["Read", { file_path: `${common}\\..\\split\\SKILL.md` }],
        ["Glob", { path: agents, pattern: "*" }],
        ["Write", { file_path: path.join(common, "SKILL.md"), content: "x" }],
      ];
      for (const over of roles) for (const [name, input] of closed) assert.notEqual(v(name, input, over), "allow", `${name} ${JSON.stringify(input)}`);
      const plan = { ...solo, role: "plan" as const };
      for (const command of [`Get-Content '${path.join(guarded, ".env")}'`, `Get-Content '${common}\\*'`, `Set-Content '${path.join(common, "SKILL.md")}' x`, `Get-Content '${path.join(agents, "split", "SKILL.md")}'`, `git -C '${common}' status`])
        assert.notEqual(v("PowerShell", { command }, plan), "allow", command);
      assert.notEqual(v("Bash", { command: `cp a.txt ${common.replace(/\\/g, "/")}/a.txt` }, {}), "allow");
      // Обратная сторона: без папок скиллов те же чтения — карточка, как раньше
      assert.notEqual(v("Read", { file_path: path.join(common, "SKILL.md") }, { ...solo, skills: [] }), "allow");
    });
  }

  // ---------- MCP ----------
  const claudeJson = path.join(root, "claude.json");
  const ownFile = path.join(root, "jarvis-mcp.json");
  json(claudeJson, { mcpServers: { context7: { command: "c7" }, bencho: { type: "http", url: "https://b.example" }, old: { type: "sse", url: "https://s.example" } } });
  json(ownFile, { mcpServers: { context7: { command: "own-c7" }, vault: { command: "v", env: { TOKEN: "выдуманный-ключ" } } } });
  const both = ownerMcp(claudeJson, ownFile);
  ok("MCP: второй источник объединяется с ~/.claude.json, при совпадении имён сильнее он; без него всё как раньше", () => {
    assert.deepEqual(Object.keys(both.global).sort(), ["bencho", "context7", "old", "vault"]);
    assert.deepEqual(both.global.context7, { command: "own-c7" });
    assert.deepEqual(ownerMcp(claudeJson).global.context7, { command: "c7" });
    assert.deepEqual(ownerMcp(claudeJson, path.join(root, "нет.json")).jarvis, {});
  });
  ok("MCP: ~/.jarvis/mcp.json закрыт как секрет — чтением, командой целиком и по частям; .mcp.json проекта и папка движков — нет", () => {
    assert.equal(isSecretPath(JARVIS_MCP), true);
    assert.equal(isSecretPath(path.join(proj, ".mcp.json")), false);
    for (const cmd of ["cat ~/.jarvis/mcp.json", "cd ~/.jarvis && cat mcp.json"]) assert.ok(ownerReasons(cmd, "bash").includes(MCP_KEYS_RULE), cmd);
    for (const cmd of ["cat .mcp.json", "cat mcp.json", "ls ~/.jarvis/engines"]) assert.ok(!ownerReasons(cmd, "bash").includes(MCP_KEYS_RULE), cmd);
    const read = decide({ name: "Read", input: { file_path: JARVIS_MCP } }, { kind: "worker", role: "work", mode: "auto", access: "turbo", cwd: proj, planAuto: false, runGrants: true, ownerServer: false, grants: [], browser: () => ({ kind: "free" }) }) as any;
    assert.equal(read.result?.behavior, "deny");
  });
  ok("поиск по самой ~/.jarvis вывел бы ключи из mcp.json: ведущему и разведке — отказ, исполнителю — не без карточки, путём от «~» тоже; папка движков внутри и чужая .jarvis — как раньше", () => {
    const root = path.dirname(JARVIS_MCP);
    const facts = (over: Partial<PolicyFacts>): PolicyFacts => ({ kind: "worker", role: "work", mode: "auto", cwd: proj, planAuto: false, runGrants: true, ownerServer: false, grants: [], browser: () => ({ kind: "free" }), ...over });
    const v = (name: string, input: Record<string, unknown>, over: Partial<PolicyFacts>) => {
      const x = decide({ name, input }, facts(over)) as any;
      return x.do === "answer" ? x.result.behavior : x.do;
    };
    const lead: Partial<PolicyFacts> = { kind: "jarvis", role: null };
    const scout: Partial<PolicyFacts> = { role: "inspect", mode: "default", toolPolicy: inspectPolicy };
    const grep = (p: string) => ({ path: p, pattern: "TOKEN|KEY", output_mode: "content" });
    for (const over of [lead, scout]) {
      for (const p of [root, `${root}${path.sep}`, path.join(root, "engines", ".."), "~/.jarvis", "~\\.jarvis", "~/.claude", "~"]) assert.equal(v("Grep", grep(p), over), "deny", p);
      assert.equal(v("Read", { file_path: "~/.jarvis/mcp.json" }, over), "deny");
      for (const p of [path.join(root, "engines"), path.join(root, "engines", "antigravity"), "~/.jarvis/engines", path.join(proj, ".jarvis"), "~x"]) assert.equal(v("Grep", grep(p), over), "allow", p);
      assert.equal(v("Read", { file_path: path.join(root, "engines", "x.md") }, over), "allow");
    }
    const solo = { engine: { classifier: false } };
    for (const p of [root, "~/.jarvis", "~/.claude"]) assert.equal(v("Grep", grep(p), solo), "card", p);
    assert.equal(v("Grep", grep(path.join(proj, "~", "x")), solo), "allow");
    assert.equal(preGate({ name: "Read", input: { file_path: "~/.jarvis/mcp.json" } }, facts({ access: "turbo" }), false)?.decision, "deny");
  });
  const pick = (o: Partial<Parameters<typeof pickMcp>[0]> = {}) => pickMcp({ role: "work", delegated: true, global: both.global, own: {}, docs: "", task: "Возьми bencho и old", ...o })!;
  ok("MCP: «каждому» — настройка вместо зашитого имени; выключенный и не принятый программой сервер не даётся, причина остаётся в списке", () => {
    assert.deepEqual(pick().why, ["context7 (каждому)", "bencho (в задаче)", "old (в задаче)"]);
    assert.deepEqual(pick({ always: [] }).why, ["bencho (в задаче)", "old (в задаче)"]);
    assert.deepEqual(pick({ off: ["bencho"] }).why, ["context7 (каждому)", "bencho (не дан: выключен в Арсенале)", "old (в задаче)"]);
    const codex = pick({ refuses: (c) => mcpRefusal({ title: "ChatGPT", traits: { ownerMcp: true }, mcpKinds: ["stdio", "http"] }, c) });
    assert.deepEqual([Object.keys(codex.servers), codex.why.at(-1)], [["context7", "bencho"], "old (не дан: ChatGPT не принимает серверы вида sse)"]);
    const gemini = pick({ refuses: (c) => mcpRefusal({ title: "Gemini", traits: { ownerMcp: false } }, c) });
    assert.deepEqual([gemini.servers, gemini.why[0]], [{}, "context7 (не дан: Gemini не принимает MCP владельца)"]);
    // Восстановленный запуск: прежние имена возвращаются, выключенное за это время — нет
    assert.deepEqual(pick({ task: "", always: [], named: ["bencho (в задаче)", "vault (правила проекта)", "old (не дан: x)"], off: ["vault"] }).why, ["bencho (в задаче)", "vault (не дан: выключен в Арсенале)"]);
  });

  // ---------- Запуски ----------
  {
    const cs = multiSdk();
    const ix = multiSdk();
    const gx = multiSdk();
    const engine = (id: string, q: Engine["query"], ownerMcp: boolean): Engine => ({
      id, title: id.toUpperCase(),
      traits: { classifier: false, browser: true, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp, skills: "index", projectRules: false },
      resolve: (n) => (n === "m1" ? n : null), models: async () => [{ id: "m1", title: "M1", hint: "", efforts: [] }], efforts: () => [], available: async () => ({ ok: true }), query: q,
    });
    const settings = fakeSettings({ engines: { ix: { on: true }, gx: { on: true } }, browser: { on: true }, arsenal: { ...ARSENAL_DEFAULT, skillsOff: ["common"], mcpOff: ["bencho"] } });
    const patches: unknown[] = [];
    const ctl = new Control({
      emit: () => undefined, projects: () => [{ id: "doc:sk", name: "Sk", path: proj, kind: "documents", status: "active", sessionIds: [] }] as any[], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "",
      onRateLimit: () => undefined, settings: () => settings, applySettings: async (p: unknown) => (patches.push(p), settings), query: cs.q, engines: [claude({ query: cs.q }), engine("ix", ix.q, true), engine("gx", gx.q, false)],
      persist: false, reportGapMs: 0, mcpConfig: claudeJson, mcpOwn: ownFile, builtinBrowser: BUILTIN_BROWSER, skillsHome: home,
    } as any);
    await ctl.models();
    const start = async (model: string, o: Record<string, unknown> = {}) => {
      const from = model.startsWith("ix") ? ix : model.startsWith("gx") ? gx : cs;
      const n = from.sessions.length;
      const r = ctl.startWorker({ projectId: "doc:sk", task: "Проверь bencho", model, mode: "auto", ...o } as any);
      await tick();
      assert.equal(from.sessions.length, n + 1, `${model} не поднят`);
      const s = from.sessions.at(-1)!;
      return { r, s, o: s.options, text: String(s.options.systemPrompt?.append ?? ""), servers: Object.keys(s.options.mcpServers ?? {}).sort() };
    };
    const manualIx = await start("ix/m1");
    const workIx = await start("ix/m1", { role: "work" });
    const planIx = await start("ix/m1", { role: "plan", mode: "plan" });
    const inspectIx = await start("ix/m1", { role: "inspect", mode: "default" });
    const workGx = await start("gx/m1", { role: "work" });
    ok("программа без скиллов Claude Code: список в приписке у ручной сессии, работы и плана — с проектными и без выключенных; у разведки его нет", () => {
      for (const x of [manualIx, workIx, planIx, workGx]) {
        assert.match(x.text, /- split — Проектный/);
        assert.ok(!x.text.includes("- common —"));
      }
      assert.ok(!inspectIx.text.includes("Скиллы — готовые"));
    });
    ok("MCP: ручная сессия на программе без настроек Claude Code получает набор роли «работа»; причина «не дан» — в шапке запуска; программа, которая их не принимает, не получает ничего и говорит об этом", () => {
      assert.deepEqual([manualIx.servers, workIx.servers], [["context7", "owner"], ["context7", "owner"]]);
      assert.deepEqual(manualIx.r.view().mcp, ["context7 (каждому)", "bencho (не дан: выключен в Арсенале)"]);
      assert.deepEqual([workGx.servers, workGx.r.view().mcp], [["owner"], ["context7 (не дан: GX не принимает MCP владельца)", "bencho (не дан: выключен в Арсенале)"]]);
    });
    const manual = await start("opus");
    const work = await start("opus", { role: "work" });
    ok("Claude Code: выключенный скилл погашен в настройках запуска, списка в приписке нет; ручная сессия получает серверы ~/.jarvis/mcp.json, выключенный сервер закрыт", () => {
      for (const x of [manual, work]) {
        assert.equal(x.o.settings.skillOverrides.common, "off");
        assert.equal(x.o.settingsDelivery, "initialize");
        assert.equal(x.o.skills, undefined);
        assert.ok(!x.text.includes("Скиллы — готовые"));
      }
      assert.deepEqual([manual.servers, manual.o.settings.deniedMcpServers, manual.o.strictMcpConfig], [["context7", "owner", "vault"], [{ serverName: "bencho" }], undefined]);
      assert.deepEqual([work.servers, work.o.strictMcpConfig], [["context7", "owner"], true]);
    });
    {
      // Через настоящий запуск: папки скиллов доходят от каталога до политики
      const opts = () => ({ signal: new AbortController().signal, toolUseID: "t" });
      const enabled = { file_path: path.join(claudeDir, "same", "SKILL.md") };
      const read: string[] = [];
      for (const x of [work, workIx]) {
        const answer = x.o.canUseTool("Read", enabled, opts());
        await tick();
        assert.ok(!x.r.items.some((i) => i.k === "permission"), "чтение включённого скилла ушло на карточку");
        read.push((await answer).behavior);
      }
      const asked = work.o.canUseTool("Read", { file_path: path.join(agents, "common", "SKILL.md") }, opts());
      await tick();
      const card = work.r.items.findLast((x) => x.k === "permission") as any;
      ctl.decide(work.r.id, card.id, { kind: "permission", allow: false });
      const refused = await asked;
      ok("запуск: файл включённого скилла читается без карточки у Claude Code и у программы со списком, выключенного — карточка", () => {
        assert.deepEqual([read, card?.state, refused.behavior], [["allow", "allow"], "open", "deny"]);
      });
    }
    const withBrowser = await start("opus", { role: "work", browser: true });
    const named = ctl.mcpAsk(proj, "work", ["bencho"], "opus");
    settings.arsenal.mcpOff = [AGENT_BROWSER];
    assert.throws(() => ctl.browserFor("work"), /выключен в Арсенале/);
    // Запуск уже с браузером: переключатель браузера закрывает простаивающий процесс, следующее сообщение поднимает новый —
    // браузер снова включён, но сервер выключен в Арсенале
    init(withBrowser.s, "wb");
    reply(withBrowser.s, say("Готово."));
    await endTurn(withBrowser.s);
    settings.browser.on = false;
    ctl.browserChanged();
    settings.browser.on = true;
    await tick();
    const raisedFrom = cs.sessions.length;
    ctl.sendRun(withBrowser.r.id, "Ещё");
    await tick();
    const raised = cs.sessions.slice(raisedFrom).map((s) => Object.keys(s.options.mcpServers ?? {}));
    settings.arsenal.mcpOff = [];
    settings.browser.on = false;
    const offBrowser = await start("opus", { role: "work", task: "Открой chrome-devtools" });
    settings.browser.on = true;
    json(claudeJson, { mcpServers: { [AGENT_BROWSER]: { command: "свой" } } });
    const ownBrowser = await start("opus", { role: "work", browser: true });
    ok("браузер: своего сервера нет — обёртка из репозитория с блок-листом; выключенный браузер по имени в задаче её не открывает; сервер, выключенный в Арсенале, не возвращается и к запуску с браузером при новом подъёме; свой сервер сильнее", () => {
      const cfg = withBrowser.o.mcpServers[AGENT_BROWSER];
      assert.match(cfg.args[0], /browser-mcp\.mjs$/);
      assert.equal(raised.length, 1);
      assert.ok(!raised[0]!.includes(AGENT_BROWSER), "выключенный сервер вернулся при подъёме");
      assert.ok(cfg.args.some((x: string) => x.startsWith("--blockedUrlPattern=")));
      assert.ok(!offBrowser.servers.includes(AGENT_BROWSER));
      assert.equal(ownBrowser.o.mcpServers[AGENT_BROWSER].command, "свой");
      assert.match(named ?? "", /bencho выключены в Арсенале/);
    });
    ctl.sendJarvis("Привет");
    await tick();
    const lead = cs.sessions.at(-1)!;
    await jarvisTools(lead).self_config!.handler({ autoChainLimit: 1, arsenal: { skillsOff: [] } } as any, {});
    ok("ведущий скиллов не получает и выключатели «Арсенала» через self_config не меняет", () => {
      assert.deepEqual(lead.options.skills, []);
      assert.ok(!String(lead.options.systemPrompt?.append ?? "").includes("Скиллы — готовые"));
      assert.deepEqual(patches.at(-1), { autoChainLimit: 1 });
    });
    for (const r of ctl.runs.values()) r.stop();
  }

  // ---------- Настройки ----------
  const plan = (arsenal: unknown) => planSettings(structuredClone(DEFAULT_SETTINGS), { arsenal } as any, {} as PatchHost, {} as any, new Map());
  const patched = plan({ mcpOff: ["a", "a", " b "] });
  let refused: unknown = null;
  try {
    plan({ mcpOff: "a" });
  } catch (e) {
    refused = (e as { code?: number }).code;
  }
  ok("настройки: выключатели читаются и из битого файла; правка меняет только названное поле, не список — отказ", () => {
    assert.deepEqual(cleanArsenal(undefined), ARSENAL_DEFAULT);
    assert.deepEqual(cleanArsenal({ skillsOff: ["x", 5, ""], mcpAlways: [] }), { skillsOff: ["x"], mcpOff: [], mcpAlways: [] });
    assert.deepEqual([patched.next.arsenal, patched.effects.arsenal], [{ skillsOff: [], mcpOff: ["a", "b"], mcpAlways: ["context7"] }, true]);
    assert.equal(refused, 400);
  });

  // ---------- Карточки панели ----------
  {
    const copy = path.join(root, "copy");
    put(path.join(copy, ".claude", "skills", "ghost", "SKILL.md"), md("ghost", "Из рабочей копии"));
    put(path.join(copy, ".git"), `gitdir: ${path.join(proj, ".git", "worktrees", "copy")}\n`);
    const gone = path.join(root, "нет", "server.exe");
    json(path.join(home, ".claude.json"), {
      skillUsage: { same: { usageCount: 7, lastUsedAt: 5 } },
      mcpServers: { docs: { command: "npx", args: ["--key", "выдуманный-ключ"], env: { TOKEN: "выдуманный-ключ" } }, broken: { command: gone }, stream: { type: "sse", url: "https://выдуманный-ключ.example" } },
      projects: { [proj]: { mcpServers: { docs: { command: "npx" } } }, [copy]: { mcpServers: { ghost: { command: "x" } } } },
    });
    const engines = [{ title: "Claude", traits: { ownerMcp: true, skills: "native" } }, { title: "GPT", traits: { ownerMcp: true, skills: "index" }, mcpKinds: ["stdio", "http"] }, { title: "Gem", traits: { ownerMcp: false, skills: "index" } }] as any[];
    const a = await readArsenal({ home, engines, projects: [{ name: "proj", path: proj }, { name: "copy", path: copy }], prefs: { skillsOff: ["common"], mcpOff: [], mcpAlways: ["docs"] }, mcpOwn: ownFile, builtinBrowser: BUILTIN_BROWSER });
    const card = new Map(a.skills.map((s) => [s.name, s]));
    const srv = new Map(a.mcp.map((s) => [s.name, s]));
    ok("Арсенал: имя — одна карточка с остальными местами; рабочая копия git — не проект; скиллов выключенного плагина нет; метки программ — кто его получит", () => {
      assert.equal(a.skills.length, card.size);
      assert.ok(!card.has("ghost") && !card.has("dead:run") && !srv.has("ghost"));
      assert.deepEqual([card.get("split")!.place, card.get("split")!.also.length, card.get("split")!.state], ["~/.claude/skills/split", 2, "conflict"]);
      assert.deepEqual([card.get("same")!.programs, card.get("same")!.uses], [["Claude", "GPT", "Gem"], 7]);
      assert.deepEqual([card.get("live:run")!.programs, card.get("common")!.programs, card.get("common")!.state, card.get("manual")!.programs, card.get("local")!.programs], [["Claude"], [], "off", [], ["GPT", "Gem"]]);
    });
    const off = async (engineList: any[], skillsOff: string[]) => new Map((await readArsenal({ home, engines: engineList, projects: [{ name: "proj", path: proj }], prefs: { skillsOff, mcpOff: [], mcpAlways: [] } })).skills.map((s) => [s.name, s]));
    const kept = await off(engines, ["split", "same"]);
    const onlyClaude = await off(engines.slice(0, 1), ["split"]);
    ok("Арсенал: выключенный скилл, у которого есть копия проекта, не назван «никому» — видно, в каком проекте и у каких программ она остаётся; у Claude Code он погашен целиком", () => {
      assert.deepEqual([kept.get("split")!.state, kept.get("split")!.programs, kept.get("split")!.keptIn], ["off", ["GPT", "Gem"], ["proj"]]);
      assert.deepEqual([kept.get("same")!.state, kept.get("same")!.programs, kept.get("same")!.keptIn], ["off", [], []]);
      assert.deepEqual([onlyClaude.get("split")!.programs, onlyClaude.get("split")!.keptIn], [[], []]);
      assert.deepEqual([card.get("split")!.programs, card.get("split")!.keptIn], [["Claude", "GPT", "Gem"], []]);
    });
    ok("Арсенал: MCP — кому сервер достанется, «нет файла запуска», «каждому», встроенный браузер; команд, ключей и адресов в ответе нет", () => {
      assert.deepEqual([srv.get("docs")!.programs, srv.get("docs")!.always, srv.get("docs")!.also], [["Claude", "GPT"], true, ["~/.claude.json, проект proj"]]);
      assert.deepEqual([srv.get("stream")!.programs, srv.get("broken")!.state, srv.get("broken")!.programs, srv.get("vault")!.scope, srv.get(AGENT_BROWSER)!.scope], [["Claude"], "dead", [], "jarvis", "builtin"]);
      assert.ok(!/выдуманный-ключ|server\.exe|npx/.test(JSON.stringify(a)));
    });
    ok("Арсенал: советы называют конфликты, одинаковые копии и мёртвые серверы; длина списка — с потолком", () => {
      assert.match(a.advice.join("\n"), /разное содержание: split\.[\s\S]*Одинаковые копии[^\n]*same[\s\S]*без файла запуска: broken/);
      assert.deepEqual(a.listing.map((l) => [l.title, l.cap, l.cut, l.chars > 0]), [["Claude", 30000, 0, true], ["GPT, Gem", INDEX_MAX, 0, true]]);
    });
  }

  // ---------- Обёртка браузера ----------
  {
    // Порт отвечает, как Chrome: обёртка его не запускает. Сервер подменён файлом, который печатает свои аргументы и ввод
    const web = http.createServer((_, res) => res.end("{}"));
    await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
    const port = String((web.address() as AddressInfo).port);
    const stub = path.join(root, "stub.mjs");
    put(stub, `console.log(JSON.stringify(process.argv.slice(2))); process.stdin.pipe(process.stdout);`);
    const wrap = (env: Record<string, string>, input: string) =>
      new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        const p = spawn(process.execPath, [String((BUILTIN_BROWSER.args as string[])[0]), "--blockedUrlPattern=*://x/*"], { env: { ...process.env, CHROME_AGENT_EXE: path.join(root, "нет-chrome.exe"), CHROME_AGENT_PORT: port, CHROME_AGENT_MCP: stub, ...env } });
        let out = "", err = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (err += d));
        p.stdin.on("error", () => undefined);
        p.on("close", (code) => resolve({ code, out, err }));
        p.stdin.end(input);
      });
    const lines = ['{"id":1,"method":"initialize"}', '{"id":2,"method":"tools/call"}'];
    const good = await wrap({ CHROME_AGENT_DATA: path.join(root, "profile") }, `${lines.join("\n")}\n`);
    const own = await wrap({ LOCALAPPDATA: path.join(root, "lad"), CHROME_AGENT_DATA: path.join(root, "lad", "Google", "Chrome", "User Data", "Default") }, "");
    const badPort = await wrap({ CHROME_AGENT_PORT: "80" }, "");
    web.close();
    ok("обёртка браузера: сервер подключается к отдельному Chrome по порту из настройки, аргументы блок-листа и строки протокола доходят по порядку; личный профиль Chrome — отказ", () => {
      const [args, ...rest] = good.out.trim().split("\n");
      assert.deepEqual(JSON.parse(args!), [`--browser-url=http://127.0.0.1:${port}`, "--no-usage-statistics", "--blockedUrlPattern=*://x/*"], good.err);
      assert.deepEqual(rest, lines);
      assert.deepEqual([own.code, badPort.code, own.out], [1, 1, ""]);
      assert.match(own.err, /личный профиль Chrome/);
    });
  }
}
