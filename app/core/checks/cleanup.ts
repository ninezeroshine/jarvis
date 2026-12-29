import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sweep } from "../cleanup.ts";
import { commandTemp, makeTemp, sweeping } from "../run-temp.ts";
import { deletionFuse } from "../policy.ts";
import { ok } from "./kit.ts";

export async function cleanup() {
  if (process.platform !== "win32") return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clean-"));
  const at = (name: string) => path.join(root, name);
  const places = { temp: at("Temp"), ledger: at("data"), copies: at("copies") };
  for (const dir of Object.values(places)) fs.mkdirSync(dir);
  const repo = at("repo");
  fs.mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=t@example.org", ...args], { cwd, windowsHide: true });
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(at("repo/.gitignore"), "node_modules/\r\ndist/\r\n.env\r\n.venv/\r\nout/\r\n");
  fs.writeFileSync(at("repo/uv.lock"), "");
  fs.mkdirSync(at("repo/app"));
  fs.writeFileSync(at("repo/app/package-lock.json"), "{}");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const kept = ["dirty", "untracked", "ignored", "results", "waiting", "ahead", "half", "fresh"];
  for (const name of ["clean", "squash", ...kept]) git(repo, "worktree", "add", "-q", "-b", name, at("copies/" + name));
  const commit = (name: string, ...files: string[]) => {
    for (const f of files) fs.writeFileSync(at("copies/" + name + "/" + f), name);
    git(at("copies/" + name), "add", ".");
    git(at("copies/" + name), "commit", "-qm", name);
  };
  for (const name of ["clean", "dirty", "untracked", "ignored", "results", "waiting"]) {
    commit(name, name + ".txt");
    git(repo, "merge", "-q", "--no-ff", "-m", "merge", name);
  }
  commit("ahead", "ahead.txt");
  // Одним коммитом: squash влит весь, у half второй файл в main не попал
  commit("squash", "s.txt");
  commit("half", "h1.txt", "h2.txt");
  git(repo, "checkout", "squash", "--", "s.txt");
  git(repo, "checkout", "half", "--", "h1.txt");
  git(repo, "commit", "-qm", "squash");
  // Копия на просмотр: без ветки, стоит на main
  git(repo, "worktree", "add", "-q", "--detach", at("copies/review"), "main");
  fs.mkdirSync(at("copies/squash/.venv/Lib/certifi"), { recursive: true });
  fs.writeFileSync(at("copies/squash/.venv/Lib/certifi/cacert.pem"), "package");
  fs.mkdirSync(at("copies/results/out"));
  fs.writeFileSync(at("copies/results/out/part.stl"), "mine");
  fs.appendFileSync(at("copies/dirty/.gitignore"), "change");
  fs.writeFileSync(at("copies/ignored/.env"), "mine");
  fs.writeFileSync(at("copies/untracked/new.txt"), "mine");
  fs.mkdirSync(at("live"));
  fs.writeFileSync(at("live/important"), "ok");
  fs.symlinkSync(at("live"), at("copies/clean/app/node_modules"), "junction");
  const temp = (id: string) => makeTemp(id, 1, places.temp, places.ledger)!;
  const done = temp("done"), waiting = temp("waiting"), busy = temp("busy"), foreign = temp("foreign");
  const scratch = path.join(temp("mixed"), "claude/s/123/scratchpad");
  const modules = path.join(scratch, "node_modules");
  fs.mkdirSync(modules, { recursive: true });
  fs.writeFileSync(path.join(scratch, "package-lock.json"), "{}");
  fs.writeFileSync(path.join(modules, ".package-lock.json"), "{}");
  fs.writeFileSync(path.join(scratch, "findings.md"), "only copy");
  fs.writeFileSync(path.join(scratch, "a.tsbuildinfo"), "cache");
  for (const f of ["render.png", "part.STL", "report.pdf", "part.py"]) fs.writeFileSync(path.join(scratch, f), "x");
  fs.chmodSync(path.join(scratch, "part.STL"), 0o444);
  // Клон во временной папке: его картинки и ссылки — часть чужой работы, а не рендеры
  const clone = path.join(scratch, "clone");
  git(root, "init", "-q", clone);
  fs.writeFileSync(path.join(clone, "logo.png"), "mine");
  fs.symlinkSync(at("live"), path.join(clone, "link"), "junction");
  const race = temp("race");
  fs.mkdirSync(path.join(race, "sub"));
  fs.renameSync(foreign, at("Temp/elsewhere"));
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, "mine.tsbuildinfo"), "mine");
  fs.symlinkSync(at("live"), path.join(done, "out"), "junction");
  const fuse = commandTemp.run(done, () => deletionFuse({ name: "PowerShell", input: { command: 'Remove-Item -Recurse "$env:TEMP\\out"' } }));
  assert.deepEqual(fuse, { targets: [path.join(done, "out")] });
  let asked = 0;
  const ended = Date.now();
  // /tmp у Git Bash — общая Temp, а не папка запуска: ссылки ищутся там, где удалит оболочка
  const slash = "/tmp/" + path.basename(root) + "/Temp/" + path.basename(done);
  assert.deepEqual(commandTemp.run(waiting, () => deletionFuse({ name: "Bash", input: { command: `rm -rf ${slash}` } })), { targets: [done] });
  const guard = {
    enabled: () => true, known: (r: string) => r === repo,
    // Запуски кончились сейчас, в сам момент проверки
    finished: (id: string, _: number, before: number) => {
      // Третий вопрос о race — уже после осмотра дерева, прямо перед удалением: в этот миг появляется ссылка на живое
      if (id === "race" && ++asked === 3) fs.symlinkSync(at("live"), path.join(race, "sub/late"), "junction");
      return id !== "waiting" && before > ended;
    }, busy: (dir: string) => dir === at("copies/waiting"),
  };
  const old = process.cwd();
  process.chdir(busy);
  const { rows, savedBytes } = await sweep(guard, false, places, Date.now() + 3 * 86400_000).finally(() => process.chdir(old));
  const result = JSON.stringify(rows);
  const held = fs.existsSync(busy);
  const early = fs.existsSync(path.join(scratch, "render.png")) && fs.existsSync(path.join(scratch, "part.STL"));
  await sweep(guard, false, { ...places, copies: at("none") }, Date.now() + 15 * 86400_000);
  ok("уборка снимает ссылки обеих папок, цель остаётся", () => {
    assert(!fs.existsSync(done) && !fs.existsSync(at("copies/clean")), result);
    assert.equal(asked >= 3, true);
    assert.equal(fs.readFileSync(at("live/important"), "utf8"), "ok");
    git(repo, "rev-parse", "--verify", "refs/heads/clean");
  });
  ok("копия, влитая одним коммитом, и копия на просмотр уходят вместе с зависимостями", () => {
    assert(!fs.existsSync(at("copies/squash")) && !fs.existsSync(at("copies/review")), result);
  });
  ok("невлитое, влитое частично, начатое без коммитов, правки, личное и результаты остаются", () => {
    for (const name of kept) assert(fs.existsSync(at("copies/" + name + "/.git")), result);
    assert(fs.existsSync(waiting), result);
  });
  ok("квитанция прежней папки не даёт прав на чужое в Temp", () => assert.equal(fs.readFileSync(path.join(foreign, "mine.tsbuildinfo"), "utf8"), "mine"));
  ok("в scratchpad уходит только восстановимое, размер оставшегося попадает в итог", () => {
    assert.equal(fs.readFileSync(path.join(scratch, "findings.md"), "utf8"), "only copy");
    assert(!fs.existsSync(modules) && !fs.existsSync(path.join(scratch, "a.tsbuildinfo")), result);
    assert(savedBytes >= 11);
  });
  ok("рендеры и модели уходят через неделю, код, документы и клон целиком остаются", () => {
    assert(early, "производное ушло раньше недели");
    for (const f of ["render.png", "part.STL"]) assert(!fs.existsSync(path.join(scratch, f)), f);
    for (const f of ["findings.md", "report.pdf", "part.py", "clone/logo.png", "clone/link/important", "clone/.git/HEAD"]) assert(fs.existsSync(path.join(scratch, f)), f);
  });
  ok("продолженный запуск получает свою прежнюю папку, а во время её удаления — новую", () => {
    assert.equal(temp("waiting"), waiting);
    const receipt = path.join(places.ledger, "jv-mixed");
    assert(JSON.parse(fs.readFileSync(receipt, "utf8")).left.files > 0);
    temp("mixed");
    assert(!JSON.parse(fs.readFileSync(receipt, "utf8")).left, "продолженный запуск снова разбирается");
    sweeping.add(path.basename(waiting));
    const other = temp("waiting");
    sweeping.clear();
    assert(other && other !== waiting && fs.existsSync(other));
  });
  ok("папку держит процесс", () => assert(held && rows.some(r => r.name === path.basename(busy) && r.state === "busy"), result));
}
