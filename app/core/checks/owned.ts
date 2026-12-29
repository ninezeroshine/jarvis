// Меньше карточек (решение 08.12): удаление своего со сверкой диска, категории рутины с кнопкой «до конца запуска»,
// постоянное доверие владельца, чтение рабочих копий того же репозитория, чтение программой своих шагов.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RULES } from "../cardstats.ts";
import { DEPLOY_RULE, ownerReasons, SSH_RULE, type DeleteCtx } from "../commands.ts";
import { deletionCheck, findLinks, gitFree, repoRoots } from "../owned.ts";
import { paths } from "../paths.ts";
import { CARD_RULE, CATEGORIES, decide, GUARD_READ_DENY, RUN_GRANT_LABEL, TRUSTED_LABEL, type PolicyFacts } from "../policy.ts";
import { cleanNormal, NORMAL_DEFAULT } from "../access.ts";
import { ok } from "./kit.ts";

export async function owned() {
  // Стенд: своя временная папка вместо системной (os.tmpdir читает TEMP/TMP при каждом вызове), чтобы «чужое» тоже
  // лежало на диске стенда. repo — основная копия с worktree wt1, other — другой репозиторий, plain — не репозиторий.
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-own-")));
  const env = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  const fakeTmp = path.join(base, "tmp");
  const mk = (...p: string[]) => fs.mkdirSync(path.join(base, ...p), { recursive: true });
  const put = (rel: string, text = "x") => fs.writeFileSync(path.join(base, rel), text);
  mk("tmp", "job", "out");
  mk("repo", ".git", "worktrees", "wt1");
  mk("repo", "build", "deep");
  put("repo/build/deep/a.txt");
  mk("repo", "linked");
  mk("wt1", "out");
  put("wt1/out/b.txt");
  put("wt1/.git", `gitdir: ${path.join(base, "repo", ".git", "worktrees", "wt1")}\n`);
  put("repo/.git/worktrees/wt1/gitdir", `${path.join(base, "wt1", ".git")}\n`);
  mk("other", ".git");
  mk("other", "dist");
  mk("plain", "stuff");
  put("plain/stuff/c.txt");
  // junction внутри папки проекта указывает на чужую папку: rm -rf пошёл бы за ней
  fs.symlinkSync(path.join(base, "plain"), path.join(base, "repo", "linked", "j"), "junction");
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = fakeTmp;
  try {
    const repo = path.join(base, "repo");
    const fwd = (...p: string[]) => path.join(base, ...p).replace(/\\/g, "/");
    const ctx = (anyRepo = false, cwd = repo): DeleteCtx => ({ owns: deletionCheck(cwd, anyRepo), exists: (p) => fs.existsSync(p) });
    const reasons = (cmd: string, anyRepo = false, shell: "bash" | "powershell" = "bash") => ownerReasons(cmd, shell, ctx(anyRepo));
    const delRule = (cmd: string, anyRepo = false) => reasons(cmd, anyRepo).some((r) => r.includes("удаление"));

    ok("свои удаления: рабочие копии репозитория читаются из .git без запуска git, ссылка внутри цели видна", () => {
      assert.equal(os.tmpdir(), fakeTmp);
      assert.deepEqual(repoRoots(path.join(repo, "build")).map((p) => p.toLowerCase()).sort(), [repo, path.join(base, "wt1")].map((p) => p.toLowerCase()).sort());
      assert.deepEqual(repoRoots(path.join(base, "plain")), []);
      // ссылка внутри цели не делает её чужой: предохранитель снимет ссылку перед удалением (checks/access.ts)
      assert.equal(gitFree(path.join(repo, "linked")), true);
      assert.deepEqual(findLinks(path.join(repo, "linked")).links.map((p) => p.toLowerCase()), [path.join(repo, "linked", "j").toLowerCase()]);
      assert.equal(gitFree(path.join(repo, "build")), true);
      assert.equal(gitFree(repo), false); // .git внутри — чужая история
      assert.equal(gitFree(path.join(repo, "missing")), true); // удалять нечего
    });

    ok("свои удаления: временная папка, своя копия, соседний worktree и папка со ссылкой внутри — без карточки; чужое, корень копии, .git и путь через ссылку — карточка", () => {
      assert.equal(delRule(`rm -rf "${fwd("tmp", "job", "out")}"`), false);
      assert.equal(delRule(`rm -rf "${fwd("repo", "build")}"`), false);
      assert.equal(delRule(`cd "${fwd("wt1")}" && rm -rf out`), false);
      assert.deepEqual(reasons(`Remove-Item -Recurse -Force -LiteralPath "${path.join(base, "repo", "build")}"`, false, "powershell"), []);
      assert.ok(reasons(`Remove-Item -Recurse -Force -LiteralPath "${path.join(base, "plain")}"`, false, "powershell").length);
      assert.equal(delRule(`rm -rf "${fwd("plain", "stuff")}"`), true); // не репозиторий и не временная папка
      assert.equal(delRule(`rm -rf "${fwd("wt1")}"`), true); // корень рабочей копии
      assert.equal(delRule(`rm -rf "${fwd("repo", ".git", "worktrees")}"`), true);
      assert.equal(delRule(`rm -rf "${fwd("repo", "linked")}"`), false); // junction внутри снимет предохранитель, цель не тронута
      assert.equal(delRule(`rm -rf "${fwd("repo", "linked", "j", "stuff")}"`), true); // путь через junction
      assert.equal(delRule(`rm -rf "${fwd("tmp")}"`), true); // сама временная папка, а не что-то внутри
      assert.equal(delRule(`rm -rf "${fwd("repo", "build")}" "${fwd("plain")}"`), true); // одна цель чужая — карточка
      assert.equal(delRule(`rm -rf "${fwd("repo", "build")}" > out.txt`), true); // запись в файл — не только удаление
    });

    ok("свои удаления: относительный путь свой только после cd на абсолютный путь в той же команде", () => {
      // оболочка помнит cd между вызовами: стартовая папка команды неизвестна
      assert.equal(delRule("rm -rf build"), true);
      assert.equal(delRule(`cd "${fwd("repo")}" && rm -rf build`), false);
      assert.equal(delRule(`cd "${fwd("repo")}" && rm -rf build/*`), false);
      assert.equal(delRule("cd build && rm -rf deep"), true);
      assert.equal(delRule(`(cd "${fwd("repo")}") && rm -rf build`), true); // cd в скобках папку не меняет
      // mkdir -p && cd в новую папку: удаление идёт только если cd удался
      assert.equal(delRule(`mkdir -p "${fwd("tmp", "fresh")}" && cd "${fwd("tmp", "fresh")}" && rm -rf y`), false);
      // cd в несуществующую папку через «;» не остановит команду: rm пойдёт в прежней папке
      assert.equal(delRule(`cd "${fwd("tmp", "nope")}"; rm -rf y`), true);
      assert.equal(delRule(`cd "${fwd("repo")}"; cd "${fwd("tmp", "nope")}"; rm -rf build`), false); // прежняя папка своя
    });

    ok("свои удаления: переменные из той же команды раскрываются, неизвестные и подстановки — карточка", () => {
      assert.equal(delRule(`T="${fwd("tmp", "job")}"; rm -rf "$T/out"`), false);
      assert.equal(delRule(`export T="${fwd("repo", "build")}" && rm -rf "$T"`), false);
      assert.equal(delRule('rm -rf "$SOMEWHERE/out"'), true);
      assert.equal(delRule(`rm -rf "$(cygpath -u "${path.join(base, "repo", "build")}")"`), false);
      assert.equal(delRule(`rm -rf "$(pwd)/build"`), true);
      assert.equal(delRule(`for d in a b; do rm -rf "${fwd("tmp")}/$d"; done`), true);
      assert.equal(delRule(`find "${fwd("tmp", "job")}" -name x -exec rm -rf {} +`), true);
      // текст в "$(…)" — команда, а не строка: удаление внутри неё не вырезается как инертное
      assert.equal(delRule(`echo "$(rm -rf ${path.join(os.homedir(), "x").replace(/\\/g, "/")})"`), true);
      assert.equal(delRule(`git commit -m "chore: rm -rf build"`), false);
    });

    ok("свои удаления: «удаление в папках моих проектов» добавляет любую рабочую копию git, но не корень, .git и не обычную папку", () => {
      assert.equal(delRule(`rm -rf "${fwd("other", "dist")}"`), true);
      assert.equal(delRule(`rm -rf "${fwd("other", "dist")}"`, true), false);
      assert.equal(delRule(`rm -rf "${fwd("other")}"`, true), true);
      assert.equal(delRule(`rm -rf "${fwd("other", ".git")}"`, true), true);
      assert.equal(delRule(`rm -rf "${fwd("plain", "stuff")}"`, true), true);
    });

    ok("разбор: git rm без -f, локальный rsync, .py в имени файла и systemctl cat — не жёсткий список; настоящие — да", () => {
      assert.deepEqual(reasons("git rm -r --cached build"), []);
      assert.ok(reasons("git rm -rf build").some((r) => r.includes("удаление")));
      assert.deepEqual(reasons("rsync -a src/ dst/"), []);
      assert.deepEqual(reasons("rsync -a C:/a/ D:/b/"), []);
      assert.ok(reasons("rsync -a src/ srv:/srv/app/").includes(SSH_RULE));
      assert.ok(reasons("scp a b:c").includes(SSH_RULE));
      assert.ok(!reasons("cat edge_chaos.py tools/deploy_edge.py").includes(DEPLOY_RULE));
      assert.ok(reasons("python tools/deploy_edge.py").includes(DEPLOY_RULE));
    });

    const agyDir = path.join(base, "agy");
    const facts = (over: Partial<PolicyFacts> = {}): PolicyFacts =>
      ({ kind: "worker", role: "work", mode: "auto", cwd: repo, normal: { ...NORMAL_DEFAULT }, planAuto: false, runGrants: true, ownerServer: false, grants: [], browser: () => ({ kind: "free" }), rememberSite: () => undefined, ...over }) as PolicyFacts;
    const bash = (command: string) => ({ name: "Bash", input: { command } });
    const srv = CATEGORIES.servers;

    ok("категория серверов: первая карточка с кнопкой на запуск, после клика и при доверии — без карточки со строкой в журнале", () => {
      assert.equal(srv.rule, SSH_RULE);
      const first = decide(bash("ssh srv 'systemctl restart nginx'"), facts());
      assert.equal(first.do, "card");
      assert.deepEqual(first.do === "card" && [first.grant, first.grantWhat], [[{ rule: SSH_RULE, tool: srv.tool }], srv.what]);
      const after = decide(bash("ssh srv 'systemctl restart caddy'"), facts({ grants: [{ rule: SSH_RULE, tool: srv.tool }] }));
      assert.equal(after.do === "answer" && after.result.behavior, "allow");
      assert.ok(after.do === "answer" && after.line?.label.startsWith(RUN_GRANT_LABEL) && after.line.grant === srv.tool);
      const trusted = decide(bash("ssh srv 'systemctl restart nginx'"), facts({ normal: { ...NORMAL_DEFAULT, servers: true } }));
      assert.ok(trusted.do === "answer" && trusted.line?.label.startsWith(TRUSTED_LABEL));
      // чтение сервера идёт без карточки и без разрешения
      const read = decide(bash("ssh srv 'systemctl cat nginx'"), facts());
      assert.equal(read.do === "answer" && read.result.behavior, "allow");
    });

    ok("категория серверов: план и чужое правило рядом (push, удаление, хранилище) кнопки не получают, доверие их не пропускает", () => {
      const normal = { ...NORMAL_DEFAULT, servers: true };
      const grants = [{ rule: SSH_RULE, tool: srv.tool }];
      const plan = decide(bash("ssh srv 'systemctl restart nginx'"), facts({ role: "plan", normal, grants }));
      assert.equal(plan.do === "card" && plan.grant, undefined);
      const push = decide(bash("git push origin main && ssh srv 'systemctl restart nginx'"), facts({ normal, grants }));
      assert.equal(push.do, "card");
      assert.equal(push.do === "card" && push.grant, undefined);
      const del = decide(bash(`ssh srv 'systemctl restart x' && rm -rf "${fwd("plain")}"`), facts({ normal, grants }));
      assert.equal(del.do, "card");
      const sub = decide({ name: "Read", input: { file_path: path.join(paths.data, "vault.json") } }, facts({ normal, grants }));
      assert.equal(sub.do, "card");
      // без правок вне проекта Jarvis (runGrants false) кнопки нет, но доверие владельца действует
      const noBtn = decide(bash("ssh srv 'systemctl restart nginx'"), facts({ runGrants: false }));
      assert.equal(noBtn.do === "card" && noBtn.grant, undefined);
    });

    ok("чтение: соседний worktree того же репозитория — без карточки, чужая папка — карточка режима", () => {
      const sib = decide({ name: "Read", input: { file_path: path.join(base, "wt1", "out", "b.txt") } }, facts());
      assert.equal(sib.do === "answer" && sib.result.behavior, "allow");
      const far = decide({ name: "Read", input: { file_path: path.join(base, "plain", "stuff", "c.txt") } }, facts());
      assert.equal(far.do, "card");
    });

    const neon = (over: Partial<PolicyFacts> = {}) =>
      facts({ engine: { classifier: false, guard: { words: [".agents", ".jarvis"], dirs: [agyDir], readable: [path.join(agyDir, "cli", "brain")] } }, ...over });
    const read = (p: string) => ({ name: "Read", input: { file_path: p } });

    ok("программа без своего слоя одобрения: вывод своих шагов читает сама, настройки — отказ без карточки", () => {
      const own = decide(read(path.join(agyDir, "cli", "brain", "s1", ".system_generated", "steps", "3", "output.txt")), neon());
      assert.equal(own.do === "answer" && own.result.behavior, "allow");
      const cfg = decide(read(path.join(agyDir, "config", "mcp.json")), neon());
      assert.deepEqual(cfg.do === "answer" && cfg.result, { behavior: "deny", message: GUARD_READ_DENY });
      // выход из своей папки шаблоном поиска — уже настройки
      const up = decide({ name: "Glob", input: { path: path.join(agyDir, "cli", "brain"), pattern: "../../**/*.json" } }, neon());
      assert.equal(up.do === "answer" && up.result.behavior, "deny");
      const write = decide({ name: "Write", input: { file_path: path.join(agyDir, "cli", "brain", "x.md"), content: "x" } }, neon());
      assert.equal(write.do, "card");
    });

    ok("программа без своего слоя одобрения: чтение вне проекта — карточка с кнопкой на запуск; секреты и папка Claude Code — без кнопки", () => {
      const cat = CATEGORIES.readOutside;
      const far = read(path.join(base, "plain", "stuff", "c.txt"));
      const first = decide(far, neon());
      assert.deepEqual(first.do === "card" && [first.rule, first.grant, first.grantWhat], [cat.rule, [{ rule: cat.rule, tool: cat.tool }], cat.what]);
      const after = decide(far, neon({ grants: [{ rule: cat.rule, tool: cat.tool }] }));
      assert.ok(after.do === "answer" && after.line?.grant === cat.tool);
      const env = decide(read(path.join(base, "plain", ".env")), neon({ grants: [{ rule: cat.rule, tool: cat.tool }] }));
      assert.equal(env.do === "card" && env.grant, undefined);
      const cc = decide(read(path.join(paths.claudeDir, "settings.json")), neon({ grants: [{ rule: cat.rule, tool: cat.tool }] }));
      assert.equal(cc.do === "card" && cc.grant, undefined);
      assert.equal(RULES[CARD_RULE.readOutside]?.reason, CARD_RULE.readOutside); // карточка видна в разборе журнала
    });

    ok("Обычный уровень: из файла — только известные ключи и true/false, остальное по умолчанию", () => {
      assert.deepEqual(cleanNormal({ servers: true, projectDeletes: "yes", extra: true }), { autoApprove: true, servers: true, projectDeletes: false });
      assert.deepEqual(cleanNormal(null), NORMAL_DEFAULT);
      assert.deepEqual(cleanNormal([true]), NORMAL_DEFAULT);
      assert.deepEqual(cleanNormal({ autoApprove: false }), { ...NORMAL_DEFAULT, autoApprove: false });
    });
  } finally {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    // сначала сама ссылка, потом стенд: уборка не должна идти за junction
    const j = path.join(base, "repo", "linked", "j");
    try {
      fs.unlinkSync(j);
    } catch {
      fs.rmdirSync(j);
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
}
