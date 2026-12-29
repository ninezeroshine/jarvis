// Уровни допуска Обычный / Авто / Турбо (решение владельца 12.12): таблица правил в обе стороны, уровень запуска,
// предохранители Турбо, предохранитель ссылок на настоящей junction (связка Chrome-Agent), смена уровня вкладки,
// перенос прежних настроек в Обычный. Попутно — ошибки аудита 12.12: страницы снятых рабочих копий, автокоммиты журнала,
// README в карточке проекта.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { briefInput } from "../briefs.ts";
import { CORE_RULE, coreOnly, DATA_RULE, DELETE_RULE, deletionTargetsOf, expandEnvDirs, ownerReasons, PUSH_RULE, SSH_RULE, TOKEN_RULE, VAULT_RULE } from "../commands.ts";
import { Control } from "../control.ts";
import { dropLinks, findLinks } from "../owned.ts";
import { archiveOrphans, AUTO_START } from "../pages.ts";
import { ownDisk, paths } from "../paths.ts";
import { awayAllow, CARD_RULE, decide, deletionFuse, fuseDeny, GUARD_RULE, levelOf, linkedDeletion, preGate, tierOf, TRUSTED_LABEL, UNRESOLVED_DELETE, untrackedDeny, type PolicyFacts } from "../policy.ts";
import { LOG_COMMIT, worktreeMain } from "../projects.ts";
import { CADDY_PORT, GATE_PORT, setOutside } from "../remote/outside.ts";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../schedule.ts";
import { NORMAL_DEFAULT, type Access } from "../access.ts";
import { emptyServices, fakeSettings, makeControl, multiSdk, ok, tick } from "./kit.ts";

const LEVELS: Access[] = ["normal", "auto", "turbo"];

export async function access() {
  ok("уровни: таблица правил в обе стороны — опасное, предохранители, рутина, полномочия ведущего, неизвестное", () => {
    const row = (rule: string) => LEVELS.map((l) => tierOf(rule, l));
    assert.deepEqual(row(PUSH_RULE), ["card", "card", "allow"]);
    assert.deepEqual(row(DELETE_RULE), ["card", "card", "allow"]);
    for (const r of [CORE_RULE, VAULT_RULE, TOKEN_RULE, DATA_RULE, CARD_RULE.claudeSettings, CARD_RULE.jarvisCode]) assert.deepEqual(row(r), ["card", "card", "deny"], r);
    assert.deepEqual(row(CARD_RULE.readOutside), ["card", "allow", "allow"]);
    assert.deepEqual(row(CARD_RULE.dataRead), ["card", "allow", "allow"]);
    for (const r of [CARD_RULE.keyGrant, CARD_RULE.keyRevoke, CARD_RULE.raise, CARD_RULE.continueWorker]) assert.deepEqual(row(r), ["card", "card", "card"], r);
    assert.deepEqual(row("правило, которого нет в таблице"), ["card", "card", "card"]);
    // несколько правил — самое строгое: push рядом с ядром на Турбо — отказ, рядом с неизвестным — карточка
    assert.equal(tierOf(`${PUSH_RULE}, ${CORE_RULE}`, "turbo"), "deny");
    assert.equal(tierOf(`${PUSH_RULE}, новое правило`, "turbo"), "card");
    // Издалека: ключи и ядро — только дома, остальные предохранители — отпечатком, прочее — как дома
    for (const r of [CORE_RULE, VAULT_RULE, TOKEN_RULE, DATA_RULE, CARD_RULE.keyGrant, CARD_RULE.keyRevoke, `${CARD_RULE.jarvisCode}, ${VAULT_RULE}`]) assert.equal(awayAllow(r), "home", r);
    for (const r of [CARD_RULE.claudeSettings, CARD_RULE.jarvisCode, GUARD_RULE, CARD_RULE.raise, CARD_RULE.webSite, `${PUSH_RULE}, ${GUARD_RULE}`]) assert.equal(awayAllow(r), "proof", r);
    for (const r of [PUSH_RULE, DELETE_RULE, CARD_RULE.mode, CARD_RULE.mcp]) assert.equal(awayAllow(r), "open", r);
  });

  ok("уровень запуска: разведка, план и режим plan — всегда Обычный; нет поля — Обычный", () => {
    assert.equal(levelOf({ access: "turbo", role: "work", mode: "auto" }), "turbo");
    assert.equal(levelOf({ access: "turbo", role: "inspect", mode: "auto" }), "normal");
    assert.equal(levelOf({ access: "turbo", role: "plan", mode: "plan" }), "normal");
    assert.equal(levelOf({ access: "auto", role: "work", mode: "plan" }), "normal");
    assert.equal(levelOf({ role: "work", mode: "auto" }), "normal");
  });

  // Стенд: живой «профиль» и связка на него, как Chrome-Agent у исполнителя Chrome 12.12
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-access-")));
  const proj = path.join(base, "proj");
  const profile = path.join(base, "profile");
  const profile2 = path.join(base, "profile2");
  const link = path.join(base, "Google", "Chrome-Agent");
  const box = path.join(base, "box");
  const inner = path.join(box, "nm");
  const link3 = path.join(base, "Google", "Chrome-Agent-2");
  for (const d of [proj, profile, profile2, path.dirname(link), box]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(profile, "Cookies"), "живые входы");
  fs.writeFileSync(path.join(profile2, "Cookies"), "живые входы");
  fs.symlinkSync(profile, link, "junction");
  fs.symlinkSync(profile2, inner, "junction");
  fs.symlinkSync(profile, link3, "junction");
  const facts = (over: Partial<PolicyFacts> = {}): PolicyFacts =>
    ({ kind: "worker", role: "work", mode: "auto", cwd: proj, normal: { ...NORMAL_DEFAULT }, planAuto: false, runGrants: true, ownerServer: false, grants: [], browser: () => ({ kind: "free" }), rememberSite: () => undefined, ...over }) as PolicyFacts;
  const bash = (command: string) => ({ name: "Bash", input: { command } });
  const ps = (command: string) => ({ name: "PowerShell", input: { command } });
  const fwd = (p: string) => p.replace(/\\/g, "/");
  const exists = (p: string) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  const prevLocal = process.env.LOCALAPPDATA;
  const restoreLocal = () => (prevLocal === undefined ? delete process.env.LOCALAPPDATA : (process.env.LOCALAPPDATA = prevLocal));
  // Временная папка — внутри стенда: иначе всё на стенде «своё» (временная папка) и удаление шло бы без карточки
  const tmpEnv = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  fs.mkdirSync(path.join(base, "tmp"));
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = path.join(base, "tmp");
  try {
    ok("платные режимы: отказ и в перехвате, и при одобрении на всех уровнях", () => {
      for (const access of LEVELS) for (const tool of [bash, ps]) {
        for (const command of [
          "claude ultrareview", 'claude -p "/code-review ultra"', "claude --settings '{\"fastMode\":true}'",
          "$env:CLAUDE_CODE_FAST_MODE='1'", "claude --settings paid.json", "codex -c service_tier=priority",
          "codex.exe --enable fast_mode", "codex --ultra-fast", "codex --service-tier fast", "codex --enable ultrafast_mode",
          "agy --use-g1-credits", "agy config set useAiCredits true", "codex --profile special", "codex -p fast", "git status; codex --service-tier fast",
        ]) {
          const v = decide(tool(command), facts({ access }));
          assert.ok(v.do === "answer" && v.result.behavior === "deny", command);
          assert.equal(preGate(tool(command), facts({ access }), false)?.decision, "deny", command);
        }
        for (const command of ["claude -p hello", "claude --settings '{\"effortLevel\":\"high\"}'", "codex exec hello", "agy --help",
          "Select-String serviceTier core/engines/codex/session.ts", "rg fastMode .claude/settings.json", "FAST_MODE=1 npm test",
          "rg 'claude ultrareview' docs", "echo 'codex --profile test'", "node test.js --fast-mode"]) {
          assert.notEqual(preGate(tool(command), facts({ access }), false)?.decision, "deny", command);
        }
      }
    });

    ok("платные режимы закрыты для Monitor, Skill и файловых инструментов", () => {
      for (const access of LEVELS) for (const call of [
        { name: "Monitor", input: { command: "claude ultrareview" } },
        { name: "Skill", input: { skill: "code-review", args: "ultra" } },
        { name: "Write", input: { file_path: ".claude/settings.json", content: '{"fastMode":true}' } },
        { name: "MultiEdit", input: { file_path: "~/.codex/config.toml", edits: [{ new_string: 'service_tier="priority"' }] } },
        { name: "Write", input: { file_path: "C:/Work/antigravity/settings.json", content: '{"useG1Credits":true}' } },
      ]) {
        const v = decide(call, facts({ access }));
        assert.ok(v.do === "answer" && v.result.behavior === "deny");
        assert.equal(preGate(call, facts({ access }), false)?.decision, "deny");
      }
    });

    ok("решение по уровню: push на Турбо — строкой в ленте, на Обычном и Авто — карточка; разведке на Турбо — карточка", () => {
      const push = bash("git push origin main");
      const v = LEVELS.map((access) => decide(push, facts({ access })));
      assert.deepEqual(v.map((x) => x.do), ["card", "card", "answer"]);
      const t = v[2]!;
      assert.ok(t.do === "answer" && t.result.behavior === "allow" && t.line?.by === "turbo" && t.line.label.startsWith("Турбо · без вопроса"));
      assert.equal(decide(push, facts({ access: "turbo", role: "inspect" })).do, "card");
    });

    ok("предохранители Турбо: хранилище, токен, ядро — отказ без карточки и с объяснением; на Обычном — карточка", () => {
      const vault = { name: "Read", input: { file_path: path.join(paths.data, "vault.json") } };
      const t = decide(vault, facts({ access: "turbo" }));
      assert.ok(t.do === "answer" && t.result.behavior === "deny" && t.result.message === fuseDeny(VAULT_RULE));
      assert.equal(decide(vault, facts({ access: "normal" })).do, "card");
      const core = decide(bash("curl http://127.0.0.1:4780/api/settings"), facts({ access: "turbo" }));
      assert.ok(core.do === "answer" && core.result.behavior === "deny" && core.result.message.includes("меняет только владелец"));
      // перехват отвечает отказом раньше инструмента
      assert.equal(preGate(vault, facts({ access: "turbo" }), false)?.decision, "deny");
      assert.equal(preGate(vault, facts({ access: "normal" }), false)?.decision, "ask");
    });

    ok("Турбо: удаление, цель которого ядро не раскрыло, — отказ с подсказкой; раскрытое — без вопроса", () => {
      const loop = decide(bash(`for d in a b; do rm -rf "${fwd(base)}/$d"; done`), facts({ access: "turbo" }));
      assert.ok(loop.do === "answer" && loop.result.behavior === "deny" && loop.result.message === UNRESOLVED_DELETE);
      const plain = decide(bash(`rm -rf "${fwd(path.join(base, "nothing-here"))}"`), facts({ access: "turbo" }));
      assert.ok(plain.do === "answer" && plain.result.behavior === "allow");
    });

    ok("предохранитель ссылок: цель-связка находится сама, связка внутри папки — тоже; обычная папка — нет", () => {
      assert.deepEqual(findLinks(link).links, [link]);
      assert.deepEqual(findLinks(box).links.map((p) => p.toLowerCase()), [inner.toLowerCase()]);
      assert.deepEqual(findLinks(profile).links, []);
      assert.equal(linkedDeletion(bash(`rm -rf "${fwd(link)}"`)), true);
      assert.equal(linkedDeletion(ps(`Remove-Item -Recurse -Force "${box}"`)), true);
      assert.equal(linkedDeletion(bash(`rm -rf "${fwd(path.join(base, "nothing-here"))}"`)), false);
    });

    ok("предохранитель ссылок: $env:LOCALAPPDATA раскрывается, удаление связки на любом уровне идёт через ядро", () => {
      process.env.LOCALAPPDATA = base;
      const cmd = 'Remove-Item -Recurse -Force "$env:LOCALAPPDATA\\Google\\Chrome-Agent"';
      assert.ok(expandEnvDirs(cmd).includes(fwd(base)));
      const d = deletionTargetsOf(cmd, "powershell", fs.existsSync);
      assert.deepEqual(d?.targets.map((p) => path.resolve(p).toLowerCase()), [link.toLowerCase()]);
      for (const access of LEVELS) {
        const g = preGate(ps(cmd), facts({ access }), false);
        assert.ok(g && g.decision === "ask", access); // никогда не «пропусти сам»: Claude Code удалил бы мимо ядра
      }
      assert.deepEqual(decide(ps(cmd), facts({ access: "turbo" })).do, "answer");
      restoreLocal();
    });

    ok("предохранитель ссылок: снимается связка, а не то, на что она указывает", () => {
      const r = dropLinks(link3);
      assert.deepEqual([r.dropped, r.failed, r.over], [[link3], [], false]);
      assert.equal(exists(link3), false);
      assert.equal(fs.readFileSync(path.join(profile, "Cookies"), "utf8"), "живые входы");
    });

    ok("нераскрытая цель — отказ с подсказкой на любом уровне: worktree с относительным путём, цикл, cmd //c rmdir //s, Join-Path", () => {
      const cases = [
        bash("git worktree remove ../wt-rel"),
        bash("git worktree remove --force wt-rel"),
        bash(`for d in a b; do rm -rf "${fwd(base)}/$d"; done`),
        bash(`cmd //c rmdir //s //q "${fwd(box)}"`),
        ps(`Remove-Item -Recurse -Force (Join-Path $env:TEMP 'x')`),
      ];
      for (const c of cases)
        for (const access of LEVELS) {
          assert.deepEqual(preGate(c, facts({ access }), false), { decision: "deny", reason: UNRESOLVED_DELETE }, `${access}: ${c.input.command}`);
          const v = decide(c, facts({ access }));
          assert.ok(v.do === "answer" && v.result.behavior === "deny" && v.result.message === UNRESOLVED_DELETE, `${access}: ${c.input.command}`);
        }
      // абсолютный путь у worktree раскрыт: без ссылок внутри решают обычные правила
      assert.equal(deletionFuse(bash(`git worktree remove "${fwd(path.join(base, "nothing-here"))}"`)), null);
    });

    ok("удаление по абсолютному пути раскрывается в любой обычной записи: комментарий, {a,b} рядом, if…then, timeout, npx, переменная PowerShell, перенос строки", () => {
      // не во временной папке: её удаление и так своё
      const W = path.join(path.parse(base).root, "jarvis-check-nothing-here", "x");
      const D = fwd(W);
      const open: [ReturnType<typeof bash>, string[]][] = [
        [bash(`# cleanup\nrm -rf "${D}"`), [W]],
        [bash(`rm -rf "${D}" # старая сборка`), [W]],
        [bash(`mkdir -p src/{a,b} && rm -rf "${D}"`), [W]],
        [bash(`rm -rf "${D}" && find . -name '*.ts' -exec wc -l {} +`), [W]],
        [bash(`if [ -d "${D}" ]; then rm -rf "${D}"; fi`), [W]],
        [bash(`timeout 60 rm -rf "${D}"`), [W]],
        [bash(`time rm -rf "${D}"`), [W]],
        [bash(`cd "${D}" && npx --yes rimraf dist`), [path.join(W, "dist")]],
        [bash(`pnpm dlx rimraf@5 "${D}"`), [W]],
        [bash(`rm -rf \\\n  "${D}" \\\n  "${D}2"`), [W, `${W}2`]],
        [bash(`for i in 1 2; do rm -rf "${D}"; done`), [W]],
        [bash(`cd "${D}" && git rm -rf old`), [path.join(W, "old")]],
        [bash(`git -C "${D}" rm -r --force old`), [path.join(W, "old")]],
        [bash(`cd /c/x && git -C "${D}" worktree remove wt`), [path.join(W, "wt")]],
        [ps(`$d = "${W}"; Remove-Item -Recurse -Force $d`), [W]],
        [ps(`Remove-Item -Recurse -Force "${W}","${W}2"`), [W, `${W}2`]],
      ];
      for (const [c, want] of open) {
        const cmd = c.input.command;
        const d = deletionTargetsOf(cmd, c.name === "PowerShell" ? "powershell" : "bash", () => true);
        assert.deepEqual([d?.unresolved, [...(d?.targets ?? []), ...(d?.tracked ?? [])].map((t) => t.toLowerCase())], [false, want.map((t) => t.toLowerCase())], cmd);
        assert.equal(deletionFuse(c), null, cmd);
        // раскрытое удаление по-прежнему под правилом жёсткого списка
        if (!cmd.includes("worktree")) assert.ok(ownerReasons(cmd, c.name === "PowerShell" ? "powershell" : "bash").includes(DELETE_RULE), cmd);
      }
      // git rm отдельных файлов — карточка, а не отказ: путь назван, папок команда не обходит
      for (const cmd of ["git rm -f a.txt", "git rm --cached -f a.txt"]) {
        assert.equal(deletionFuse(bash(cmd)), null, cmd);
        const v = decide(bash(cmd), facts({ access: "auto" }));
        assert.ok(v.do === "card" && v.rule === DELETE_RULE, cmd);
      }
    });

    ok("удаление, у которого цель меняется по ходу команды, остаётся нераскрытым на любом уровне", () => {
      const A = fwd(path.join(base, "nothing-here"));
      const L = fwd(profile2);
      const cases = [
        bash(`D="${A}"; for D in "${L}"; do rm -rf "$D"; done`),
        bash(`D="${A}"; read D < f; rm -rf "$D"`),
        bash(`D="${A}"; if t; then D="${L}"; fi; rm -rf "$D"`),
        bash(`D="${A}"; for i in 1 2; do rm -rf "$D"; D="${L}"; done`),
        bash(`D="${A}"; D+=/x; rm -rf "$D"`),
        bash(`cd "${A}"; if t; then cd "${L}"; fi; rm -rf out`),
        bash(`case x in a) cd "${A}";; b) rm -rf out;; esac`),
        bash(`T="C:/a b/c"; rm -rf $T`),
        bash("cd /c/a && rm -rf src/{a,b}"), bash("rm \\\n -rf x"), bash("npx rimraf dist"), bash("npx -p x rimraf /c/a"), bash("git rm -rf old"), bash("cd /c/a && git rm -rf '*.log'"),
        // подстановка посреди пути или отдельным аргументом: слова после неё — тоже цели и ключи этой команды
        bash('echo $(date)#1; rm -rf "$X"'), bash("rm $(git ls-files -o | grep tmp) -rf"), bash("rm /c/a `ls|head` -r"), bash("rm -rf /c/a`cat y`"), bash("cd /c/a`echo b` && rm -rf out"), bash("cd `pwd` && rm -rf out"),
        bash('T="/c/a"`echo b`; rm -rf "$T"'), bash("rm /c/a <(ls) -rf /c/b"), bash("git rm -rf /c/a `ls`"), bash("cd /c/a && git rm -rf --pathspec-from-file=list"),
        ps("Remove-Item (gci x | select -First 1) -Recurse"),
        bash('git rm -rf "$(rm -rf x)"'), bash("sudo -u x rm -rf /c/a"), bash("xargs rm -rf < list"),
        ps('$d = "C:\\a"; $d = "C:\\b"; Remove-Item -Recurse $d'),
        ps('$d = "C:\\a"; foreach ($d in Get-ChildItem) { Remove-Item -Recurse $d }'),
        ps('$d = Get-Item x; Remove-Item -Recurse $d'),
        ps('$d = "C:\\a"; Remove-Item -Recurse $d.Parent'),
        ps('if ($x) { $d = "C:\\a" }; Remove-Item -Recurse $d'),
      ];
      for (const c of cases) for (const access of LEVELS) assert.deepEqual(preGate(c, facts({ access }), false), { decision: "deny", reason: UNRESOLVED_DELETE }, `${access}: ${c.input.command}`);
    });

    ok("git rm: ссылка на месте папки под учётом снимается, игнорируемая node_modules цела; --dry-run и --cached диска не касаются", () => {
      const repo = path.join(base, "repo");
      const git = (...args: string[]) => assert.equal(spawnSync("git", ["-C", repo, ...args], { windowsHide: true }).status, 0, args.join(" "));
      for (const d of ["app/sub/deep", "app/own", "lib"]) fs.mkdirSync(path.join(repo, d), { recursive: true });
      for (const f of ["app/a.txt", "app/sub/deep/f.txt", "app/own/b.txt", "lib/c.txt"]) fs.writeFileSync(path.join(repo, f), "x");
      fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
      git("init", "-q");
      git("add", "-A");
      const ignored = path.join(repo, "app", "node_modules");
      const sub = path.join(repo, "app", "sub");
      fs.symlinkSync(profile2, ignored, "junction");
      const at = `cd "${fwd(repo)}" && `;
      for (const cmd of ["git rm -r app", "git rm -rf .", "git rm -r --dry-run app", "git rm -r --cached app"]) assert.equal(deletionFuse(bash(at + cmd)), null, cmd);
      fs.rmSync(sub, { recursive: true });
      fs.symlinkSync(profile, sub, "junction");
      for (const cmd of ["git rm -r app", "git rm -rf .", "git rm -rf app/sub", "git rm -rf -- app"]) assert.deepEqual(deletionFuse(bash(at + cmd)), { targets: [sub] }, cmd);
      assert.deepEqual(deletionFuse(bash(`git -C "${fwd(repo)}" rm -r app`)), { targets: [sub] });
      for (const cmd of ["git rm -r --dry-run app", "git rm -rn .", "git rm -r --cached app", "git rm -r lib app/own", "git rm -r app/node_modules"]) assert.equal(deletionFuse(bash(at + cmd)), null, cmd);
      // -n после «--» — имя файла, а не ключ; rm -rf той же папки по-прежнему снимает все ссылки
      assert.deepEqual(deletionFuse(bash(`${at}git rm -r -- -n app`)), { targets: [sub] });
      assert.deepEqual(deletionFuse(bash(`${at}rm -rf app`)), { targets: [path.join(repo, "app")] });
      assert.deepEqual(dropLinks(sub).dropped, [sub]);
      assert.ok(exists(ignored) && exists(path.join(profile, "Cookies")));
      // git не ответил (индекс испорчен) — отказ, а не удаление вслепую
      fs.writeFileSync(path.join(repo, ".git", "index"), "мусор");
      assert.deepEqual(deletionFuse(bash(`${at}git rm -r app`)), { deny: untrackedDeny(path.join(repo, "app")) });
    });

    ok("git rm по пути сквозь папку-ссылку — отказ", () => {
      const via = deletionFuse(bash(`git rm -f "${fwd(path.join(link, "Cookies"))}"`));
      assert.ok(via && "deny" in via && via.deny.includes("сквозь ссылку"));
    });

    ok("rm -rf корня диска и домашней папки: цель раскрыта, правило удаления на месте", () => {
      for (const [root, abs] of [["/c", "C:\\"], ["~", os.homedir()], ['"$HOME"', os.homedir()]] as const) {
        assert.deepEqual(deletionTargetsOf(`rm -rf ${root}`, "bash", () => true)?.targets.map((t) => t.toLowerCase()), [abs.toLowerCase()], root);
        assert.deepEqual(ownerReasons(`rm -rf ${root}`), [DELETE_RULE], root);
        assert.deepEqual(LEVELS.slice(0, 2).map((l) => tierOf(DELETE_RULE, l)), ["card", "card"]);
      }
    });

    ok("путь сквозь папку-ссылку — отказ на любом уровне: <копия>/node_modules/* и Chrome-Agent/Default; живые папки целы", () => {
      const copy = path.join(base, "copy");
      const live = path.join(base, "live-nm");
      fs.mkdirSync(path.join(live, "pkg"), { recursive: true });
      fs.mkdirSync(copy);
      fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
      fs.symlinkSync(live, path.join(copy, "node_modules"), "junction");
      try {
        assert.equal(findLinks(path.join(copy, "node_modules", "pkg")).via?.toLowerCase(), path.join(copy, "node_modules").toLowerCase());
        for (const c of [bash(`rm -rf "${fwd(path.join(copy, "node_modules"))}"/*`), ps(`Remove-Item -Recurse -Force "${path.join(link, "Default")}"`)])
          for (const access of LEVELS) {
            const g = preGate(c, facts({ access }), false);
            assert.ok(g?.decision === "deny" && g.reason.includes("сквозь ссылку"), `${access}: ${c.input.command}`);
          }
        assert.ok(fs.existsSync(path.join(live, "pkg")) && fs.existsSync(path.join(profile, "Default")));
      } finally {
        fs.rmdirSync(path.join(copy, "node_modules"));
      }
    });

    ok("robocopy /MIR и /PURGE — рекурсивное удаление под предохранителем (цель — папка назначения); cmd //c rmdir //s из Git Bash — тоже", () => {
      const src = path.join(base, "src-empty");
      fs.mkdirSync(src, { recursive: true });
      assert.ok(ownerReasons(`robocopy "${src}" "${box}" /MIR`, "powershell").includes(DELETE_RULE));
      assert.ok(ownerReasons(`robocopy "${fwd(src)}" "${fwd(box)}" //PURGE`).includes(DELETE_RULE));
      assert.ok(ownerReasons(`cmd //c rmdir //s //q "C:/x"`).includes(DELETE_RULE));
      assert.deepEqual(ownerReasons(`robocopy "${src}" "${box}" /E`, "powershell"), []); // без /MIR и /PURGE ничего не удаляет
      const f = deletionFuse(ps(`robocopy "${src}" "${box}" /MIR`));
      assert.ok(f && "targets" in f && f.targets.map((t) => t.toLowerCase()).includes(box.toLowerCase())); // junction внутри — через ядро
      for (const access of LEVELS) assert.equal(preGate(ps(`robocopy "${src}" "${box}" /MIR`), facts({ access }), false)?.decision, "ask");
    });

    ok("папка данных, собранная по частям, — правило папки данных: Join-Path и cd в LOCALAPPDATA; стенд и Jarvis-wt-… — нет", () => {
      assert.equal(coreOnly("Get-Content (Join-Path $env:LOCALAPPDATA 'Jarvis\\leads.json')"), DATA_RULE);
      assert.equal(coreOnly('cd "$LOCALAPPDATA" && cat Jarvis/leads.json'), DATA_RULE);
      assert.equal(coreOnly("[Environment]::GetFolderPath('LocalApplicationData') + '\\Jarvis'"), DATA_RULE);
      assert.equal(coreOnly('LOCALAPPDATA="$TEMP/stand" JARVIS_PORT=4795 node C:/Users/me/Documents/Jarvis/app/core/main.ts'.replace("JARVIS_PORT=4795 ", "")), null);
      assert.equal(coreOnly('$env:LOCALAPPDATA = "$env:TEMP\\stand"; node C:/Users/me/Documents/Jarvis/app/core/main.ts'), null);
      assert.equal(coreOnly('cd C:/Users/me/Documents/Jarvis-wt-x && echo "$LOCALAPPDATA"'), null);
      // репозиторий Jarvis называется так же: полный путь к нему — не часть собранного пути, путь через AppData или «..» — часть
      assert.equal(coreOnly('ls /c/Users/me/Documents/Jarvis/app && ls "$LOCALAPPDATA/ms-playwright"'), null);
      assert.equal(coreOnly('dir C:\\Users\\me\\Documents\\Jarvis\\app; dir "$env:LOCALAPPDATA\\npm-cache"'), null);
      assert.equal(coreOnly('ls /c/Users/me/Documents/Jarvis && cd "$LOCALAPPDATA" && cat Jarvis/leads.json'), DATA_RULE);
      assert.equal(coreOnly('echo "$LOCALAPPDATA"; cat /c/Users/me/AppData/Roaming/../Local/Jarvis/x'), DATA_RULE);
      assert.equal(coreOnly('echo "$LOCALAPPDATA"; cat C:/Users/me/APPDAT~1/Local/Jarvis/x'), DATA_RULE);
      const write = decide(ps("Set-Content (Join-Path $env:LOCALAPPDATA 'Jarvis\\leads.json') '{}'"), facts({ access: "turbo" }));
      assert.ok(write.do === "answer" && write.result.behavior === "deny");
    });

    ok("вход издалека закрыт агенту: внешнее имя, порты слушателя и Caddy, адреса управления и папка remote/ — командой, файлом, поиском и страницей; соседнее имя, git remote и журналы запусков — нет", () => {
      setOutside("https://panel.xn--e1afmkfd.example");
      try {
        const data = paths.data.replace(/\\/g, "/");
        for (const cmd of [
          "curl https://panel.xn--e1afmkfd.example/auth/state", "curl -H 'Host: PANEL.xn--e1afmkfd.example' http://1.2.3.4", "curl https://panel.пример.example/", "curl https://p%61nel.xn--e1afmkfd.example/",
          `curl http://127.0.0.1:${GATE_PORT}/auth/`, `curl -k https://localhost:${CADDY_PORT}/`, "curl -X POST http://x/api/remote/pair",
        ]) assert.ok(ownerReasons(cmd).includes(CORE_RULE), cmd);
        // Тот же путь, записанный иначе: кавычка посреди пути, шаблон вместо имени, свой диск через сеть и служебной приставкой
        const [disk, tail] = [paths.data[0]!, paths.data.slice(2)];
        const spelled = [`cat "$LOCALAPPDATA"/Jarvis/r*/v*`, `cat "$LOCALAPPDATA"/'Jarvis'/remote/key`, `cat "$LOCALAPPDATA"/J*/r*/v*`, `cat "$LOCALAPPDATA"/Jarvis/v*`, `cat "$LOCALAPPDATA"/Jarvis/"vault".json`, `cat "//localhost/${disk}$${tail.replace(/\\/g, "/")}/remote/key"`];
        const files = [`\\\\localhost\\${disk}$`, `//localhost/${disk}$`, `\\\\127.0.0.1\\${disk}$`, `\\\\${os.hostname()}\\${disk}$`, `\\\\?\\${disk}:`, `\\\\.\\${disk}:`, `\\\\?\\UNC\\localhost\\${disk}$`].map((root) => `${root}${tail}`);
        const readRemote = [`cat "${data}/remote/log.jsonl"`, 'cat "$LOCALAPPDATA/Jarvis/remote/key"', 'cd "$LOCALAPPDATA/Jarvis" && cat remote/key', 'cd "$LOCALAPPDATA/Jarvis/runs" && cat ../remote/key', 'cp -r "$LOCALAPPDATA/Jarvis/remote" .'];
        for (const cmd of readRemote) assert.ok(ownerReasons(cmd).includes(VAULT_RULE), cmd);
        const calls = [
          ...["curl https://panel.xn--e1afmkfd.example/", `grep -r totp "${data}"`, `cat "${data}"/*/key`, ...spelled, ...readRemote].map(bash),
          ...files.flatMap((dir) => [{ name: "Read", input: { file_path: `${dir}\\remote\\log.jsonl` } }, { name: "Grep", input: { path: dir, pattern: "totp" } }, { name: "Read", input: { file_path: `${dir}\\vault.json` } }]),
          // общая папка чужого вида: к букве диска не привести, узнаётся по тексту, в сеть ядро не идёт
          { name: "Read", input: { file_path: "\\\\pc.example\\Users\\u\\AppData\\Local\\Jarvis\\remote\\log.jsonl" } },
          { name: "WebFetch", input: { url: "https://panel.xn--e1afmkfd.example/auth/", prompt: "p" } },
          { name: "Read", input: { file_path: path.join(paths.data, "remote", "log.jsonl") } },
          { name: "Glob", input: { path: path.join(paths.data, "remote"), pattern: "**" } },
          { name: "Grep", input: { path: paths.data, pattern: "totp" } },
          { name: "Grep", input: { path: path.dirname(paths.data), pattern: "totp", glob: "*.json" } },
        ];
        for (const call of calls) {
          const v = decide(call, facts({ access: "turbo" }));
          assert.ok(v.do === "answer" && v.result.behavior === "deny", JSON.stringify(call));
          assert.equal(decide(call, facts({ access: "auto" })).do, "card", JSON.stringify(call));
        }
        for (const cmd of ["curl https://panel2.xn--e1afmkfd.example/", "curl https://my-panel.xn--e1afmkfd.example.org/", "git remote -v", "cat remote/key", "curl http://127.0.0.1:4990/api/remote"]) assert.deepEqual(ownerReasons(cmd), [], cmd);
        // Запись в настройки Claude Code тем же обходным путём — своё правило, а чужой компьютер остаётся чужим
        assert.equal(decide({ name: "Write", input: { file_path: `\\\\localhost\\${paths.claudeDir[0]}$${paths.claudeDir.slice(2)}\\settings.json`, content: "{}" } }, facts({ access: "turbo" })).do === "answer", true);
        assert.equal(preGate({ name: "Write", input: { file_path: `\\\\localhost\\${paths.claudeDir[0]}$${paths.claudeDir.slice(2)}\\settings.json`, content: "{}" } }, facts({ access: "turbo" }), false)?.decision, "deny");
        assert.equal(ownDisk("\\\\nas\\C$\\x"), "\\\\nas\\C$\\x");
        for (const cmd of [`ls "$LOCALAPPDATA"/ms-playwright/*/x`, `cat "$LOCALAPPDATA"/Temp/*/*.log`]) assert.deepEqual(ownerReasons(cmd), [], cmd);
        for (const call of [bash(`grep -r x "${data}/runs"`), bash(`cat "${data}"/runs/*.json`), bash(`cat "${data}/leads.json"`), { name: "Grep", input: { path: path.join(paths.data, "runs"), pattern: "x" } }]) {
          const v = decide(call, facts({ access: "auto" }));
          assert.ok(v.do === "answer" && v.result.behavior === "allow", JSON.stringify(call));
        }
      } finally {
        setOutside(null);
      }
      assert.deepEqual(ownerReasons("curl https://panel.xn--e1afmkfd.example/"), []);
    });

    ok("инструмент MCP, о котором спросил режим, — карточка на Обычном и Авто, на Турбо — без вопроса; прочий вопрос режима на Авто — без вопроса", () => {
      const mail = { name: "mcp__gmail__send_email", input: { to: "a@b.c", body: "привет" } };
      assert.deepEqual(LEVELS.map((access) => decide(mail, facts({ access })).do), ["card", "card", "answer"]);
      assert.equal((decide(mail, facts({ access: "auto" })) as { rule?: string }).rule, CARD_RULE.mcp);
      assert.equal(decide({ name: "NotebookEdit", input: { notebook_path: path.join(proj, "a.ipynb") } }, facts({ access: "auto" })).do, "answer");
    });

    ok("доверие «серверы» из базы Обычного действует только на Обычном: на Авто правка сервера — карточка", () => {
      const ssh = bash("ssh srv 'systemctl restart nginx'");
      const trusted = { normal: { ...NORMAL_DEFAULT, servers: true } };
      const n = decide(ssh, facts({ access: "normal", ...trusted }));
      assert.ok(n.do === "answer" && n.result.behavior === "allow");
      assert.equal(decide(ssh, facts({ access: "auto", ...trusted })).do, "card");
    });

    ok("удаление на сервере через ssh — правило сервера, а не нераскрытое удаление: Обычный — карточка «серверы» или доверие, Авто — карточка, Турбо — без вопроса", () => {
      const remote = [
        bash("ssh root@203.0.113.5 'rm -f /root/service-creds.txt'"),
        bash("ssh srv 'rm -rf /root/old-check'"),
        bash("ssh -p 2222 -o BatchMode=yes srv rm -rf /root/old-check"),
        ps("ssh srv 'rm -rf /root/old-check'"),
        bash("ssh srv bash -s <<'EOF'\nrm -rf /root/old-check\nEOF"),
      ];
      for (const c of remote) {
        const cmd = c.input.command;
        assert.deepEqual(ownerReasons(cmd, c.name === "PowerShell" ? "powershell" : "bash"), [SSH_RULE], cmd);
        assert.equal(deletionFuse(c), null, cmd);
        const n = decide(c, facts({ access: "normal" }));
        assert.ok(n.do === "card" && n.rule === SSH_RULE && n.grant?.[0]?.tool === "серверы", cmd);
        const nt = decide(c, facts({ access: "normal", normal: { ...NORMAL_DEFAULT, servers: true } }));
        assert.ok(nt.do === "answer" && nt.result.behavior === "allow" && nt.line?.label.startsWith(TRUSTED_LABEL), cmd);
        assert.equal(decide(c, facts({ access: "auto" })).do, "card", cmd);
        const t = decide(c, facts({ access: "turbo" }));
        assert.ok(t.do === "answer" && t.result.behavior === "allow" && t.line?.by === "turbo", cmd);
        assert.deepEqual(LEVELS.map((access) => preGate(c, facts({ access }), false)?.decision), ["ask", "ask", "ask"], cmd);
      }
    });

    ok("ssh рядом с локальным удалением и ssh на эту же машину: удаление остаётся локальным; push и хранилище рядом — как раньше", () => {
      // локальное удаление рядом с ssh: правило удаления на месте, относительный путь без cd — нераскрытая цель на любом уровне
      const near = bash(`rm -rf "C:/jarvis-check-nothing-here" && ssh srv 'rm -rf /root/x'`);
      assert.deepEqual(ownerReasons(near.input.command), [DELETE_RULE, SSH_RULE]);
      const nv = decide(near, facts({ access: "normal" }));
      assert.ok(nv.do === "card" && !nv.grant, "два правила — карточка без кнопки «до конца запуска»");
      for (const c of [bash("ssh srv 'ls' && rm -rf rel-dir"), bash("ssh localhost 'rm -rf /c/Users/x'"), bash("ssh 127.0.0.1 rm -rf /c/Users/x"), bash(`ssh srv "rm -rf $(pwd)"`)])
        for (const access of LEVELS) assert.deepEqual(preGate(c, facts({ access }), false), { decision: "deny", reason: UNRESOLVED_DELETE }, `${access}: ${c.input.command}`);
      // push рядом с удалением на сервере — карточка без кнопки; путь к хранилищу в удалённой команде на Турбо — отказ
      const push = decide(bash("ssh srv 'rm -rf /root/x' && git push"), facts({ access: "normal" }));
      assert.ok(push.do === "card" && push.rule === `${PUSH_RULE}, ${SSH_RULE}` && !push.grant);
      const vault = decide(bash("ssh srv 'rm -rf /srv/vault.json'"), facts({ access: "turbo" }));
      assert.ok(vault.do === "answer" && vault.result.behavior === "deny" && vault.result.message === fuseDeny(`${SSH_RULE}, ${VAULT_RULE}`));
      // ssh на чтение — как раньше
      const read = decide(bash("ssh srv 'ls /root'"), facts({ access: "auto" }));
      assert.ok(read.do === "answer" && read.line?.label.startsWith("ssh, только чтение"));
    });

    // Сквозной путь: исполнитель Джарвиса удаляет связку; Обычный — карточка, клик снимает связку; Турбо — смена уровня
    // закрывает открытую карточку сама, связка внутри папки снята, профили целы
    let cur = fakeSettings({ jarvisAccess: "normal" });
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined, projects: () => [{ id: "doc:acc", name: "Acc", path: proj, kind: "documents", status: "pinned" }] as any[],
      ...emptyServices,
      settings: () => cur, applySettings: async (p: any) => (cur = { ...cur, ...p }), query: q, persist: false, reportGapMs: 0,
    } as any);
    const opts = () => ({ signal: new AbortController().signal });
    const lastCard = (r: { items: any[] }) => r.items.findLast((x) => x.k === "permission") as any;
    const w = c.startWorker({ projectId: "doc:acc", task: "Убери связку профиля", model: "claude-opus-5-5", mode: "auto", role: "work" });
    await tick();
    const ws = sessions.at(-1)!;
    const own = c.startWorker({ projectId: "doc:acc", task: "Утренний разбор", model: "claude-opus-5-5", mode: "auto", role: "work", own: true });
    await tick();
    assert.notEqual(sessions.at(-1), ws);
    const clicked = ws.options.canUseTool("Bash", { command: `rm -rf "${fwd(link)}"` }, opts());
    await tick();
    const card1 = lastCard(w);
    ok("Обычный: удаление связки — карточка", () => assert.deepEqual([card1?.state, w.view().access], ["open", "normal"]));
    c.decide(w.id, card1.id, { kind: "permission", allow: true });
    const res1 = await clicked;
    ok("Обычный: после клика ядро сняло связку, профиль цел, удаление пошло", () => {
      assert.equal(res1.behavior, "allow");
      assert.equal(exists(link), false);
      assert.equal(fs.readFileSync(path.join(profile, "Cookies"), "utf8"), "живые входы");
    });
    const waiting = ws.options.canUseTool("PowerShell", { command: `Remove-Item -Recurse -Force "${box}"` }, opts());
    await tick();
    const card2 = lastCard(w);
    assert.equal(card2?.state, "open");
    await assert.rejects(c.setAccess("jarvis", "max"), (e: any) => e.code === 400);
    const closed = await c.setAccess("jarvis", "turbo");
    const res2 = await waiting;
    await tick();
    ok("смена уровня на Турбо закрывает открытую карточку сама, связка внутри папки снята, цель цела; значение вне списка — 400", () => {
      assert.equal(closed, 1);
      assert.equal(res2.behavior, "allow");
      assert.equal(lastCard(w).state, "allowed");
      assert.equal(exists(inner), false);
      assert.equal(fs.readFileSync(path.join(profile2, "Cookies"), "utf8"), "живые входы");
      assert.ok(w.items.some((x: any) => x.k === "auto" && x.by === "turbo"));
    });
    ok("свой запуск ядра (обход, принятое предложение) идёт на Обычном при Турбо у вкладки", () => assert.deepEqual([w.view().access, own.view().access], ["turbo", "normal"]));
    for (const r of [w, own]) r.stop();
  } finally {
    restoreLocal();
    for (const [k, v] of Object.entries(tmpEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    // сначала связки, потом стенд: уборка не должна идти за junction
    for (const l of [link, inner, link3]) {
      try {
        fs.rmdirSync(l);
      } catch {
        // уже снята
      }
    }
    assert.equal(fs.readFileSync(path.join(profile, "Cookies"), "utf8"), "живые входы");
    fs.rmSync(base, { recursive: true, force: true });
  }

  ok("мини-ТЗ при двух отвеченных опросах без ТЗ: без survey — отказ с их названиями; survey — ответы своего опроса, не последнего", () => {
    const { c } = makeControl();
    const q = [{ id: "q1", text: "Что первым?", kind: "single", options: [{ id: "a", label: "Акции" }, { id: "b", label: "Новинки" }] }];
    const sheet = (id: string, title: string, pick: string) => ({ k: "survey", id, t: 1, title, questions: q, state: "answered", answers: [{ q: "q1", picked: [pick] }] });
    const items: any[] = [sheet("s-a", "Главный экран", "a"), sheet("s-b", "Склад", "b")];
    const run = { lead: "нет-такого", items, addItem: (x: unknown) => void items.push(x) };
    const raw = (over: Record<string, unknown> = {}) => ({ title: "Экран", goal: "Главный экран под мобильный", decisions: [{ text: "Первым — акции", source: "chose" }], done: ["виден на телефоне"], ...over });
    const spec = (over?: Record<string, unknown>) => (c as any).makeSpec(run, raw(over), false) as string;
    const ambiguous = spec();
    assert.match(ambiguous, /несколько отвеченных опросов без ТЗ \(«Главный экран», «Склад»\)/);
    assert.ok(!items.some((x) => x.k === "spec"));
    assert.match(spec({ survey: "Нет такого" }), /отвеченного опроса «Нет такого» без своего ТЗ/);
    assert.match(spec({ survey: "главный экран" }), /Мини-ТЗ «Экран» в ленте/);
    const made = items.findLast((x) => x.k === "spec");
    assert.equal(made.chain, "s-a");
    assert.match(made.answers, /Опрос «Главный экран»[\s\S]*Выбрано: Акции/);
    assert.doesNotMatch(made.answers, /Склад|Новинки/);
    // свободным остался один опрос — последний, без survey берётся он
    assert.match(spec({ title: "Склад" }), /Мини-ТЗ «Склад» в ленте/);
    assert.equal(items.findLast((x) => x.k === "spec").chain, "s-b");
  });

  ok("перенос настроек: прежние autoApprove и trust становятся базой Обычного, уровень Джарвиса — Обычный", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-normal-"));
    try {
      const file = path.join(dir, "settings.json");
      fs.writeFileSync(file, JSON.stringify({ autoApprove: false, trust: { servers: true } }));
      const s = loadSettings({ file });
      assert.deepEqual([s.normal, s.jarvisAccess], [{ autoApprove: false, servers: true, projectDeletes: false }, "normal"]);
      fs.writeFileSync(file, JSON.stringify({ jarvisAccess: "сверх", normal: { autoApprove: true, projectDeletes: true } }));
      const t = loadSettings({ file });
      assert.deepEqual([t.normal, t.jarvisAccess], [{ autoApprove: true, servers: false, projectDeletes: true }, "normal"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  ok("файл настроек не прочитан — строгие настройки, причина владельцу и копия рядом; нет файла — обычные умолчания; BOM — не повреждение", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-broken-"));
    const err = console.error;
    console.error = () => undefined;
    try {
      const file = path.join(dir, "settings.json");
      const why: string[] = [];
      const load = () => loadSettings({ file, onBroken: (w) => void why.push(w) });
      const copies = () => fs.readdirSync(dir).filter((f) => f.startsWith("settings.broken-"));
      assert.deepEqual(load(), DEFAULT_SETTINGS);
      const text = '{"jarvisAccess":"normal","normal":{"autoApprove":false},"autonomy":"prop';
      fs.writeFileSync(file, text);
      const s = load();
      assert.deepEqual([s.jarvisAccess, s.normal, s.autonomy, s.autoChainLimit, s.morning.enabled], ["normal", { autoApprove: false, servers: false, projectDeletes: false }, "propose", 0, false]);
      assert.deepEqual([s.arsenal.mcpAlways, DEFAULT_SETTINGS.arsenal.mcpAlways], [[], ["context7"]], "сервер каждому исполнителю сам не раздаётся");
      assert.equal(s.updateCheck, false, "владелец мог запретить проверку версий: в сеть за ними ядро не ходит");
      load(); // второй старт с тем же файлом второй копии не заводит
      assert.equal(copies().length, 1);
      assert.match(why[0]!, /^settings\.json повреждён: это не JSON\. Прежний файл сохранён рядом: settings\.broken-/);
      assert.equal(why[0], why[1]);
      saveSettings(s, file);
      assert.equal(fs.readFileSync(path.join(dir, copies()[0]!), "utf8"), text);
      fs.writeFileSync(file, "[]");
      assert.equal(load().autonomy, "propose");
      // Файл не читается и не копируется (на его месте папка): запись поверх — отказ
      const locked = path.join(dir, "locked.json");
      fs.mkdirSync(locked);
      assert.equal(loadSettings({ file: locked, onBroken: (w) => void why.push(w) }).autonomy, "propose");
      assert.match(why.at(-1)!, /Скопировать его не удалось/);
      assert.throws(() => saveSettings(s, locked), /до копии новые настройки не записываются/);
      fs.writeFileSync(file, "\uFEFF" + JSON.stringify({ autonomy: "delegate", limitGuardPct: 70, morning: { enabled: "да", time: "9 утра" }, lastMorning: 5 }));
      const b = load();
      assert.deepEqual([b.autonomy, b.limitGuardPct, b.morning, b.lastMorning], ["delegate", 70, DEFAULT_SETTINGS.morning, null]);
    } finally {
      console.error = err;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  ok("аудит 12.12: страницы рабочих копий — в архив сразу, пропавшей папки — через сутки, вернувшаяся папка счёт снимает; живая остаётся; автокоммиты журнала — не работа; без PROJECT.md — README", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-pages-"));
    try {
      const mk = (...p: string[]) => fs.mkdirSync(path.join(dir, ...p), { recursive: true });
      mk("pages");
      mk("live");
      mk("wt");
      mk("main", ".git", "worktrees", "wt");
      fs.writeFileSync(path.join(dir, "wt", ".git"), `gitdir: ${path.join(dir, "main", ".git", "worktrees", "wt")}\n`);
      assert.equal(worktreeMain(path.join(dir, "wt"))?.toLowerCase(), path.join(dir, "main").toLowerCase());
      assert.equal(worktreeMain(path.join(dir, "live")), null);
      const page = (folder: string) => `# x\n\n${AUTO_START}\n- Папка: \`${folder}\`\n`;
      fs.writeFileSync(path.join(dir, "pages", "wt.md"), page(path.join(dir, "wt")));
      fs.writeFileSync(path.join(dir, "pages", "gone.md"), page(path.join(dir, "gone")));
      fs.writeFileSync(path.join(dir, "pages", "live.md"), page(path.join(dir, "live")));
      fs.writeFileSync(path.join(dir, "pages", "mine.md"), "# заметки владельца без блока сборщика\n");
      fs.writeFileSync(path.join(dir, "pages", "back.md"), page(path.join(dir, "back")));
      const missing = new Map<string, number>();
      const t0 = Date.parse("2026-12-12T10:00:00Z");
      const run = (t: number) => archiveOrphans(path.join(dir, "pages"), path.join(dir, "archive"), new Set(), t, missing);
      assert.equal(run(t0), 1); // рабочая копия — сразу; пропавшие папки — только отметка времени
      mk("back"); // папка вернулась (переименование назад, подключённый диск): счёт снят
      assert.equal(run(t0 + 3600e3), 0);
      fs.rmSync(path.join(dir, "back"), { recursive: true });
      assert.equal(run(t0 + 25 * 3600e3), 1); // gone пропала сутки назад, back — только что
      assert.deepEqual(fs.readdirSync(path.join(dir, "pages")).sort(), ["back.md", "live.md", "mine.md"]);
      assert.deepEqual(fs.readdirSync(path.join(dir, "archive", "pages")).sort(), ["gone.md", "wt.md"]);

      assert.deepEqual(["OPS_LOG: перезагрузка сервера", "logs: ротация", "Fix login", "Add logs view"].map((m) => LOG_COMMIT.test(m)), [true, true, false, false]);
      fs.writeFileSync(path.join(dir, "live", "README.md"), "# Живой проект\nДашборд серверов.");
      const text = briefInput({ id: "doc:live", name: "Live", path: path.join(dir, "live"), hasProjectMd: false } as any, [], () => "");
      assert.ok(text.includes("README.md (начало):") && text.includes("Дашборд серверов."));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
