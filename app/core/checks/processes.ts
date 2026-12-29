// Процессы и память запусков: чужое не снимаем, своё после падения ядра убираем, при нехватке памяти старт и тяжёлые
// команды ждут. Память, снимки процессов и kill подменены. Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { GB, Machine, type RawProc } from "../machine.ts";
import { RESERVE_MS, Resources } from "../resources.ts";
import { emptyServices, fakeSettings, multiSdk, ok, tick } from "./kit.ts";

const P = (pid: number, ppid: number, name: string, gbs: number, born: number): RawProc => ({ pid, ppid, name, bytes: gbs * GB, born, cmd: name });

export async function processes() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-procs-"));
  let now = 50_000_000;
  let procs: RawProc[] = [];
  /** Список процессов сейчас не получить. */
  let blind = false;
  const mem = { free: 40 * GB, total: 64 * GB };
  const machine = () => new Machine({ mem: () => mem, now: () => now, procs: async () => { if (blind) throw new Error("нет списка"); return procs; }, cpus: () => [{ model: "x", speed: 1, times: { user: 0, nice: 0, sys: 0, idle: 1e9, irq: 0 } }] });
  const info = { cwd: path.join(tmp, "Orion"), role: "work" as const, browser: false, worker: true };
  try {
    // ---------- чьи процессы снимаем ----------
    const killed: number[][] = [];
    const file = path.join(tmp, "resources.json");
    const make = () => new Resources({ machine: machine(), now: () => now, kill: async (p) => void killed.push([...p].sort()), self: [50], file });
    const a = make();
    a.spawned("A", 100, info);
    procs = [P(100, 1, "claude.exe", 0.3, now), P(101, 100, "node.exe", 1, now + 100), P(102, 100, "node.exe", 1, now + 200), P(900, 1, "chrome.exe", 1, now - 5000)];
    await a.tick(6);
    // Ядро упало: корень умер, 101 жив, номер 102 достался программе владельца, 105 ядро не видело
    now += 60_000;
    procs = [P(101, 1, "node.exe", 1, now - 60_000 + 100), P(102, 1, "notepad.exe", 0.01, now), P(105, 100, "node.exe", 1, now - 30_000), P(900, 1, "chrome.exe", 1, now - 65_000)];
    await make().tick(6);
    const afterCrash = killed.splice(0);
    // Корень умер сразу после старта, его номер через минуту занял процесс владельца
    now += 30_000;
    const b = make();
    b.spawned("B", 600, info);
    b.exited("B", 600);
    now += 60_000;
    procs = [P(600, 1, "notepad.exe", 0.1, now - 1000), P(601, 600, "child.exe", 0.1, now - 500)];
    await b.sweep("B");
    const reused = killed.splice(0);
    // Обычная остановка: своё дерево снято целиком
    now += 30_000;
    b.spawned("C", 700, info);
    procs = [P(700, 1, "claude.exe", 0.3, now), P(701, 700, "node.exe", 1, now + 10), P(900, 1, "chrome.exe", 1, now - 5000)];
    await b.tick(6);
    b.stopping("C");
    b.exited("C", 700);
    procs = procs.filter((p) => p.pid !== 700);
    await b.sweep("C");
    ok("процессы упавшего ядра убраны; номер, доставшийся другой программе, и чужие процессы не тронуты", () => {
      assert.deepEqual(afterCrash, [[101]]);
      assert.deepEqual(reused, []);
      assert.deepEqual(killed, [[701]]);
    });

    /** Запуск поднял сервер (второй номер) через оболочку, которая вышла, и сборку (третий) — и сам закончил работу. */
    const ended = async (id: string, root: number, stop: boolean, seen = true) => {
      killed.length = 0;
      now += 30_000;
      b.spawned(id, root, info);
      const [shell, server, build] = [P(root + 1, root, "bash.exe", 0.01, now + 10), P(root + 2, root + 1, "node.exe", 0.5, now + 20), P(root + 3, root, "node.exe", 1, now + 30)];
      procs = [P(root, 1, "claude.exe", 0.3, now), shell, server, build];
      await b.tick(6);
      now += 30_000;
      procs = procs.filter((p) => p !== shell);
      await b.tick(6);
      if (stop) b.stopping(id);
      await tick();
      b.exited(id, root);
      procs = procs.filter((p) => p.pid !== root);
      const list = procs;
      if (!seen) blind = true;
      await b.sweep(id);
      const at = [...killed];
      blind = false;
      procs = list;
      now += 30_000;
      await b.tick(6);
      return [at, [...killed]];
    };
    const [done, stopped, late] = [await ended("D", 1100, false), await ended("E", 1200, true), await ended("F", 1300, true, false)];
    ok("работа кончилась — отпущенный исполнителем сервер остаётся владельцу; остановка гасит и его; список процессов не получен — хвосты снимет следующий замер", () => {
      assert.deepEqual(done[0], [[1103]]);
      assert.deepEqual(stopped[0], [[1202, 1203]]);
      assert.deepEqual(late, [[], [[1302, 1303]]]);
    });

    // ---------- память ----------
    fs.mkdirSync(info.cwd);
    const res = new Resources({ machine: machine(), now: () => now, kill: async () => undefined, self: [], file: path.join(tmp, "core.json") });
    const { sessions, q } = multiSdk();
    const notices: any[] = [];
    mem.free = 30 * GB;
    procs = [];
    const c = new Control({
      emit: () => undefined, projects: () => [{ id: "doc:orion", name: "Orion", path: info.cwd, kind: "documents", status: "active" }] as any[], ...emptyServices,
      settings: () => fakeSettings({ memFloorGb: 6 }), onNotice: (n: any) => void notices.push(n), machine: machine(), resources: res, query: q, persist: false, reportGapMs: 0, agentDir: path.join(tmp, "agent"),
    } as any);
    const ws = Array.from({ length: 12 }, (_, i) => c.startWorker({ projectId: "doc:orion", task: `Тяжёлая сборка ${i + 1}`, model: "claude-haiku-5-5", mode: "default", role: "work" }));
    await tick();
    const count = () => ws.filter((w) => w.status === "working").length;
    const first = count();
    const why = c.list().find((v) => v.status === "queued")?.queuedWhy ?? "";
    now += RESERVE_MS;
    await c.machineTick();
    await tick();
    ok("памяти мало — исполнители стартуют волнами, ждущий говорит почему; память освободилась — стартуют остальные", () => {
      assert.ok(first > 0 && first < ws.length, String(first));
      assert.match(why, /^ждёт: мало памяти/);
      assert.equal(count(), ws.length);
    });
    for (const w of ws.slice(1)) c.stopRun(w.id);
    const w = ws[0]!;
    now += RESERVE_MS;
    res.spawned(w.id, 1000, info);
    procs = [P(1000, 1, "claude.exe", 0.3, now), P(1001, 1000, "whisper.exe", 5, now + 10)];
    mem.free = 2 * GB;
    for (let i = 0; i < 2; i++) {
      now += 30_000;
      await c.machineTick();
    }
    const s = sessions.find((x) => x.prompts[0]?.includes("Тяжёлая сборка 1"))!;
    const pre = (command: string, signal: AbortSignal) => s.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }, "t", { signal });
    const ac = new AbortController();
    const stopOwn = await pre("taskkill /F /PID 1001", ac.signal);
    const heavy = pre("python cad.py", ac.signal);
    await tick();
    const doing = c.runs.get(w.id)!.doing;
    ac.abort();
    const denied = (await heavy).hookSpecificOutput.permissionDecision;
    ok("память кончается — владелец видит тревогу, тяжёлая команда самого тяжёлого исполнителя ждёт, а снятие процессов проходит сразу", () => {
      assert.ok(notices.some((n) => n.action === "pause-heavy"));
      assert.deepEqual(stopOwn, {});
      assert.match(doing ?? "", /^ждёт памяти/);
      assert.equal(denied, "deny");
    });
    // Кнопка «Приостановить самых тяжёлых», потом память вернулась
    const light = c.startWorker({ projectId: "doc:orion", task: "Лёгкая работа", model: "claude-haiku-5-5", mode: "default", role: "work" });
    c.startAnyway(light.id);
    await tick();
    res.spawned(light.id, 1500, info);
    procs = [...procs, P(1500, 1, "claude.exe", 0.4, now)];
    now += 30_000;
    await c.machineTick();
    const { paused } = c.pauseHeavy("owner");
    await tick();
    const told = s.prompts.filter((p) => /^Пауза от ядра Jarvis/.test(p)).length;
    const again = await pre("npm run build", new AbortController().signal);
    const agent = await s.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { prompt: "Собери ещё", description: "x" } }, "a", { signal: new AbortController().signal });
    const other = sessions.find((x) => x.prompts[0]?.includes("Лёгкая работа"))!;
    mem.free = 40 * GB;
    now += 30_000;
    await c.machineTick();
    const free = await pre("npm run build", new AbortController().signal);
    ok("«Приостановить самых тяжёлых»: пауза только у тяжёлого — просьба сохранить работу дошла, команды и новые агенты ему закрыты; память вернулась — команды снова идут", () => {
      assert.equal(paused.length, 1);
      assert.equal(told, 1);
      for (const x of [again, agent]) assert.equal(x.hookSpecificOutput?.permissionDecision, "deny");
      assert.equal(other.prompts.some((p) => /Пауза от ядра/.test(p)), false);
      assert.notEqual(free.hookSpecificOutput?.permissionDecision, "deny");
    });
    // Сбой замера: система ответила нулём свободной памяти
    mem.free = 0;
    notices.length = 0;
    for (let i = 0; i < 3; i++) {
      now += 11 * 60_000;
      await c.machineTick();
    }
    const blindStart = c.startWorker({ projectId: "doc:orion", task: "Старт без замера", model: "claude-haiku-5-5", mode: "default", role: "work" });
    await tick();
    ok("замер памяти не удался — ни ложной тревоги, ни вечного ожидания старта", () => {
      assert.equal(notices.some((n) => n.action === "pause-heavy"), false);
      assert.equal(blindStart.status, "working");
    });
    for (const r of c.runs.values()) r.stop();
    await tick();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
