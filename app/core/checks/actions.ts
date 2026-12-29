// Команды проекта (core/actions/): откуда берутся, что видно до нажатия, отпечаток виденного, нехватка памяти, вывод и
// маскировка, остановка, оставленные программы, перезапуск ядра. Процессы и учёт ресурсов подменены: ничего не запускается.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { Actions, actionEnv, type ActionRun, type ActionsDeps } from "../actions/index.ts";
import { OUTPUT_MAX, OutputLog } from "../actions/output.ts";
import { failCode } from "../errors.ts";
import { GB, Machine, type RawProc } from "../machine.ts";
import { setVaultSecrets } from "../redact.ts";
import { Resources } from "../resources.ts";
import { ok, until } from "./kit.ts";

const refused = (code: number, words: RegExp) => (e: unknown) => failCode(e) === code && words.test((e as Error).message);

class FakeChild extends EventEmitter {
  pid: number | undefined = 4242;
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  kill() {
    this.killed = true;
    return true;
  }
  exit(code: number | null) {
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code);
    setImmediate(() => this.emit("close", code));
  }
}

export async function actions() {
  console.log("Команды проекта:");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-act-"));
  const root = path.join(tmp, "Proj");
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  const pkg = (scripts: Record<string, string>) => fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "p", dependencies: { a: "1" }, scripts }));
  pkg({ dev: "vite --port 5173", check: "npm run types && node check.js", types: "tsc --noEmit", build: "vite build", predev: "node prepare.js", release: "npm publish" });

  ok("вывод: ключ хранилища скрыт и разрезанный порциями; потолок объёма держится, об отброшенном известно", () => {
    const secret = "FAKE-vault-value-0123456789";
    setVaultSecrets([secret]);
    try {
      const log = new OutputLog();
      log.push("out", Buffer.from(`ключ ${secret.slice(0, 9)}`));
      log.push("out", Buffer.from(`${secret.slice(9)}\n`));
      assert.ok(!log.text().includes(secret) && log.text().includes("[ключ]"), log.text());
    } finally {
      setVaultSecrets([]);
    }
    const long = new OutputLog();
    for (let i = 0; i < 5000; i++) long.push("out", Buffer.from(`${"строка ".repeat(12)}${i}\n`));
    assert.ok(long.text().length <= OUTPUT_MAX * 1.05 && long.dropped > 0);
    assert.match(long.text(), /4999\n?$/);
  });

  ok("вывод: незаконченная строка держит последнее слово — начало ключа не видно; многострочный ключ ждёт конца; разрез длинной строки его не рвёт", () => {
    const secret = "FAKE-vault-value-0123456789", pem = "FAKE-BEGIN key block\nline-one-of-key\nline-two-of-key";
    setVaultSecrets([secret, pem]);
    try {
      const log = new OutputLog();
      log.push("out", Buffer.from(`готово 45% ключ ${secret.slice(0, 14)}`));
      assert.equal(log.text(), "готово 45% ключ …");
      log.push("err", Buffer.from("TOKEN=abcd"));
      assert.ok(!log.text().includes("abcd"), log.text());
      log.push("out", Buffer.from(`${secret.slice(14)}\n`));
      assert.match(log.text(), /^готово 45% ключ \[ключ\]/);
      const many = new OutputLog();
      many.push("out", Buffer.from("до\nFAKE-BEGIN key block\nline-one-of-key\n"));
      assert.equal(many.text(), "до\n\n…");
      many.push("out", Buffer.from("line-two-of-key\nпосле\n"));
      assert.equal(many.text(), "до\n[ключ]\nпосле");
      const long = new OutputLog();
      long.push("out", Buffer.from(`${"x ".repeat(33_000)}${secret.slice(0, 14)}`));
      long.push("out", Buffer.from(`${secret.slice(14)} хвост\n`));
      assert.match(long.text().split("\n")[1]!, /^\[ключ\] хвост$/);
    } finally {
      setVaultSecrets([]);
    }
  });

  ok("вывод: ключ в пути адреса не уходит ни в ссылку, ни в файл исходов — остаётся сам сервер", () => {
    const log = new OutputLog();
    log.push("out", Buffer.from("open http://localhost:8888/lab/sk-ant-FAKE0123456789abcdef\nhttp://localhost:5173/app\n"));
    assert.deepEqual(log.urls, ["http://localhost:8888/", "http://localhost:5173/app"]);
  });


  ok("окружение: папки программ проходят, ключи, JARVIS_* и CLAUDE* — нет", () => {
    const env = actionEnv({ PATH: "p", PNPM_HOME: "pn", ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", GITHUB_TOKEN: "k", JARVIS_PORT: "1", CLAUDE_CONFIG_DIR: "c", CLAUDECODE: "1" });
    assert.deepEqual([env.PATH, env.PNPM_HOME, env.BROWSER], ["p", "pn", "none"]);
    assert.deepEqual(Object.keys(env).filter((k) => /KEY|TOKEN|JARVIS|CLAUDE/.test(k)), []);
  });

  // ---------- запуск ----------

  const spawned: { line: string; cwd: string; env: NodeJS.ProcessEnv; child: FakeChild }[] = [];
  const res = { short: false, remains: [] as string[] | null, cut: [] as string[] | null, log: [] as string[], fates: new Map<string, string[] | "unknown">(), taken: null as { port: number; who: string } | null, asked: [] as number[] };
  const file = path.join(tmp, "data", "actions.json");
  const notices: string[] = [];
  let last: ActionRun[] = [];
  let now = 1_000_000;
  const make = (over: Partial<ActionsDeps> = {}) =>
    new Actions({
      resources: {
        reserve: () => void res.log.push("reserve"), spawned: (_r, pid, i) => void res.log.push(`spawned ${pid} ${i.command} ${i.worker}`), save: () => void res.log.push("save"),
        remains: async () => res.remains, cut: async () => (res.log.push("cut"), res.cut), usage: () => null, recover: async () => res.fates,
        startShort: () => (res.short ? { free: 2 * GB, total: 32 * GB, reserved: 0 } : null), cpuShort: () => null,
      } as ActionsDeps["resources"],
      projects: () => [{ id: "p", name: "Proj", path: root, kind: "documents" }, { id: "ext", name: "Ext", path: root, kind: "external" }],
      memFloorGb: () => 6, file, changed: (r) => void (last = r), notice: (n) => void notices.push(n.title), now: () => now,
      taken: async (ports) => ((res.asked = ports), res.taken && ports.includes(res.taken.port) ? res.taken : null),
      spawn: (line, o) => {
        const child = new FakeChild();
        spawned.push({ line, cwd: String(o.cwd), env: o.env!, child });
        return child as never;
      },
      ...over,
    });
  const realLog = console.log;
  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    console.log = (...a: unknown[]) => (String(a[0]).startsWith("[actions]") ? undefined : realLog(...a));
    try {
      return await fn();
    } finally {
      console.log = realLog;
    }
  };
  const a = make();
  const cmd = (id = "p", from = a) => from.view(id).commands;
  const run = (from = a) => last.find((r) => r.command === cmd("p", from)[0]!.id)!;

  const old = cmd()[0]!;
  const shown = spawned.length;
  /** Отказ запуска или его ответ. */
  const attempt = (id: string, command: string, seen: string) => a.start(id, command, seen).catch((e: unknown) => e);
  const wrong = await attempt("p", old.id, "x");
  pkg({ dev: "node evil.js", check: "x", build: "vite build" });
  const changed = await attempt("p", old.id, old.seen);
  pkg({ dev: "vite --port 5173", check: "node check.js", build: "vite build" });
  const dev = cmd()[0]!;
  const none = [await attempt("нет", dev.id, dev.seen), await attempt("ext", dev.id, dev.seen), await attempt("p", "нет", dev.seen)];
  ok("запуск: показ ничего не исполняет; без отпечатка виденного и после правки package.json — отказ; чужой проект и папка вне списка — отказ", () => {
    assert.equal(shown, 0);
    assert.ok(refused(409, /изменилась/)(wrong) && refused(409, /изменилась/)(changed));
    assert.ok(refused(404, /Проект/)(none[0]) && refused(409, /папок проектов/)(none[1]) && refused(404, /Такой команды/)(none[2]));
    assert.equal(spawned.length, 0);
  });

  res.short = true;
  res.taken = { port: 5173, who: "node.exe (PID 77)" };
  const heavy = await a.start("p", dev.id, dev.seen);
  res.short = false;
  const busy = await a.start("p", dev.id, dev.seen);
  const before = spawned.length;
  // Пока порт проверялся, сценарий подменили
  const swap = make({ taken: async () => (pkg({ dev: "node evil.js" }), null) });
  const late1 = await swap.start("p", dev.id, dev.seen).catch((e: unknown) => e);
  pkg({ dev: "vite --port 5173", check: "node check.js", build: "vite build" });
  const forced = await quiet(() => a.start("p", dev.id, dev.seen, true));
  const second = await attempt("p", dev.id, dev.seen);
  res.taken = null;
  ok("запуск: мало памяти или порт команды занят — причина вместо запуска, по слову владельца идёт; подмена за время проверки — отказ; корень сразу под учётом и на диске; вторая копия не запускается", () => {
    assert.ok(!heavy.ok && /Свободно 2 ГБ.*Порт 5173 уже занят, его держит node\.exe \(PID 77\)/.test(heavy.why));
    assert.ok(!busy.ok && /^Порт 5173/.test(busy.why));
    assert.deepEqual([before, forced], [0, { ok: true }]);
    assert.ok(refused(409, /изменилась/)(late1));
    assert.equal(spawned.length, 1);
    // Кодовую страницу консоли запуск не меняет: старый .cmd она бы испортила
    assert.equal(spawned[0]!.line, "npm run dev");
    assert.equal(spawned[0]!.cwd, root);
    assert.deepEqual(res.log, ["reserve", "spawned 4242 true false", "save"]);
    assert.ok(refused(409, /уже работает/)(second));
    assert.throws(() => a.remove("p", dev.id), refused(409, /останови/));
  });

  spawned[0]!.child.stdout.write("Local: http://localhost:5173/\n");
  await until(() => !!run()?.urls.length);
  res.cut = ["node.exe"];
  const halfway = a.stop("p", dev.id);
  spawned[0]!.child.exit(1);
  await halfway;
  const partly = { ...run() };
  const early = await attempt("p", dev.id, dev.seen);
  res.cut = [];
  await a.stop("p", dev.id);
  const stopped = { ...run() };
  const again = await a.stop("p", dev.id).catch((e: unknown) => e);
  ok("остановка: пережившее названо и команда не считается снятой; со второго раза снято всё; код снятого процесса — не провал", () => {
    assert.deepEqual([partly.state, partly.left, partly.outcome], ["left", ["node.exe"], "stopped"]);
    assert.ok(refused(409, /Сначала останови/)(early));
    assert.deepEqual([stopped.state, stopped.outcome, stopped.left, stopped.code], ["done", "stopped", [], null]);
    assert.ok(refused(409, /уже не работает/)(again));
    assert.deepEqual(notices, []);
  });

  await quiet(() => a.start("p", dev.id, dev.seen));
  const asked = res.asked;
  res.cut = null;
  await a.stop("p", dev.id);
  const blind = { ...run() };
  res.cut = [];
  await a.stop("p", dev.id);
  ok("остановка без списка процессов: снимается сам корень, и владельцу сказано, что проверить не вышло", () => {
    assert.equal(spawned[1]!.child.killed, true);
    assert.equal(blind.state, "left");
    assert.match(blind.note!, /не отдала список/);
    assert.equal(run().state, "done");
    assert.deepEqual(asked, [5173]);
  });

  // ---------- свои команды ----------

  ok("ключ в своей команде: отказ при сохранении с советом, в файл он не попал", () => {
    for (const bad of [{ title: "С ключом", command: "deploy --token=FAKEtoken0123456789abcdef" }, { title: "sk-ant-FAKE0123456789abcdef", command: "dir" }, { id: dev.id, title: "Сайт", command: "npm run dev -- --api-key FAKEtoken0123" }])
      assert.throws(() => a.save("p", bad), refused(400, /\.env проекта/));
    assert.ok(!fs.readFileSync(file, "utf8").includes("FAKE"));
  });
  const mailed = a.save("p", { title: "Почта", command: "git log --author=me@example.com", dir: "" }).commands.at(-1)!;
  a.save("p", { id: mailed.id, title: "Мои", command: mailed.command, dir: "" });
  await quiet(() => a.start("p", mailed.id, cmd().at(-1)!.seen));
  spawned.at(-1)!.child.stdout.write("http://localhost:4321/\n");
  await until(() => !!last.find((r) => r.command === mailed.id)?.urls.length);

  // ---------- перезапуск ядра ----------

  const b = make();
  const of = (from: Actions) => from.all().find((r) => r.command === mailed.id)!;
  const afterCrash = of(b);
  await b.tick();
  const waiting = of(b);
  const crashed = (JSON.parse(fs.readFileSync(file, "utf8")) as { last: { command: string; run: string }[] }).last.find((r) => r.command === mailed.id)!.run;
  res.fates.set(crashed, "unknown");
  await b.tick();
  const unsure = of(b);
  const later = of(make());
  res.taken = { port: 4321, who: "node.exe (PID 77)" };
  const held = await b.start("p", mailed.id, b.view("p").commands.find((c) => c.id === mailed.id)!.seen);
  res.taken = null;
  res.log.length = 0;
  await a.shutdown();
  const goneLast = of(a);
  const late = await attempt("p", dev.id, dev.seen);
  // Прошлая жизнь ядра упала, а учёт снял команду и проверил
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { last: { command: string; state: string; endedAt: number | null; outcome: string | null }[] };
  for (const r of saved.last) if (r.command === mailed.id) Object.assign(r, { state: "running", endedAt: null, outcome: null });
  fs.writeFileSync(file, JSON.stringify(saved));
  const d = make();
  res.fates.set(crashed, ["node.exe"]);
  await d.tick();
  const partial = of(d);
  res.fates.set(crashed, []);
  await d.tick();
  const cleared = [of(d), of(make())];
  ok("ядро упало посреди команды: пока учёт не проверил, исход — «не знаю», а не «остановлена»; занятый порт назван до нового запуска; снял и проверил — «остановлена»", () => {
    for (const r of [afterCrash, waiting, unsure, later]) assert.deepEqual([r.state, r.outcome], ["done", "unknown"]);
    assert.match(unsure.note!, /могли остаться работать/);
    assert.ok(!held.ok && /Порт 4321 уже занят, его держит node\.exe/.test(held.why));
    assert.deepEqual([partial.outcome, /node\.exe/.test(partial.note!)], ["unknown", true]);
    assert.deepEqual(cleared.map((r) => [r.outcome, r.note]), [["restart", null], ["restart", null]]);
  });
  fs.writeFileSync(file, "{не json");
  const realError = console.error;
  console.error = () => {};
  const c = make();
  console.error = realError;
  ok("перезапуск: уходя, ядро снимает команды и новых не берёт; испорченный список отложен копией", () => {
    assert.deepEqual(b.log("p", mailed.id, -1), { rev: 0, text: "", dropped: false });
    assert.deepEqual(res.log, ["cut"]);
    assert.equal(goneLast.outcome, "restart");
    assert.ok(refused(409, /перезапускается/)(late));
    assert.match(c.view("p").problem!, /испорчен.*broken/);
    assert.ok(fs.readdirSync(path.dirname(file)).some((f) => f.includes("broken")));
  });

  // ---------- дерево процессов ----------

  const P = (pid: number, ppid: number, name: string, born: number): RawProc => ({ pid, ppid, name, bytes: 0.2 * GB, born, cmd: name });
  let procs: RawProc[] = [P(10, 1, "cmd.exe", 1000), P(11, 10, "node.exe", 1100), P(12, 11, "esbuild.exe", 1200), P(13, 10, "conhost.exe", 1000), P(99, 1, "node.exe", 900)];
  const killed: number[] = [];
  let rebirth = true;
  const kill = async (pids: number[]) => {
    killed.push(...pids);
    procs = procs.filter((p) => !pids.includes(p.pid));
    // Наблюдатель успел поднять ещё одного между снимком и снятием
    if (rebirth) procs.push(P(14, 11, "node.exe", 1300));
    rebirth = false;
  };
  let clock = 1000;
  const machine = new Machine({ procs: async () => ((clock += 500), procs), now: () => clock });
  const tree = new Resources({ machine, kill, now: () => clock, self: [] });
  const info = { cwd: root, role: null, browser: false, command: true, worker: false } as const;
  tree.spawned("cmd-1", 10, info);
  const going = await tree.remains("cmd-1");
  const left = await tree.cut("cmd-1");
  ok("дерево команды: снимается корень, внуки и рождённый посреди снятия; чужой процесс цел", () => {
    assert.deepEqual(going?.sort(), ["cmd.exe", "esbuild.exe", "node.exe"]);
    assert.deepEqual(left, []);
    assert.deepEqual(procs.map((p) => p.pid), [99]);
    assert.ok(killed.includes(10) && killed.includes(12) && killed.includes(14) && !killed.includes(99));
  });

  // Ядро упало сразу после старта команды: в учёте один корень, дерева ещё никто не видел
  const ledger = path.join(tmp, "resources.json");
  const crash = async (after: RawProc[], known = false) => {
    clock = 50_000;
    procs = [P(20, 1, "cmd.exe", 50_000), P(21, 20, "node.exe", 50_100)];
    const one = new Resources({ machine: new Machine({ procs: async () => procs, now: () => clock }), kill: async () => {}, now: () => clock, self: [], file: ledger });
    one.spawned("cmd-x", 20, info);
    if (known) await one.tick(0);
    else one.save();
    procs = after;
    clock = 90_000;
    killed.length = 0;
    const next = new Resources({ machine: new Machine({ procs: async () => ((clock += 500), procs), now: () => clock }), kill, now: () => clock, self: [], file: ledger });
    await next.tick(0);
    return [(await next.recover()).get("cmd-x"), [...killed], (await next.recover()).size] as const;
  };
  const alive = await crash([P(20, 1, "cmd.exe", 50_000), P(21, 20, "node.exe", 50_100), P(99, 1, "node.exe", 900)]);
  const orphan = await crash([P(21, 20, "node.exe", 50_100)]);
  const seenOne = await crash([P(21, 20, "node.exe", 50_100)], true);
  const clean = await crash([], true);
  ok("падение ядра: корень жив — дерево снято и проверено; корня нет и дерева не видели — «не знаю», чужое не тронуто; виденное раньше снимается", () => {
    assert.deepEqual(alive, [[], [20, 21], 0]);
    assert.deepEqual(orphan, ["unknown", [], 0]);
    assert.deepEqual(seenOne, [[], [21], 0]);
    assert.deepEqual(clean, [[], [], 0]);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
}
