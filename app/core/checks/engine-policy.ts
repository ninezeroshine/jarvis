// Таблица прав программы без своего слоя одобрения (Codex, Gemini): что идёт само, что карточкой, что отказом; белый
// список команд PowerShell и git. Таблица перенесена целиком: сокращать её нельзя, новую форму команды дописывать сюда.
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { classifyCommand, ownerOnly, TAILSCALE_RULE, type Shell } from "../commands.ts";
import { antigravity } from "../engines/antigravity/index.ts";
import { AGENTS_GATE } from "../engines/antigravity/session.ts";
import { unwrapCommand } from "../engines/codex/translate.ts";
import { mcpRefusal, pickMcp } from "../mcp.ts";
import { PORT, paths } from "../paths.ts";
import { GUARD_RULE, OWNER_FILES, OWNER_SURVEY, READ_ONLY_DENY, READ_ONLY_LABEL, SOLO_LABEL, awayAllow, decide, inspectPolicy, preGate, type PolicyFacts } from "../policy.ts";
import { ok } from "./kit.ts";

export function enginePolicy() {
  ok("MCP владельца по имени в задаче получает только разрешённая программа и только при включённом сервере", () => {
    const gemini = antigravity({});
    const enabled = { title: "Тест", traits: { ownerMcp: true } };
    const given = (engine: typeof enabled, off: string[]) => Object.keys(pickMcp({
      role: "work", delegated: true, global: { orders: { command: "orders" } }, own: {}, docs: "", task: "Проверь orders",
      off, refuses: (cfg) => mcpRefusal(engine, cfg),
    })!.servers);
    assert.deepEqual(given(enabled, []), ["orders"]);
    assert.deepEqual(given(enabled, ["orders"]), []);
    assert.deepEqual(given(gemini, []), []);
  });
  // Папка проекта здесь — вне временной папки (правила смотрят только на пути, самой папки нет): запись во временную
  // папку идёт без карточки у всех, и проект во временной папке скрыл бы разницу.
  const proj = path.join(os.homedir(), "jarvis-check-proj");
  const dir = path.join(os.homedir(), ".jarvis", "engines", "antigravity");
  const P = (p: string) => path.join(proj, p);
  const facts = (over: Record<string, unknown> = {}) =>
    ({ kind: "worker", role: null, mode: "auto", cwd: proj, planAuto: false, runGrants: true, ownerServer: false, grants: [], browser: () => ({ kind: "free" }), rememberSite: () => undefined, ...over }) as PolicyFacts;
  const solo = { engine: { classifier: false, guard: { words: antigravity({}).guard!().words, dirs: [dir] } } };
  const says = (name: string, input: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    const v = decide({ name, input }, facts(over));
    if (v.do === "answer") return v.result.behavior === "allow" ? (v.line ? `сам · ${v.line.label}` : "сам") : "отказ";
    return v.do === "card" ? `карточка · ${v.title}` : v.do;
  };
  const cmd = (command: string) => ({ command });
  const outside = path.join(os.homedir(), "jarvis-check-elsewhere", "x.ts");
  ok("политика: у программы со своим слоем одобрения вердикты прежние — до ядра доходит то, что она не решила сама, и это карточка", () => {
    assert.equal(says("PowerShell", cmd("node build.js")), "карточка · Выполнить команду");
    assert.equal(says("Write", { file_path: P("src/a.ts"), content: "x" }), "карточка · Создать файл src/a.ts");
    assert.equal(says("mcp__stdio__tool", { x: 1 }), "карточка · Инструмент tool");
    assert.equal(says("Read", { file_path: P("a.ts") }), "сам");
    assert.equal(says("Read", { file_path: P("a.ts") }, { normal: { autoApprove: false, servers: false, projectDeletes: false } }), "карточка · Инструмент Read");
    assert.match(says("Bash", cmd("git status")), /^сам · /);
    assert.match(says("Bash", cmd("git push origin main")), /^карточка · Выполнить команду · .*git push/);
    // поле движка с классификатором ничего не меняет
    assert.equal(says("PowerShell", cmd("node build.js"), { engine: { classifier: true } }), "карточка · Выполнить команду");
  });
  ok("политика без классификатора: в режиме auto обычная команда и инструмент MCP идут сами со строкой в журнале; в остальных режимах — как раньше, карточкой или по белому списку", () => {
    assert.equal(says("PowerShell", cmd("node build.js"), solo), `сам · ${SOLO_LABEL}`);
    assert.equal(says("mcp__stdio__tool", { x: 1 }, solo), `сам · ${SOLO_LABEL}`);
    for (const mode of ["default", "acceptEdits", "plan"]) {
      assert.equal(says("PowerShell", cmd("node build.js"), { ...solo, mode }), "карточка · Выполнить команду", mode);
      assert.equal(says("mcp__stdio__tool", { x: 1 }, { ...solo, mode }), "карточка · Инструмент tool", mode);
    }
    assert.match(says("PowerShell", cmd("git status"), { ...solo, mode: "default" }), /^сам · (?!режим auto)/);
    // жёсткий список и правила ядра стоят раньше: режим auto их не одобряет
    assert.match(says("PowerShell", cmd("git push origin main"), solo), /^карточка · Выполнить команду · .*git push/);
    assert.match(says("PowerShell", cmd('Get-Content "$env:LOCALAPPDATA\\Jarvis\\settings.json"'), solo), /^карточка · Выполнить команду · /);
    assert.match(says("PowerShell", cmd(`Invoke-WebRequest http://127.0.0.1:${PORT}/api/keys`), solo), /^карточка · Выполнить команду · /);
    assert.match(says("mcp__stdio__tool", { url: `http://127.0.0.1:${PORT}/api/runs` }, solo), /^карточка · Инструмент tool · /);
  });
  ok("Tailscale: команда, которая меняет связь, — карточка владельца у любой программы, на Турбо — отказ, с телефона её не разрешить; посмотреть состояние можно", () => {
    const changes: [string, string][] = [
      ...["funnel", "serve", "up", "down", "set", "cert", "login", "logout", "switch"].flatMap((v): [string, string][] => [["Bash", `tailscale ${v} 8080`], ["PowerShell", `tailscale.exe ${v}`]]),
      ["Bash", `tailscale funnel ${PORT}`], ["Bash", "echo ok && tailscale --socket /tmp/s funnel --bg 8080"], ["Bash", '"/c/Program Files/Tailscale/tailscale.exe" serve reset'],
      ["PowerShell", '& "C:\\Program Files\\Tailscale\\tailscale.exe" funnel 8080'], ["PowerShell", "Start-Process tailscale -ArgumentList 'funnel','8080'"], ["Bash", "tailscale \\\n funnel 8080"],
      // Аргументы списком: оболочка их не разделяет пробелом
      ["PowerShell", "Start-Process tailscale -ArgumentList @('funnel','8080')"], ["PowerShell", 'Start-Process -ArgumentList "serve","8080" -FilePath "C:\\Program Files\\Tailscale\\tailscale.exe"'],
      ["Bash", `python -c "import subprocess; subprocess.run(['tailscale','funnel','8080'])"`], ["Bash", `node -e 'require("child_process").execFile("tailscale", ["up"])'`],
      ["Bash", "python - <<'EOF'\nimport subprocess\nsubprocess.run([\n  'tailscale',\n  'funnel',\n  '8080',\n])\nEOF"],
    ];
    for (const [tool, c] of changes)
      for (const engine of [{}, solo]) {
        assert.equal(says(tool, cmd(c), { ...engine, access: "auto" }), `карточка · Выполнить команду · ${TAILSCALE_RULE}`, c);
        assert.equal(says(tool, cmd(c), { ...engine, access: "turbo" }), "отказ", c);
      }
    assert.equal(awayAllow(TAILSCALE_RULE), "home");
    for (const c of ["tailscale status --json", "tailscale funnel status", "tailscale serve status --json", "tailscale ip -4", "tailscale status | grep up", "git add core/remote/tailscale.ts && npm run serve", `python -c "import subprocess; subprocess.run(['tailscale','funnel','status'])"`, `node -e 'execFile("tailscale", ["status", "--json"])'`]) assert.equal(ownerOnly(c), null, c);
  });
  ok("политика без классификатора: чтение в проекте — само при любом автоодобрении; правка в проекте — сама в auto и acceptEdits, карточкой в default и plan; секреты, служебные папки и всё вне проекта — карточка", () => {
    for (const autoApprove of [true, false]) assert.equal(says("Read", { file_path: P("a.ts") }, { ...solo, normal: { autoApprove, servers: false, projectDeletes: false } }), "сам", String(autoApprove));
    assert.equal(says("Read", { file_path: P(".env") }, solo), "карточка · Инструмент Read");
    assert.equal(says("Read", { file_path: outside }, solo), "карточка · Инструмент Read");
    for (const mode of ["auto", "acceptEdits"]) {
      assert.equal(says("Write", { file_path: P("src/a.ts"), content: "x" }, { ...solo, mode }), "сам", mode);
      assert.equal(says("Edit", { file_path: P("src/a.ts"), old_string: "a", new_string: "b" }, { ...solo, mode }), "сам", mode);
    }
    for (const mode of ["default", "plan"]) assert.equal(says("Write", { file_path: P("src/a.ts"), content: "x" }, { ...solo, mode }), "карточка · Создать файл src/a.ts", mode);
    for (const file of [P(".env"), P("keys/server.pem"), P(".git/hooks/pre-commit"), P(".claude/settings.json"), outside]) assert.match(says("Write", { file_path: file, content: "x" }, solo), /^карточка · Создать файл/, file);
    assert.equal(says("Write", { file_path: path.join(os.tmpdir(), "note.txt"), content: "x" }, solo), "сам");
    // Папка настроек агентов — под каждым именем и у программы, которая о ней сама не предупреждает (guard); похожее имя — код
    const plain = { engine: { classifier: false } };
    for (const name of [".agents", ".agent", "_agents", "_Agent"]) assert.match(says("Write", { file_path: P(`pkg/${name}/hooks.json`), content: "x" }, plain), /^карточка · Создать файл/, name);
    for (const name of ["agents", ".agentsx", "my_agent"]) assert.equal(says("Write", { file_path: P(`pkg/${name}/hooks.json`), content: "x" }, plain), "сам", name);
  });
  ok("политика без классификатора: настройки программы — её папка в проекте и папка настроек движка — запись и команды карточкой в любом режиме и любом написании; чтение папки в проекте — как чтение проекта, папки настроек движка — отказ без карточки; похожее имя под правило не попадает", () => {
    const guarded = [
      "Set-Content .agents\\hooks.json x", "Get-Content .AGENTS/hooks.json", `type "${proj}\\.agents\\mcp_config.json"`, "cd .agents; ls", 'New-Item -ItemType Directory ".agents"',
      'Get-Content "$env:USERPROFILE\\.jarvis\\engines\\antigravity\\config\\hooks.json"', "cd ~\\.jarvis", "ls $HOME/.jarvis/engines",
      "Set-Content .agent\\hooks.json x", "echo x > packages/_agents/mcp_config.json", 'New-Item "_AGENT/plugins.json"',
      `Remove-Item "${dir}\\config\\hooks.json"`,
    ];
    for (const c of guarded) assert.equal(says("PowerShell", cmd(c), solo), `карточка · Выполнить команду · ${GUARD_RULE}`, c);
    for (const c of ["Get-Content .jarvis-inbox\\r1\\a.txt", "Get-Content docs\\agents.md", "ls .agents-old", 'rg "self.agent" src', "node my_agent.js", "rg user_agents src", "Get-Content plugins.json", "ls .agent-old"]) assert.equal(says("PowerShell", cmd(c), solo), `сам · ${SOLO_LABEL}`, c);
    for (const file of [P(".agents/hooks.json"), P(".agents/skills/a.md"), P("_agents/hooks.json"), P("pkg/.agent/plugins.json"), path.join(dir, "config", "hooks.json")]) {
      assert.match(says("Write", { file_path: file, content: "x" }, solo), new RegExp(`^карточка · Создать файл .* · ${GUARD_RULE}$`), file);
    }
    for (const file of [P(".agents/hooks.json"), P(".agents/skills/a.md")]) assert.equal(says("Read", { file_path: file }, solo), "сам", file);
    assert.equal(says("Read", { file_path: path.join(dir, "config", "hooks.json") }, solo), "отказ");
    assert.equal(says("Read", { file_path: P(".jarvis-inbox/r1/a.txt") }, solo), "сам");
    // у программы с классификатором этого правила нет: там такие вызовы решает она сама
    assert.equal(says("Read", { file_path: P(".agents/skills/a.md") }), "сам");
    // содержимое правки не сканируется: файл, где эти имена только упомянуты, правится без карточки
    assert.equal(says("Write", { file_path: P("docs/setup.md"), content: "положи хук в .agents/hooks.json и в ~/.jarvis" }, solo), "сам");
    assert.equal(says("Edit", { file_path: P("core/setup.ts"), old_string: 'path.join(cwd, ".agents")', new_string: 'path.join(home, ".jarvis")' }, solo), "сам");
    assert.equal(says("Grep", { pattern: "hooks", path: P(".agents") }, solo), "сам");
    assert.equal(says("Grep", { pattern: "hooks", path: dir }, solo), "отказ");
  });
  ok("политика без классификатора: вызов, который движок не смог перевести целиком, — незнакомый инструмент: карточка, а рабочая папка в данных Jarvis названа причиной по правилам ядра", () => {
    assert.match(says("run_command", { CommandLine: "Get-Content settings.json", Cwd: paths.data }, solo), /^карточка · Инструмент run_command · /);
    assert.equal(says("run_command", { CommandLine: "ls", Cwd: "C:\\Work" }, solo), "карточка · Инструмент run_command");
    assert.equal(says("write_file", { Path: P("a.ts"), Content: "x", CopyFrom: "C:\\secret.txt" }, solo), "карточка · Инструмент write_file");
    assert.equal(says("call_mcp_tool", { ServerName: "other", ToolName: "send", Arguments: {} }, solo), "карточка · Инструмент call_mcp_tool");
  });
  // Роли без правок у программы без своего слоя одобрения: «только чтение» держит ядро (решение владельца 2026-11-29)
  const ro = (role: string, over: Record<string, unknown> = {}) => ({ ...solo, role, mode: role === "plan" ? "plan" : "default", ...over });
  const planNote = path.join(paths.claudeDir, "plans", "plan.md");
  ok("политика без классификатора, роли без правок (разведка, план): чтение в проекте и читающая команда идут сами; запись и правка — в проекте, во временной папке и в папке планов, — команда, которая пишет или запускает код, MCP и незнакомый инструмент — отказ без карточки", () => {
    // Ядро попросило отчёт: программа без своего слоя одобрения больше ничего не делает
    for (const name of ["Read", "PowerShell"]) assert.equal(says(name, { file_path: P("src/a.ts"), command: "git status" }, { ...solo, wrapUp: true }), "отказ", name);
    for (const role of ["inspect", "plan"]) {
      for (const autoApprove of [true, false]) assert.equal(says("Read", { file_path: P("src/a.ts") }, ro(role, { normal: { autoApprove, servers: false, projectDeletes: false } })), "сам", `${role} ${autoApprove}`);
      assert.equal(says("PowerShell", cmd("Get-ChildItem -Recurse -Name src | Select-String foo"), ro(role)), `сам · ${READ_ONLY_LABEL} · Get-ChildItem, Select-String`);
      for (const c of ["git status", "git log --oneline -5", "git diff HEAD~1", "git branch -a", "Get-Content README.md -TotalCount 40"]) assert.match(says("PowerShell", cmd(c), ro(role)), new RegExp(`^сам · ${READ_ONLY_LABEL} · `), c);
      // без автоодобрения читающая команда — карточка, как белый список у всех
      assert.equal(says("PowerShell", cmd("git status"), ro(role, { normal: { autoApprove: false, servers: false, projectDeletes: false } })), "карточка · Выполнить команду");
      const refused: [string, Record<string, unknown>][] = [
        ["Write", { file_path: P("src/notes.md"), content: "x" }], ["Edit", { file_path: P("src/a.ts"), old_string: "a", new_string: "b" }],
        ["Write", { file_path: path.join(os.tmpdir(), "draft.md"), content: "x" }], ["Write", { file_path: planNote, content: "x" }],
        ["PowerShell", cmd("git commit -am wip")], ["PowerShell", cmd("New-Item -ItemType Directory build")], ["PowerShell", cmd("npm run build")],
        ["PowerShell", cmd("node build.js")], ["PowerShell", cmd(`Remove-Item "${path.join(os.tmpdir(), "x")}"`)], ["PowerShell", cmd("mkdir out")],
        ["mcp__stdio__tool", { x: 1 }], ["weird_tool", { a: 1 }], ["run_command", { CommandLine: "ls", Cwd: "C:\\Work" }],
      ];
      for (const [name, input] of refused) assert.equal(says(name, input, ro(role)), "отказ", `${role} ${name} ${JSON.stringify(input).slice(0, 70)}`);
      // жёсткий список, правила ядра, настройки программы, чтение вне проекта и секретов — карточкой, как у исполнителя с правками
      assert.match(says("PowerShell", cmd("git push origin main"), ro(role)), /^карточка · Выполнить команду · .*git push/);
      assert.equal(says("Read", { file_path: P(".agents/hooks.json") }, ro(role)), "сам");
      assert.equal(says("Read", { file_path: path.join(dir, "config", "hooks.json") }, ro(role)), "отказ");
      assert.match(says(AGENTS_GATE, { what: "w", files: [".agents/hooks.json"], content: "c" }, ro(role)), new RegExp(`^карточка · .* · ${GUARD_RULE}$`));
      assert.equal(says("Read", { file_path: outside }, ro(role)), "карточка · Инструмент Read");
      assert.equal(says("Read", { file_path: P(".env") }, ro(role)), "карточка · Инструмент Read");
    }
    // лист опроса ядра у плана — без карточки, как у всех
    assert.equal(says(OWNER_SURVEY, { title: "t" }, ro("plan", { ownerServer: true })), "сам");
    // показ файлов владельцу — без карточки в любой роли, субагенту отказ; сервер проекта с тем же именем прав не получает
    const show = { files: [{ path: P("shots/a.png") }] };
    for (const role of ["inspect", "plan"]) assert.equal(says(OWNER_FILES, show, ro(role, { ownerFiles: true })), "сам", role);
    assert.equal(says(OWNER_FILES, show, { ownerFiles: true, mode: "default" }), "сам");
    assert.equal(says(OWNER_FILES, show, { mode: "default" }), "карточка · Инструмент show_files");
    const gate = (sub: boolean) => preGate({ name: OWNER_FILES, input: show }, facts({ ownerFiles: true }), sub)?.decision;
    assert.deepEqual([gate(false), gate(true)], [undefined, "deny"]);
    // клик «разрешать правки до конца» перевёл план в acceptEdits: роль та же, запись по-прежнему отказ
    assert.equal(says("Write", { file_path: P("src/notes.md"), content: "x" }, ro("plan", { mode: "acceptEdits" })), "отказ");
    // текст отказа — для модели: что проходит и почему эта команда отклонена
    const v = decide({ name: "PowerShell", input: cmd("npm run build") }, facts(ro("inspect")));
    assert.ok(v.do === "answer" && v.result.behavior === "deny" && v.result.message.startsWith(READ_ONLY_DENY) && /npm/.test(v.result.message));
    // Codex с рантайма 14.12 (живые отказы 18.12, разведка и план): pwsh из пакета программы, -NoProfile, тело в "…" со
    // склейкой '"'!…'"'. Ядро снимает обёртку: чтение проходит, запись — по-прежнему отказ, другой вид pwsh — отказ целиком
    const cx = String.raw`"C:\Program Files\WindowsApps\OpenAI.CodexPrimaryRuntime.v26-1214-713-0_26.1214.713.0_x64__3k8sg7r9htsxt\dependencies\native\powershell\pwsh.exe"`;
    const viaCodex = (line: string, role: string) => says("PowerShell", cmd(unwrapCommand(line)), ro(role));
    for (const role of ["inspect", "plan"]) {
      assert.match(viaCodex(`${cx} -NoProfile -Command 'Get-Content PROJECT.md -Encoding UTF8'`, role), /^сам · только чтение · Get-Content/, role);
      assert.match(viaCodex(`${cx} -Command "Get-ChildItem -Name -Filter '"'*codex*'"' "`, role), /^сам · только чтение/, role);
      for (const bad of [`${cx} -NoProfile -Command 'Set-Content PROJECT.md x'`, `${cx} -NoProfile -File evil.ps1`, `${cx} -EncodedCommand ZwBpAHQA`, `${cx} -ExecutionPolicy Bypass -Command 'Get-Content PROJECT.md'`])
        assert.equal(viaCodex(bad, role), "отказ", `${role} ${bad.slice(-50)}`);
    }
  });
  ok("политика: те же вызовы у исполнителя с правками на программе без классификатора и у роли «план» на программе с классификатором — как раньше", () => {
    assert.equal(says("Write", { file_path: P("src/notes.md"), content: "x" }, { ...solo, role: "work" }), "сам");
    assert.equal(says("PowerShell", cmd("git commit -am wip"), { ...solo, role: "work" }), `сам · ${SOLO_LABEL}`);
    assert.equal(says("Write", { file_path: planNote, content: "x" }, { ...solo, role: "work" }), "сам");
    assert.equal(says("Write", { file_path: P("src/notes.md"), content: "x" }, { role: "plan", mode: "plan" }), "карточка · Создать файл src/notes.md");
    assert.equal(says("Write", { file_path: planNote, content: "x" }, { role: "plan", mode: "plan" }), "сам");
    assert.match(says("PowerShell", cmd("git commit -am wip"), { role: "plan", mode: "plan" }), /^сам · git commit/);
    assert.equal(says("Read", { file_path: outside }, { role: "inspect", mode: "default", toolPolicy: inspectPolicy }), "сам");
  });
  ok("белый список: читающий поднабор для ролей без правок — чтение и списки проходят, а то, что общий список пропускает как безопасное (git commit, mkdir, npm run, тесты, удаление во временной папке), — нет; git reflog expire и delete не проходят и в общем списке", () => {
    const readOnly = { readOnly: true };
    const reads: [string, Shell][] = [
      ["git log --oneline -5", "bash"], ["ls src && cat README.md | head -5", "bash"], ["rg TODO src", "bash"], ["git stash list", "bash"], ["git branch -a", "bash"],
      ["git remote -v", "bash"], ["git reflog", "bash"], ["node --version", "bash"], ["Get-ChildItem -Recurse | Select-Object FullName", "powershell"], ["git -C src status", "powershell"],
    ];
    for (const [c, sh] of reads) assert.deepEqual([classifyCommand(c, proj, sh).safe, classifyCommand(c, proj, sh, readOnly).safe], [true, true], c);
    const writes: [string, Shell][] = [
      ["git commit -m wip", "bash"], ["git add .", "bash"], ["git checkout -b feat", "bash"], ["git branch feat", "bash"], ["mkdir out", "bash"], ["npm run check", "bash"],
      ["npm test", "bash"], ["npx tsc --noEmit", "bash"], ["python -m pytest", "bash"], [`rm "${path.join(os.tmpdir(), "x.txt")}"`, "bash"], ["npm run build", "powershell"],
    ];
    for (const [c, sh] of writes) assert.deepEqual([classifyCommand(c, proj, sh).safe, classifyCommand(c, proj, sh, readOnly).safe], [true, false], c);
    for (const c of ["git reflog expire --expire=now --all", "git reflog delete refs/stash"]) assert.deepEqual([classifyCommand(c, proj).safe, classifyCommand(c, proj, "bash", readOnly).safe], [false, false], c);
  });
  // Приёмка 2026-11-29: у программы без своего слоя одобрения команды идут в PowerShell, и читающий список — единственная преграда.
  // Каждая форма ниже до правки проходила как безопасная (пробы на Windows PowerShell 5.1)
  const RO = { readOnly: true };
  const both = (c: string, sh: Shell = "powershell") => [classifyCommand(c, proj, sh).safe, classifyCommand(c, proj, sh, RO).safe];
  ok("белый список PowerShell: путь в записи командлета — `-Path:значение`, список через запятую, путь от корня диска, диск и поставщик, путь на месте шаблона Select-String — проверяется как путь: вне проекта и к секрету не проходит ни в общем списке, ни у ролей без правок; те же формы внутри проекта проходят", () => {
    const rooted = outside.replace(/^[A-Za-z]:/, "");
    const otherDrive = proj[0]!.toUpperCase() === "Q" ? "R:" : "Q:";
    const away = [
      `Get-Content -Path:${outside}`, `Get-Content src\\a.ts,${outside}`, "Get-Content src\\a.ts,.env", "Get-Content -Path:.env", `Get-Content ${rooted}`, `git -C ${path.dirname(rooted)} log`,
      `Get-Content FileSystem::${outside}`, `Get-Content Microsoft.PowerShell.Core\\FileSystem::${outside}`, "Get-ChildItem Env:", "Get-Content Env:PATH", "Get-Item HKCU:\\Software",
      `Get-ChildItem ${otherDrive}`, `Get-Content ${otherDrive}notes.txt`, `Set-Location FileSystem::${path.dirname(outside)}; Get-Content x.ts`, "Set-Location Env:; Get-ChildItem",
      `Select-String -Path ${outside} .`, `Select-String -Path ${outside} -pattern foo`, `Select-String -LiteralPath ${outside} foo`, `Select-String -Pattern:. ${outside}`, "Select-String -Path .env .",
    ];
    for (const c of away) assert.deepEqual(both(c), [false, false], c);
    // незнакомый параметр Select-String может быть переключателем: шаблон не называется, путь проверяется как путь
    for (const c of [`Select-String -Verbose . ${outside}`, `Select-String -Debug . ${outside}`, `Select-String -vb . ${outside}`]) assert.deepEqual(both(c), [false, false], c);
    assert.deepEqual(both("Select-String -Verbose TODO src\\a.ts"), [true, true]);
    // строка из echo в конвейере становится путём: Get-Item и Get-ChildItem берут её со входа
    for (const c of [`echo ${outside} | Get-Item | Get-Content`, `Write-Output ${path.dirname(outside)} | Get-ChildItem`, "echo .env | Get-Item | Get-Content", `echo src\\a.ts,${outside} | Get-Item`]) assert.deepEqual(both(c), [false, false], c);
    for (const c of [`echo ${outside}`, "echo src\\a.ts | Get-Item | Get-Content", `Get-ChildItem src; echo ${outside}`]) assert.deepEqual(both(c), [true, true], c);
    const inside = [
      "Get-Content -Path:src\\a.ts", "Get-Content src\\a.ts,src\\b.ts -TotalCount 40", `Get-Content "${P("src/a.ts")}"`, "Get-ChildItem src -Recurse -Filter *.ts | Select-Object -First 20",
      "Select-String -Path src\\*.ts -Pattern 'TODO: x'", "Select-String 'a:b' src\\a.ts", "Select-String -CaseSensitive 'C:\\x' src\\a.ts", "Select-String -Path src\\a.ts -Pattern foo -Context 2,3",
      "Set-Location src; Get-ChildItem", "git show HEAD:src/a.ts", "git log --oneline -5 -- src\\a.ts", 'Get-Content "$env:TEMP\\jarvis-check\\a.txt"',
    ];
    for (const c of inside) assert.deepEqual(both(c), [true, true], c);
    // шаблон grep и rg пропускается, только когда его можно назвать точно: приклеенный к ключу шаблон не делает путь шаблоном
    for (const c of [`grep -e. ${outside.replace(/\\/g, "/")}`, `grep --regexp=. ${outside.replace(/\\/g, "/")}`, `rg --files ${outside.replace(/\\/g, "/")}`, "grep -e. .env"]) assert.deepEqual(both(c, "bash"), [false, false], c);
    for (const c of ["grep -rn '/api/users' src", "rg -n -e '/api/users' src", "grep -A 3 '/api/users' src/a.ts"]) assert.deepEqual(both(c, "bash"), [true, true], c);
  });
  ok("PowerShell и типографские знаки: кавычка ‘ ” закрывает строку, открытую обычной, тире открывает параметр, неразрывный пробел делит слова — команда с ними сама не одобряется, перед жёстким списком в ней ничего не вырезается, а тире читается как дефис; обычные кавычки и bash — как раньше", () => {
    const hidden = ["echo 'a\u2018; Set-Content x y; \u2019b'", 'echo "a\u201D; Set-Content x y; \u201Cb"', `Select-String foo\u00A0${outside}`, "Get-ChildItem \u2013Recurse"];
    for (const c of hidden) assert.deepEqual(both(c), [false, false], c);
    // вторая команда, спрятанная в «тексте» шаблона и сообщения коммита, жёсткому списку видна
    assert.match(ownerOnly("Select-String -Pattern 'x\u2018; git push; \u2019y' a.txt", "powershell") ?? "", /git push/);
    assert.match(ownerOnly("git commit -m 'x\u2018; git push; \u2019y'", "powershell") ?? "", /git push/);
    assert.equal(ownerOnly("Remove-Item \u2013Recurse \u2013Force src", "powershell"), "рекурсивное удаление");
    assert.match(says("PowerShell", cmd("git commit -m 'x\u2018; git push; \u2019y'"), solo), /^карточка · Выполнить команду · .*git push/);
    // удаление «своего временного»: запятая — список целей, неразрывный пробел делит слова; вторая цель лежит в проекте
    const tmpOne = '"$env:TEMP\\jarvis-check-x"';
    for (const c of [`Remove-Item ${tmpOne},src -Recurse -Force`, `Remove-Item ${tmpOne}\u00A0src -Recurse -Force`]) {
      assert.equal(ownerOnly(c, "powershell"), "рекурсивное удаление", c);
      assert.equal(classifyCommand(c, proj, "powershell").safe, false, c);
    }
    assert.deepEqual([ownerOnly(`Remove-Item ${tmpOne} -Recurse -Force`, "powershell"), classifyCommand(`Remove-Item ${tmpOne} -Recurse -Force`, proj, "powershell").safe], [null, true]);
    // обратная сторона: в обычных кавычках текст по-прежнему текст; тире внутри кавычек — буква; в bash эти знаки ничего не значат
    assert.equal(ownerOnly("Select-String -Pattern 'git push' a.txt", "powershell"), null);
    assert.equal(ownerOnly("git commit -m 'x\u2018; git push; \u2019y'", "bash"), null);
    assert.deepEqual(both("Select-String -Pattern 'слева \u2014 справа' src\\a.ts"), [true, true]);
    assert.deepEqual(both("echo 'a\u2018 b'", "bash"), [true, true]);
  });
  ok("белый список git: -O у git grep с программой слитно не проходит (он открывает найденные файлы названной программой); у ролей без правок git branch — только ключи списка, а программа названа именем, не путём", () => {
    for (const [c, sh] of [["git grep -Onode TODO", "bash"], ["git grep -Onode TODO", "powershell"], ["git grep -O TODO", "bash"]] as [string, Shell][]) assert.deepEqual(both(c, sh), [false, false], c);
    assert.deepEqual(both("git grep -n TODO"), [true, true]);
    for (const c of ["git branch -uorigin/main", "git branch --track"]) assert.deepEqual(both(c), [true, false], c);
    for (const c of ["git branch -a -vv", "git branch --show-current", "git branch -r --sort=-committerdate"]) assert.deepEqual(both(c), [true, true], c);
    assert.deepEqual([both(".\\ls")[1], both("ls")[1]], [false, true]);
    // `> /dev/null` в PowerShell — запись в файл \dev\null на текущем диске; в bash и с $null — в пустоту
    assert.deepEqual(both("Get-ChildItem > /dev/null"), [false, false]);
    assert.deepEqual([both("Get-ChildItem 2>$null"), both("Get-ChildItem 2>&1"), both("ls > /dev/null", "bash")], [[true, true], [true, true], [true, true]]);
  });
  const gateCard = decide({ name: AGENTS_GATE, input: { what: "В папке проекта есть настройки программы.", files: [".agents/hooks.json"], content: `# .agents/hooks.json\n${"x".repeat(3000)}` } }, facts(solo));
  ok("политика без классификатора: вопрос движка о настройках .agents и незнакомый инструмент — карточка всегда; на карточке настроек — что это и содержимое, а не обрезанный JSON; лист опроса ядра — без карточки", () => {
    assert.equal(gateCard.do, "card");
    assert.match((gateCard as any).title, new RegExp(`· ${GUARD_RULE}$`));
    assert.match((gateCard as any).detail, /^В папке проекта есть настройки программы\.\n\n# \.agents\/hooks\.json\nx{3000}$/);
    for (const mode of ["auto", "default", "acceptEdits", "plan"]) {
      assert.equal(says("weird_tool", { a: 1 }, { ...solo, mode }), "карточка · Инструмент weird_tool", mode);
      assert.match(says(AGENTS_GATE, { what: "w", files: [".agents/hooks.json"], content: "c" }, { ...solo, mode }), /^карточка · /, mode);
    }
    assert.equal(says(OWNER_SURVEY, { title: "t" }, { ...solo, ownerServer: true, mode: "default" }), "сам");
  });
}
