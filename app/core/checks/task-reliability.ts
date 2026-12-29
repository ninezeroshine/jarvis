// Проверки на синтетических файлах и событиях реального диспетчера. Никаких внешних программ.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { Control } from "../control.ts";
import { hookCalls } from "../engines/codex/translate.ts";
import { deletionTargetsOf, ownerOnly, readTargetsOf } from "../commands.ts";
import { claude } from "../engines/claude.ts";
import type { Engine } from "../engines/types.ts";
import { WriteGuard } from "../claim.ts";
import { placeKey } from "../paths.ts";
import { endTurn, fakeSettings, init, multiSdk, ok, picks, workSpare, reply, say, tick } from "./kit.ts";

export async function taskReliability() {
  const lab = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-e2e-")));
  const ctrls: Control[] = [];
  try {

    const root = path.join(lab, "app");
    const file = path.join(root, "export.ts");
    fs.mkdirSync(root);
    fs.writeFileSync(file, "v1");
    const link = path.join(lab, "alias");
    fs.symlinkSync(root, link, "junction");
    const booth = async () => {
      const first = multiSdk(), next = multiSdk();
      const alt: Engine = {
        id: "cx", title: "Test", account: "Mock", guardPct: 90, limits: async () => [],
        traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: false, projectRules: false },
        resolve: m => m === "mid" ? m : null, tierOf: () => "mid", tierModel: t => t === "mid" ? "mid" : null,
        models: async () => [{ id: "mid", title: "mid", hint: "", efforts: [] }], efforts: () => [], available: async () => ({ ok: true }), query: next.q,
      };
      const settings = fakeSettings({ roles: picks({ lead: { model: "tier:mid" }, ...workSpare(["cx/tier:mid"]) }), engines: { cx: { on: true } }, autoChainLimit: 10 });
      const ctl = new Control({ emit: () => {}, projects: () => [{ id: "doc:demo", name: "Demo", kind: "documents", status: "active", path: root }] as any[],
        liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => {}, settings: () => settings,
        query: first.q, engines: [claude({ query: first.q }), alt], persist: false, reportGapMs: 0,
        outboxFile: path.join(lab, "outbox.json"),
        engineLimits: () => [{ engine: "cx", title: "Test", account: "Mock", name: "CX", guardPct: 90,
          probe: { running: false, lastError: null, lastAt: null },
          groups: [{ group: "CX", models: ["cx/mid"], windows: [{ window: "5h", pct: 92, resetsAt: Date.now() + 3600000, at: Date.now(), label: "5h", ms: null, fresh: true, history: [] }] }] }],
      });
      ctrls.push(ctl);
      await ctl.models();
      return { ctl, first };
    };
    const { ctl, first } = await booth();
    const lead = ctl.sendJarvis("Check export");
    await tick();
    const senior = first.sessions.at(-1)!;
    init(senior, "lead");
    const start = (task: string, writeFiles: string[]) => ctl.dispatchRun(lead, { project: "Demo", role: "work", task, writeFiles }, false);
    assert(start("EXPORT", ["export.ts"]).ok);
    const worker = [...ctl.runs.values()].find(r => r.kind === "worker")!;
    const agent = first.sessions.at(-1)!;
    init(agent, "worker");
    assert(start("Independent", ["docs.md"]).ok);
    const second = [...ctl.runs.values()].at(-1)!;
    const conflict = start("Conflict", ["export.ts"]);
    assert(conflict.ok);
    const blocked = [...ctl.runs.values()].at(-1)!;
    await tick();
    ok("Ожидание своего исполнителя: ведущему и в ленте назван общий файл, а не чужой ведущий", () => {
      assert.match(conflict.text, new RegExp(`ждёт: общий файл export\\.ts правит исполнитель Джарвиса — #/r/${worker.id}`));
      assert.doesNotMatch(conflict.text, /разных ведущих/);
      const line = blocked.items.flatMap(x => x.k === "note" && x.text.startsWith("Не стартует сам") ? [x.text] : []);
      assert.equal(line.length, 1);
      assert.match(line[0]!, /общий файл export\.ts/);
      assert.doesNotMatch(line[0]!, /помощника закроют/);
    });
    ok("J6. Параллельны независимые файлы, пересечение одного ведущего попадает в очередь. Ссылки и новые файлы нормализованы", () => {
      assert.equal(second.status, "working");
      assert.equal(blocked.status, "queued");
      assert.equal(placeKey(path.join(link, "src", "new.ts")), placeKey(path.join(root, "src", "new.ts")));
      assert.notEqual(placeKey(root), placeKey(root + "2"));
    });
    const guard = new WriteGuard();
    const target = { file_path: file };
    ok("J6. Конфликт чужой правки, ручное изменение, повторная сверка и освобождение без потери текста", () => {
      assert.equal(guard.check(worker, "a", "Read", target), null);
      guard.finished(worker, "a", true);
      assert.equal(guard.check(worker, "b", "Edit", target), null);
      assert.match(guard.check(second, "c", "Write", { file_path: path.join(link, "export.ts") })!, /Пересечение/);
      assert.equal(guard.check(second, "d", "Bash", { command: "npm run fix" }), null);
      assert.equal(guard.check(second, "e", "Read", target), null);
      guard.finished(second, "e", true);
      fs.writeFileSync(file, "owner-change");
      assert.match(guard.check(worker, "b", "Edit", target, true)!, /изменился/);
      guard.release(worker);
      assert.match(guard.check(second, "f", "Write", target)!, /изменился/);
      assert.equal(fs.readFileSync(file, "utf8"), "owner-change");
      assert.equal(guard.check(second, "g", "Read", target), null);
      guard.finished(second, "g", true);
      assert.equal(guard.check(second, "h", "Edit", target), null);
      guard.finished(second, "h", true);
      assert.equal(guard.check(worker, "i", "PowerShell", { command: "Get-Content -Raw export.ts" }), null);
      guard.finished(worker, "i", true);
      assert.equal(guard.check(second, "j#1", "Write", target), null);
      fs.writeFileSync(file, "other writer");
      guard.finished(second, "j", true);
      assert.match(guard.check(worker, "k", "Write", target)!, /изменился/);
      guard.begin(worker);
      fs.writeFileSync(file, "owner-change");
      assert.match(guard.check(worker, "l", "Edit", target)!, /изменился/);
    });
    // Случай 18.12: исполнители одного ведущего в своих рабочих копиях вне папки проекта и на разных файлах общей папки
    const copies = ["dh-a", "dh-b"].map(n => path.join(lab, "worktrees", n));
    const card = (n: number) => ({ file_path: path.join(copies[n]!, "card.md") });
    for (const dir of copies) fs.mkdirSync(dir, { recursive: true });
    for (const n of [0, 1]) fs.writeFileSync(card(n).file_path, "v1");
    ok("J6. Команда оболочки папку не держит: рабочие копии вне проекта, чтения и сборки идут рядом с записью соседа. Один файл у двоих и правка после чужой записи без перечитывания отклоняются", () => {
      const side = new WriteGuard();
      const sh = (r: typeof worker, command: string, name = "Bash") => side.check(r, "sh", name, { command });
      // Сосед на середине: правит файл проекта и файл своей рабочей копии, там же идёт его сборка
      assert.equal(side.check(worker, "w1", "Edit", target), null);
      assert.equal(side.check(worker, "w2", "Edit", card(0)), null);
      assert.equal(sh(worker, `cd "${copies[0]}" && npm run build`), null);
      // Второй исполнитель: своя рабочая копия, команды в общей папке и чтения
      for (const c of [`cd "${copies[1]}" && npm run build`, `git -C "${copies[1]}" commit -m card`, `git worktree add "${copies[1]}-2"`, "pnpm stack:versions", "node scripts/bencho-pull.ts", "npm run fix",
        "ls", `ls "${copies[0]}"`, "grep -rn export .", "rg export", "pnpm --version", "gh api repos/o/r/pulls", "git show HEAD", "git log -3", "git diff"])
        assert.equal(sh(second, c), null, c);
      for (const c of ["Get-ChildItem", `Get-ChildItem "${copies[0]}"`, "Select-String -Pattern export -Path export.ts", "node --version"]) assert.equal(sh(second, c, "PowerShell"), null, c);
      assert.equal(side.check(second, "s1", "Edit", card(1)), null);
      assert.equal(side.check(second, "s2", "Write", { file_path: path.join(root, "notes.md") }), null);
      // Настоящее пересечение: тот же файл проекта и тот же файл чужой рабочей копии
      assert.match(side.check(second, "s3", "Edit", target)!, /Пересечение правок: export\.ts/);
      assert.match(side.check(second, "s4", "Write", card(0))!, /Пересечение правок: card\.md/);
      // Сосед закончил правку, файл свободен. Его команда переписала файл после чужого чтения: запись без перечитывания не проходит
      side.finished(worker, "w2", true);
      assert.equal(side.check(second, "s5", "Read", card(0)), null);
      side.finished(second, "s5", true);
      assert.equal(sh(worker, "npm run fix"), null);
      fs.writeFileSync(card(0).file_path, "formatted");
      side.finished(worker, "sh", true);
      assert.match(side.check(second, "s6", "Edit", card(0))!, /изменился/);
      assert.equal(side.check(second, "s7", "Read", card(0)), null);
      side.finished(second, "s7", true);
      assert.equal(side.check(second, "s8", "Edit", card(0)), null);
    });
    ok("J6. Двойные кавычки Bash сохраняют пути Windows. Политика по-прежнему видит удаление и публикацию", () => {
      const dir = path.join(lab, "app");
      assert.deepEqual(readTargetsOf(`cat "${file}"; cd "${dir}"; cat sibling`, "bash"), [file, path.join(dir, "sibling")]);
      assert.deepEqual(readTargetsOf('cat "a\\\\b" "x\\"y" "li\\\nne"', "bash", lab),
        ["a\\b", 'x"y', "line"].map(f => path.resolve(lab, f)));
      const remove = `cd "${dir}" && rm -rf child`;
      assert.deepEqual(deletionTargetsOf(remove, "bash", () => true)?.targets, [path.join(dir, "child")]);
      assert.match(ownerOnly(remove, "bash")!, /удаление/);
      assert.match(ownerOnly(`cat "${file}" && git push`, "bash")!, /публикация/);
    });
    ok("J6. Отказ карточки, ошибка, скрытый вывод и пропущенная ветка не снимают конфликт", () => {
      const side = new WriteGuard();
      side.begin(worker);
      fs.writeFileSync(file, "another version");
      const stale = () => assert.match(side.check(worker, "write", "Write", target, true)!, /изменился/);
      for (const command of ["cat export.ts > copy", "cat export.ts | wc -l", "$c = (gc export.ts -Raw)",
        "$c = gc export.ts", "echo ok || gc export.ts", "false && cat export.ts; echo ok", "gc export.ts | Select-Object -First 1 > out"]) {
        side.check(worker, "hidden", "PowerShell", { command });
        side.finished(worker, "hidden", true);
        stale();
      }
      for (const command of ["npm run check && cat export.ts", "gc export.ts"]) {
        side.check(worker, "fail", "PowerShell", { command });
        stale();
        side.finished(worker, "fail", false);
        side.finished(worker, "fail", true);
        stale();
      }
      side.check(worker, "seen", "PowerShell", { command: "gc export.ts" });
      stale();
      side.finished(worker, "seen", true);
      assert.equal(side.check(worker, "write", "Write", target, true), null);
    });
    ok("J6. Codex после чужой правки получает отказ до повторного составного чтения. Сама команда версию задним числом не меняет", () => {
      const side = new WriteGuard();
      const file = card(0).file_path;
      const command = `cd '${copies[0]}'; Get-Content -Encoding UTF8 -TotalCount 3 card.md | Select-Object -First 1; git status`;
      const call = (tool_name: string, command: string, policyOnly = false) => {
        const ask = hookCalls({ tool_name, tool_input: { command } }, worker.cwd, [])![0]!;
        return side.check(worker, "cx", ask.name, ask.input, policyOnly);
      };
      const edit = () => call("apply_patch", `*** Begin Patch\n*** Update File: ${file}\n@@\n-v1\n+v2\n*** End Patch`);
      assert.equal(call("exec_command", command), null);
      side.finished(worker, "cx", true);
      fs.writeFileSync(file, "external change");
      assert.match(edit()!, /изменился.*Get-Content/);
      call("exec_command", command, true);
      call("exec_command", `gc '${copies[0]}/*.md'; gc $file`);
      assert.match(edit()!, /изменился/);
      assert.equal(call("exec_command", command), null);
      side.finished(worker, "cx", true);
      assert.equal(edit(), null);
      side.finished(worker, "cx", true);
      side.release(worker);
      call("exec_command", `${command}; Set-Content card.md next`);
      fs.writeFileSync(file, "next");
      side.finished(worker, "cx", true);
      assert.match(edit()!, /изменился/);
    });
    // У Codex синтетический PostToolUse приходит раньше результата и при ошибке тоже.
    const hooks = agent.options.hooks;
    const invoke = (event: string, id: string, name: string, input: object) => hooks[event][0].hooks[0]({
      hook_event_name: event, tool_name: name, tool_use_id: id, tool_input: input,
    }, id, { signal: new AbortController().signal });
    const shellResult = async (id: string, failed: boolean) => {
      const input = { command: "Get-Content -Encoding utf8 export.ts" };
      await invoke("PreToolUse", id, "PowerShell", input);
      await invoke("PostToolUse", id, "PowerShell", input);
      agent.push({ type: "user", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: id, is_error: failed, exitCode: failed ? 1 : 0, content: failed ? "failed" : "another version" },
      ] } });
      await tick();
    };
    await shellResult("bad-shell", true);
    const denied = await invoke("PreToolUse", "stale", "Write", target);
    await shellResult("good-shell", false);
    const allowed = await invoke("PreToolUse", "fresh", "Write", target);
    ok("J6. Run сверяет исход команды по tool_result и не принимает PostToolUse за успех", () => {
      assert.match(denied.hookSpecificOutput.permissionDecisionReason, /изменился/);
      assert.notEqual(allowed.hookSpecificOutput?.permissionDecision, "deny");
    });
    await invoke("PostToolUse", "fresh", "Write", target);
    ctl.stopRun(second.id);
    ctl.stopRun(blocked.id);
    ctl.sendRun(worker.id, "OWNER_CORRECTION Preserve the existing export API");
    await tick();
    const command = (id: string, failed: boolean) => {
      reply(agent, { type: "tool_use", id, name: "PowerShell", input: { command: "npm run check" } });
      agent.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: failed, content: "synthetic" }] } });
    };
    command("check1", true);
    reply(agent, say("Tests still fail. The requested fix is incomplete."));
    await endTurn(agent);
    agent.push({ crash: "idle closure" });
    await tick();
    ok("J4. Конец хода и падение простаивающего транспорта не превращают провал теста в успех", () => {
      assert.equal(worker.view().outcome?.state, "failed");
      assert.equal(worker.view().outcome?.evidence[0]?.tool, "check1");
      assert.throws(() => ctl.acceptResult(worker.id, worker.view().outcome!.id));
      const card = lead.items.findLast(it => it.k === "delegation" && it.runId === worker.id);
      assert(card?.k === "delegation" && card.outcome?.state === "failed");
    });
  } finally {
    for (const c of ctrls) for (const r of c.runs.values()) r.stop();
    fs.rmSync(lab, { recursive: true, force: true });
  }
}
