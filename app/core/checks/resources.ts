// Ресурсы запусков (core/resources.ts) и MCP по делу (core/mcp.ts): бронь и старт волнами, дерево процессов и его снятие,
// тормоз, процессор, тревога по запускам, пауза у двух ведущих, pause_worker, продолжение после перезапуска. Только
// подменённые память, снимки процессов, kill и конфигурация MCP во временной папке: настоящие процессы не трогаются.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control, RESUME_RUN, RESUME_WAIT } from "../control.ts";
import { GB, Machine, TICK_MS, type RawProc } from "../machine.ts";
import { mcpAskProblem, mentions, missingLauncher, pickMcp } from "../mcp.ts";
import { inspectPolicy, inspectPolicyWith } from "../policy.ts";
import { CPU_BUSY_MS, EXPECT_MAX, HEAVY_BYTES, IDLE_SNAPSHOT_MS, LIGHT_BYTES, RESERVE_MS, Resources, brakeFree, brakeSet, expectBytes, placeOf, treeOf } from "../resources.ts";
import { endTurn, fakeSettings, jarvisTools, multiSdk, ok, reply, say, tick, type FakeSession } from "./kit.ts";

const P = (pid: number, ppid: number, name: string, gbs: number, born: number, cmd = name, cpu?: number): RawProc => ({ pid, ppid, name, bytes: gbs * GB, born, cmd, ...(cpu !== undefined ? { cpu } : {}) });
const cpus = (n: number, busy: () => number) => () => Array.from({ length: n }, () => ({ model: "x", speed: 1, times: { user: busy(), nice: 0, sys: 0, idle: 1e9 - busy(), irq: 0 } }));

export async function resources() {
  console.log("Ресурсы запусков:");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-res-"));
  fs.mkdirSync(path.join(tmp, "agent"));

  ok("ожидаемая память: разведка и план — лёгкие, работа без истории — тяжёлая, с историей — пик проекта до потолка, браузер — не меньше тяжёлого", () => {
    const info = (role: "inspect" | "plan" | "work", browser = false) => ({ cwd: path.join(tmp, "Proj"), role, browser });
    const key = `${placeOf(path.join(tmp, "Proj"))}|work`;
    assert.deepEqual(
      [expectBytes(info("inspect"), {}), expectBytes(info("plan"), {}), expectBytes(info("work"), {})].map((x) => x.bytes),
      [LIGHT_BYTES, LIGHT_BYTES, HEAVY_BYTES],
    );
    assert.deepEqual(expectBytes(info("work"), { [key]: [1 * GB, 2 * GB] }), { bytes: 2 * GB, from: "history" });
    assert.equal(expectBytes(info("work"), { [key]: [20 * GB] }).bytes, EXPECT_MAX);
    assert.equal(expectBytes(info("work"), { [key]: [0.1 * GB] }).bytes, LIGHT_BYTES);
    assert.equal(expectBytes(info("plan", true), {}).bytes, HEAVY_BYTES);
    assert.equal(expectBytes(info("work", true), { [key]: [1 * GB] }).bytes, HEAVY_BYTES);
  });

  ok("дерево запуска: потомки, сироты умершего члена только из окна его жизни, переиспользованный PID чужой, браузер владельца и ядро не входят", () => {
    const root = { pid: 100, born: 1000, at: 1000 };
    const members = new Map([[101, { pid: 101, born: 1100 }], [103, { pid: 103, born: 1200 }]]);
    const procs = [
      P(100, 1, "claude.exe", 0.3, 1000),
      // 101 умер: 104 — его сирота (родилась при его жизни), 105 родилась после снимка, где его не стало, — чужая
      P(104, 101, "node.exe", 1, 1500),
      P(105, 101, "node.exe", 1, 9000),
      // 103 умер, его PID занял чужой explorer, рождённый до этого снимка (4000 < 5000) — так и бывает в жизни.
      // 107 — ребёнок explorer (номер родителя тот же, 103): чужой. 108 — сирота настоящего 103, рождённая до explorer
      P(103, 1, "explorer.exe", 0.1, 4000),
      P(107, 103, "notepad.exe", 0.1, 4500),
      P(108, 103, "node.exe", 0.2, 2000),
      P(106, 100, "bash.exe", 0.01, 1300),
      // браузер владельца, поднятый исполнителем, и его вкладка; ядро — потомок корня (в жизни так не бывает, но границу держим)
      P(300, 106, "chrome.exe", 0.5, 1400, "chrome.exe"),
      P(301, 300, "chrome.exe", 0.4, 1450, "chrome.exe --type=renderer"),
      P(50, 100, "node.exe", 0.2, 1350),
      P(200, 1, "code.exe", 2, 500),
    ];
    const t = treeOf(procs, root, members, [50], { at: 5000, gone: new Map([[101, { born: 1100, goneAt: 5000 }]]) });
    assert.deepEqual(t.list.map((p) => p.pid).sort((a, b) => a - b), [100, 104, 106, 108]);
    assert.equal(t.rootAlive, true);
    // 103 умер не позже рождения чужого на его PID: окно его сирот закрыто этим временем
    assert.deepEqual(t.gone.get(103), { born: 1200, goneAt: 4000 });
    // Без поиска сирот (хвосты прошлой жизни ядра) — только точные члены
    assert.deepEqual(treeOf(procs, root, members, [50], { at: 5000, gone: new Map([[101, { born: 1100, goneAt: 5000 }]]), orphans: false }).list.map((p) => p.pid).sort(), [100, 106]);
  });

  ok("дерево запуска снимает только доказанно своё: без времени рождения — не своё; корень без рождения не берёт будущий процесс на его PID", () => {
    // Член 101 и ребёнок корня 102 — без CreationDate (защищённый процесс, сбой CIM): тот же PID ещё не тот же процесс
    const noBorn = (pid: number, ppid: number): RawProc => ({ pid, ppid, name: "x.exe", bytes: GB, cmd: "x" });
    const root = { pid: 100, born: 1000, at: 1000 };
    const t = treeOf([P(100, 1, "claude.exe", 0.3, 1000), noBorn(101, 100), noBorn(102, 100)], root, new Map([[101, { pid: 101, born: 1100 }]]), [], { at: 5000 });
    assert.deepEqual(t.list.map((p) => p.pid), [100]);
    // Корень, которого ни разу не видели (born null), умер до первого снимка; через минуту его PID занял процесс
    // владельца со своим ребёнком — ни тот, ни другой не в дереве
    const unseen = { pid: 200, born: null, at: 1000 };
    const later = treeOf([P(200, 1, "notepad.exe", 0.1, 61_000), P(201, 200, "child.exe", 0.1, 65_000)], unseen, new Map(), [], { at: 70_000 });
    assert.deepEqual([later.rootAlive, later.list.length], [false, 0]);
    // Тот же корень, увиденный сразу после старта, — свой
    assert.equal(treeOf([P(200, 1, "claude.exe", 0.3, 1200)], unseen, new Map(), [], { at: 2000 }).rootAlive, true);
    // Корень без CreationDate — не свой
    assert.equal(treeOf([noBorn(200, 1)], unseen, new Map(), [], { at: 2000 }).rootAlive, false);
  });

  ok("кого тормозить: самых тяжёлых, пока сумма не покроет нехватку, хотя бы одного; лёгких — нет; без замера — всех", () => {
    const u = [{ runId: "a", bytes: 10 * GB }, { runId: "b", bytes: 4 * GB }, { runId: "c", bytes: 0.1 * GB }];
    assert.deepEqual(brakeSet(u, 5 * GB), ["a"]);
    assert.deepEqual(brakeSet(u, 12 * GB), ["a", "b"]);
    assert.deepEqual(brakeSet(u, 0), ["a"]);
    assert.deepEqual(brakeSet(u, 100 * GB), ["a", "b"]);
    assert.deepEqual(brakeSet([{ runId: "x", bytes: 0 }, { runId: "y", bytes: 0 }], 4 * GB), ["x", "y"]);
    assert.deepEqual(brakeSet([], 4 * GB), []);
  });

  ok("тормоз пропускает остановку процессов (и конвейером), git и чтение, кавычки не режет; сборку, удаление через find и sed -i держит", () => {
    const pass = [
      "taskkill /F /PID 5", "Stop-Process -Id 5", "kill -9 12 && echo ok", 'git add -A && git commit -m "wip"', "git status; ls", "ls | grep vite", "cat package.json",
      'git commit -m "a; b"', "git commit -m 'fix: x | npm run build && y'",
      "Get-Process node | Where-Object { $_.Path -like '*vite*' } | Stop-Process -Force",
      "ps aux | grep vite | awk '{print $2}' | xargs -r kill -9", "npx kill-port 5173",
      "Get-NetTCPConnection -LocalPort 5173 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }",
      'powershell -NoProfile -Command "Get-Process vite | Stop-Process"', "fuser -k 5173/tcp",
    ];
    const hold = [
      "npm run build", "git status; npm test", "find . -name '*.tmp' -delete", "sed -i s/a/b/ f.txt", "python cad.py", "whisper a.wav",
      'git commit -m "x"; npm run build', "npm run build | tee log", 'powershell -Command "npm run build"', "ForEach-Object { npm run build }",
    ];
    assert.deepEqual(pass.map(brakeFree), pass.map(() => true));
    assert.deepEqual(hold.map(brakeFree), hold.map(() => false));
  });

  ok("MCP по делу: разведка — без серверов; план — свои и названные, без браузера; работа — свои, context7, названные проектом и задачей; браузерные — по имени в задаче", () => {
    const global = { context7: { command: "c7" }, bencho: { type: "http", url: "https://bencho.example" }, solidcraft: { command: "sc" }, "chrome-devtools": { command: "cdt" }, "gemini-notebook-mcp": { command: "nlm" } };
    const own = { "notes-mcp": { command: "nz" }, playwright: { command: "pw" } };
    const names = (role: "inspect" | "plan" | "work" | null, o: { docs?: string; task?: string; delegated?: boolean } = {}) =>
      Object.keys(pickMcp({ role, delegated: o.delegated ?? true, global, own, docs: o.docs ?? "", task: o.task ?? "" })?.servers ?? { "<null>": 1 }).sort();
    assert.deepEqual(names("inspect", { task: "посмотри bencho и chrome-devtools" }), []);
    assert.deepEqual(names("plan", { task: "план с gemini notebook и chrome-devtools" }), ["gemini-notebook-mcp", "notes-mcp"]);
    assert.deepEqual(names("work"), ["context7", "notes-mcp", "playwright"]);
    assert.deepEqual(names("work", { docs: "Блоки берём из bencho (MCP)." }), ["bencho", "context7", "notes-mcp", "playwright"]);
    assert.deepEqual(names("work", { docs: "Модели — в SolidCraft." }), ["context7", "notes-mcp", "playwright", "solidcraft"]);
    // правила проекта браузер не дают: только имя в задаче; browser: true даёт сам запуск (checks/browser.ts)
    assert.deepEqual(names("work", { docs: "проверяй через chrome-devtools" }), ["context7", "notes-mcp", "playwright"]);
    assert.deepEqual(names("work", { task: "Открой страницу через chrome-devtools и сверь" }), ["chrome-devtools", "context7", "notes-mcp", "playwright"]);
    // ручная сессия владельца — набор не выбирается
    assert.deepEqual(names(null, { delegated: false }), ["<null>"]);
    assert.deepEqual([mentions("возьми из Bencho", "bencho"), mentions("benchmark", "bencho"), mentions("gemini-notebook", "gemini-notebook-mcp")], [true, false, true]);
  });

  ok("MCP: «chrome-devtools-mcp» в задаче находит сервер chrome-devtools; явный запрос даётся любой роли, разведке тоже; сервер без файла запуска не даётся", () => {
    assert.deepEqual(
      [mentions("генерируй на imagegen через chrome-devtools-mcp", "chrome-devtools"), mentions("Chrome DevTools MCP", "chrome-devtools"), mentions("chrome-devtoolsx", "chrome-devtools"), mentions("через gemini-notebook-mcp", "gemini-notebook-mcp")],
      [true, true, false, true],
    );
    const global = { context7: { command: "c7" }, "chrome-devtools": { command: "cdt" }, "gemini-notebook-mcp": { command: "nlm" } };
    const deadCmd = { command: "cmd.exe", args: ["/d", "/c", "C:\\Users\\x\\AppData\\Local\\CraftMCP\\photocraft-mcp.cmd"] };
    const own = { photocraft: deadCmd, "astro-docs": { type: "http", url: "https://docs.example" } };
    const exists = (p: string) => !p.includes("CraftMCP");
    const pick = (role: "inspect" | "plan" | "work", task: string, ask?: string[]) => pickMcp({ role, delegated: true, global, own, docs: "", task, ...(ask ? { ask } : {}), exists });
    assert.deepEqual(Object.keys(pick("work", "Сгенерируй картинки на imagegen через chrome-devtools-mcp")!.servers).sort(), ["astro-docs", "chrome-devtools", "context7"]);
    assert.deepEqual(Object.keys(pick("inspect", "Ресерч по теме", ["gemini-notebook-mcp"])!.servers), ["gemini-notebook-mcp"]);
    assert.ok(pick("inspect", "Ресерч", ["gemini-notebook-mcp"])!.why.includes("gemini-notebook-mcp (запрошен)"));
    assert.deepEqual(Object.keys(pick("plan", "План", ["gemini-notebook-mcp"])!.servers).sort(), ["astro-docs", "gemini-notebook-mcp"]);
    assert.deepEqual(Object.keys(pick("work", "Что угодно", ["chrome-devtools"])!.servers).sort(), ["astro-docs", "chrome-devtools", "context7"]);
    // пропавшая обёртка: сервера нет в наборе, причина — в ленте
    const w = pick("work", "Обнови карточки");
    assert.ok(!("photocraft" in w!.servers));
    assert.match(w!.why.join("; "), /photocraft \(не дан: нет файла запуска .*photocraft-mcp\.cmd\)/);
    assert.equal(missingLauncher({ command: "npx", args: ["-y", "x"] }, () => false), null);
    assert.equal(missingLauncher({ type: "http", url: "https://x", command: "C:\\nope.exe" }, () => false), null);
    assert.equal(missingLauncher({ command: "C:\\Tools\\srv.exe" }, () => false), "C:\\Tools\\srv.exe");
    assert.equal(mcpAskProblem(["context7"], ["context7", "bencho"]), null);
    assert.equal(mcpAskProblem(["chrome-devtools-mcp"], ["bencho", "chrome-devtools"]), "MCP-сервер «chrome-devtools-mcp» не найден в настройках владельца. Доступны: bencho, chrome-devtools.");
  });

  ok("разведка с запрошенным сервером: его инструменты без карточки, остальное — как у разведки (Bash, чужой MCP — отказ)", () => {
    const pol = inspectPolicyWith(["gemini-notebook-mcp"]);
    assert.equal(pol("mcp__gemini-notebook-mcp__notebook_list", {})?.behavior, "allow");
    assert.equal(pol("mcp__context7__query-docs", {})?.behavior, "deny");
    assert.equal(pol("Bash", { command: "ls" })?.behavior, "deny");
    assert.equal(inspectPolicyWith([]), inspectPolicy);
  });

  // ---------- модуль ресурсов на подменённой машине ----------
  {
    let now = 1_000_000;
    let procs: RawProc[] = [];
    const killed: number[][] = [];
    const mem = { free: 40 * GB, total: 64 * GB };
    const m = new Machine({ mem: () => mem, now: () => now, procs: async () => procs, cpus: cpus(4, () => 0) });
    const file = path.join(tmp, "resources.json");
    const r = new Resources({ machine: m, now: () => now, kill: async (p) => void killed.push([...p].sort()), self: [50], file });
    const info = { cwd: path.join(tmp, "Proj"), role: "work" as const, browser: false, worker: true };
    // Запуск A: корень 100, vite 101 под ним, esbuild 102 под vite; bash 104 поднял сервер 103 и ушёл — сервер отпущен
    r.spawned("A", 100, info);
    procs = [P(100, 1, "claude.exe", 0.3, now, "claude", 0), P(101, 100, "node.exe", 1, now + 100, "vite", 0), P(102, 101, "esbuild.exe", 0.2, now + 200, "esbuild", 0), P(104, 100, "bash.exe", 0.01, now + 300, "bash", 0), P(103, 104, "node.exe", 0.5, now + 400, "serve dist", 0), P(200, 1, "code.exe", 2, 0, "code", 0)];
    await r.tick(6);
    now += 30_000;
    procs = procs.filter((p) => p.pid !== 104).map((p) => (p.pid === 101 ? { ...p, cpu: 60_000 } : p));
    await r.tick(6);
    const u = r.usage("A")!;
    // Тик через 5 с берёт тот же снимок из кэша: загрузка — прежняя, а не ноль
    now += 5_000;
    await r.tick(6);
    const cpuCached = r.usage("A")!.cpu;
    ok("учёт по запуску: память и процессы дерева, самая тяжёлая программа, процессор дерева по разнице снимков, отпущенный сервер помечен", () => {
      assert.equal(u.procs, 4);
      assert.equal(Math.round((u.bytes / GB) * 10) / 10, 2);
      assert.equal(u.top, "node.exe ×2");
      // 60 с процессорного времени за 30 с на 4 ядрах — половина машины
      assert.equal(u.cpu, 50);
      assert.equal(u.detached, 1);
      assert.equal(cpuCached, 50);
    });
    // Обычный конец (сон по простою): снимается всё, кроме отпущенного сервера; чужие процессы не трогаются
    r.exited("A", 100);
    procs = procs.filter((p) => p.pid !== 100);
    now += 90_000;
    const swept = await r.sweep("A");
    ok("конец запуска: дерево снимается без /T по точным PID, отпущенный сервер остаётся владельцу, чужое не трогается; пик — в историю проекта", () => {
      assert.deepEqual(killed, [[101, 102]]);
      assert.equal(swept.kept.length, 1);
      assert.match(swept.kept[0]!, /^node\.exe \(PID 103/);
      assert.equal(r.expect(info).bytes, 2.01 * GB);
    });
    // Остановка владельцем: снимается и отпущенное
    killed.length = 0;
    // Снимок процессов живёт 15 с (TOP_TTL_MS в core/machine.ts): тики в проверке — раз в 30 с, как в жизни
    now += 30_000;
    r.spawned("B", 400, info);
    procs = [P(400, 1, "claude.exe", 0.3, now), P(404, 400, "bash.exe", 0.01, now + 10), P(403, 404, "node.exe", 0.5, now + 20, "vite dev"), P(103, 1, "node.exe", 0.5, 0, "serve dist")];
    await r.tick(6);
    now += 30_000;
    procs = procs.filter((p) => p.pid !== 404);
    await r.tick(6);
    r.stopping("B");
    r.exited("B", 400);
    procs = procs.filter((p) => p.pid !== 400);
    await r.sweep("B");
    ok("остановка запуска: снимается всё дерево, вместе с отпущенным исполнителем; чужой сервер прошлого запуска цел", () => assert.deepEqual(killed, [[403]]));

    // Хвосты прошлой жизни ядра: только точные PID и рождение, без поиска сирот
    killed.length = 0;
    now += 30_000;
    r.spawned("C", 500, info);
    procs = [P(500, 1, "claude.exe", 0.3, now), P(501, 500, "node.exe", 1, now + 10), P(502, 500, "node.exe", 1, now + 20)];
    await r.tick(6);
    const r2 = new Resources({ machine: m, now: () => now, kill: async (p) => void killed.push([...p].sort()), self: [50], file });
    // ядро перезапустилось: 500 умер, 501 жив, PID 502 занят чужим, 505 — потомок 500, рождённый до перезапуска
    now += 60_000;
    procs = [P(501, 1, "node.exe", 1, now - 60_000 + 10), P(502, 1, "notepad.exe", 0.01, now), P(505, 500, "node.exe", 1, now - 30_000)];
    await r2.tick(6);
    ok("после перезапуска ядра: хвосты прошлой жизни снимаются по точным PID и рождению; переиспользованный PID и неучтённый потомок не трогаются", () => assert.deepEqual(killed, [[501]]));

    // Корень, которого ядро ни разу не видело живым: умер сразу после старта, его PID через минуту занял процесс владельца
    killed.length = 0;
    now += 30_000;
    r.spawned("D", 600, info);
    r.exited("D", 600);
    now += 60_000;
    procs = [P(600, 1, "notepad.exe", 0.1, now - 1000, "notepad"), P(601, 600, "child.exe", 0.1, now - 500, "child")];
    await r.sweep("D");
    ok("снятие дерева: корень без замера рождения не даёт снять будущий процесс владельца на его PID и его детей", () => assert.deepEqual(killed, []));

    // Тот же запуск продолжили раньше уборки: хвост прежнего процесса снимается, новый процесс и его дети целы
    killed.length = 0;
    now += 30_000;
    r.spawned("E", 800, info);
    procs = [P(800, 1, "claude.exe", 0.3, now), P(801, 800, "node.exe", 1, now + 10, "vite")];
    await r.tick(6);
    r.exited("E", 800);
    now += 1000;
    r.spawned("E", 810, info);
    now += 30_000;
    procs = [P(801, 800, "node.exe", 1, now - 30_990, "vite"), P(810, 1, "claude.exe", 0.3, now - 29_000), P(811, 810, "node.exe", 0.2, now - 28_000)];
    await r.tick(6);
    const early = killed.splice(0);
    now += 30_000;
    procs = procs.filter((p) => p.pid !== 801);
    await r.tick(6);
    ok("запуск продолжен до уборки прежнего процесса: его хвост снят один раз, новый процесс и его дерево целы", () => {
      assert.deepEqual([early, killed], [[[801]], []]);
      assert.equal(r.usage("E")!.procs, 2);
    });

    // Снимок процессов в момент уборки не удался
    const alive = procs;
    r.exited("E", 810);
    now += 30_000;
    procs = null as never;
    const blind = await r.sweep("E");
    now += 30_000;
    procs = alive.filter((p) => p.pid !== 810);
    await r.tick(6);
    ok("уборка без снимка процессов дерево не забывает: его снимает следующий удачный снимок", () => {
      assert.equal(blind.killed, 0);
      assert.deepEqual(killed, [[811]]);
    });

    // Бронь: двадцать минут — две волны
    const br = new Resources({ machine: m, now: () => now, kill: async () => undefined, self: [] });
    mem.free = 30 * GB;
    let wave = 0;
    while (!br.startShort(6)) (br.reserve(`w${wave}`, info), wave++);
    const first = wave;
    now += RESERVE_MS;
    while (!br.startShort(6)) (br.reserve(`w${wave}`, info), wave++);
    const before = br.reserved();
    br.stopping("w9");
    ok("бронь: при 30 ГБ свободных и пороге 6 ГБ первая волна — 9 тяжёлых по 3 ГБ брони; через 10 минут бронь истекает — следующая волна; остановка снимает бронь", () => {
      assert.equal(first, 9);
      assert.equal(wave, 18);
      assert.equal(before - br.reserved(), HEAVY_BYTES);
    });

    // Сбой замера памяти (libuv отдаёт 0 при сбое GlobalMemoryStatusEx): нет данных — ни тревоги, ни ожидания старта
    const bad = { free: 0, total: 64 * GB };
    const mb = new Machine({ mem: () => bad, now: () => now, procs: async () => [], cpus: cpus(4, () => 0) });
    const rbad = new Resources({ machine: mb, now: () => now, kill: async () => undefined, self: [] });
    const badTicks = [await rbad.tick(6), await rbad.tick(6), await rbad.tick(6)];
    ok("замер памяти не удался (0 ГБ): данных нет — три таких тика подряд не дают тревоги, старт не ждёт, в живом состоянии null", () => {
      assert.deepEqual(badTicks.map((t) => [t.alarm, t.active, t.mem]), [[false, false, null], [false, false, null], [false, false, null]]);
      assert.equal(rbad.startShort(6), null);
      assert.equal(mb.mem(), null);
      assert.match(rbad.brakeWords(), /^замер памяти сейчас не удался/);
      // настоящая нехватка по-прежнему тревожит
      bad.free = 1 * GB;
    });
    const realLow = [await rbad.tick(6), await rbad.tick(6)];
    ok("настоящая нехватка после сбоев замера — тревога на втором замере", () => assert.deepEqual(realLow.map((t) => t.alarm), [false, true]));

    // Снимок процессов на тике: кэш короче тика. Снимок идёт 1,5 с — кэш длиной в тик брался бы через раз
    let snaps = 0;
    let snow = 0;
    const ms = new Machine({ now: () => snow, procs: async () => (snaps++, (snow += 1500), []) });
    for (let i = 0; i < 4; i++) {
      await ms.snapshot();
      snow += TICK_MS - 1500;
    }
    ok("снимок процессов: каждый тик (30 с, снимок 1,5 с) — свежий, а не через раз", () => assert.equal(snaps, 4));

    // Без исполнителей (живы только ведущие) — снимок раз в IDLE_SNAPSHOT_MS, а не каждый тик
    let idleSnaps = 0;
    let inow = 10_000_000;
    const mi = new Machine({ mem: () => ({ free: 40 * GB, total: 64 * GB }), now: () => inow, procs: async () => (idleSnaps++, [P(700, 1, "claude.exe", 0.3, 10_000_000)]), cpus: cpus(4, () => 0) });
    const ri = new Resources({ machine: mi, now: () => inow, kill: async () => undefined, self: [] });
    ri.spawned("J", 700, { ...info, worker: false });
    const idleSeq: number[] = [];
    for (const step of [0, TICK_MS, TICK_MS, IDLE_SNAPSHOT_MS]) {
      inow += step;
      await ri.tick(6);
      idleSeq.push(idleSnaps);
    }
    ri.spawned("W", 701, info);
    inow += TICK_MS;
    await ri.tick(6);
    idleSeq.push(idleSnaps);
    ok("простаивающий ведущий без исполнителей: снимок процессов раз в 5 минут; появился исполнитель — каждый тик", () => assert.deepEqual(idleSeq, [1, 1, 1, 2, 3]));

    // Процессор: долгая загрузка держит тяжёлых, лёгких — нет. Загрузка между тиками — доля user в приросте времени
    const heavy = { cwd: tmp, role: "work" as const, browser: false };
    const light = { cwd: tmp, role: "inspect" as const, browser: false };
    const ticks: string[] = [];
    const cpuTick = async (pct: number, ms: number) => {
      now += ms;
      cpuState.user += pct;
      cpuState.idle += 100 - pct;
      await rc2.tick(6);
      const s = rc2.cpuShort(heavy);
      ticks.push(s ? `ждёт ${s.pct}` : rc2.cpuShort(light) ? "лёгкий ждёт" : "идёт");
    };
    const cpuState = { user: 0, idle: 0 };
    const mc2 = new Machine({ mem: () => ({ free: 40 * GB, total: 64 * GB }), now: () => now, procs: async () => [], cpus: () => [{ model: "x", speed: 1, times: { user: cpuState.user, nice: 0, sys: 0, idle: cpuState.idle, irq: 0 } }] });
    const rc2 = new Resources({ machine: mc2, now: () => now, kill: async () => undefined, self: [] });
    await cpuTick(95, 0);
    await cpuTick(95, 30_000);
    await cpuTick(95, CPU_BUSY_MS - 1000);
    await cpuTick(95, 1000);
    const lightAtBusy = rc2.cpuShort(light);
    await cpuTick(40, 30_000);
    ok("процессор выше 85 % дольше 5 минут: тяжёлые ждут, разведка идёт; загрузка спала — ждать некому", () => {
      assert.deepEqual(ticks, ["идёт", "идёт", "идёт", "ждёт 95", "идёт"]);
      assert.equal(lightAtBusy, null);
    });

    // Ожидание тормоза: отпустил, вышел срок, отменили
    const rb = new Resources({ machine: m, now: () => Date.now(), kill: async () => undefined, self: [] });
    rb.pause("x");
    const ac = new AbortController();
    const waits = [rb.brakeWait("x", undefined, 40, 5), rb.brakeWait("x", ac.signal, 10_000, 5)];
    ac.abort();
    const [timeout, aborted] = await Promise.all(waits);
    const go = await rb.brakeWait("y", undefined, 10_000, 5);
    ok("ожидание тормоза: срок вышел — timeout, ход прерван — aborted, не тормозят — сразу go", () => assert.deepEqual([timeout, aborted, go], ["timeout", "aborted", "go"]));
  }

  // ---------- ядро: волны, тревога по запускам, тормоз в перехвате, пауза у двух ведущих ----------
  {
    const dir = path.join(tmp, "Orion");
    const panelDir = path.join(tmp, "Panel");
    fs.mkdirSync(dir);
    fs.mkdirSync(panelDir);
    const projs = [
      { id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "active" },
      { id: "doc:panel", name: "Panel", path: panelDir, kind: "documents", status: "active" },
    ] as any[];
    let now = 50_000_000;
    let procs: RawProc[] = [];
    const mem = { free: 30 * GB, total: 64 * GB };
    const m = new Machine({ mem: () => mem, now: () => now, procs: async () => procs, cpus: cpus(8, () => 0) });
    const resFile = path.join(tmp, "res-core.json");
    const res = new Resources({ machine: m, now: () => now, kill: async () => undefined, self: [], file: resFile });
    const notices: { tone: string; title: string; detail?: string; action?: string }[] = [];
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ memFloorGb: 6 }), onNotice: (n: any) => void notices.push(n), machine: m, resources: res, query: q, persist: false, reportGapMs: 0, agentDir: path.join(tmp, "agent"),
    } as any);
    const ws = Array.from({ length: 15 }, (_, i) => c.startWorker({ projectId: "doc:orion", task: `Тяжёлая сборка ${i + 1}`, model: "claude-haiku-5-5", mode: "default", role: "work" }));
    await tick();
    const wave1 = ws.filter((w) => w.status === "working").length;
    const why = c.list().find((v) => v.status === "queued")?.queuedWhy ?? "";
    now += RESERVE_MS;
    await c.machineTick();
    await tick();
    ok("15 тяжёлых при 30 ГБ свободных: стартуют волнами по брони (9, потом остальные), ждущий видит бронь словами", () => {
      assert.equal(wave1, 9);
      assert.match(why, /^ждёт: мало памяти — свободно 30 ГБ из 64, из них 27 ГБ забронировано под недавно стартовавших исполнителей, порог 6 ГБ/);
      assert.equal(ws.filter((w) => w.status === "working").length, 15);
    });
    for (const w of ws) c.stopRun(w.id);
    await tick();

    // Тревога и пауза: исполнитель помощника «Стол мудрецов» и исполнитель Джарвиса
    const lead = c.createLead({ name: "Стол мудрецов", model: "claude-opus-5-5", effort: "" });
    c.sendJarvis("Начнём");
    await tick();
    const js = sessions.at(-1)!;
    reply(js, say("Готов."));
    await endTurn(js);
    c.sendLead(lead.id, "Начнём");
    await tick();
    const ls = sessions.at(-1)!;
    reply(ls, say("Готов."));
    await endTurn(ls);
    // брони прошлых волн истекли
    now += RESERVE_MS;
    const before = sessions.length;
    const wl = c.startWorker({ projectId: "doc:orion", title: "Ресерч волна 1", task: "Расшифруй записи", model: "claude-haiku-5-5", mode: "default", role: "work", lead: lead.id, parentRunId: c.leadsView().find((l) => l.id === lead.id)!.runId ?? null });
    const wj = c.startWorker({ projectId: "doc:panel", title: "Сборка панели", task: "Собери панель", model: "claude-haiku-5-5", mode: "default", role: "work", parentRunId: c.jarvis().id });
    await tick();
    const sl = sessions[before]!;
    const bothStarted = [wl.status, wj.status];
    const winfo = { cwd: dir, role: "work" as const, browser: false, worker: true };
    res.spawned(wl.id, 1000, winfo);
    res.spawned(wj.id, 2000, winfo);
    procs = [P(1000, 1, "claude.exe", 0.3, now), ...Array.from({ length: 15 }, (_, i) => P(1001 + i, 1000, "whisper.exe", 0.2, now + 10)), P(2000, 1, "claude.exe", 0.3, now), P(2001, 2000, "node.exe", 2, now + 10, "vite dev")];
    const refusedCalm = (await jarvisTools(js).pause_worker.handler({ runId: wl.id }, {})).content[0].text as string;
    mem.free = 2 * GB;
    now += 30_000;
    await c.machineTick();
    now += 30_000;
    await c.machineTick();
    const alarm = notices.find((n) => n.action === "pause-heavy");
    const carry = c.jarvis().carry.join("\n");
    ok("тревога называет запуск и ведущего: «Стол мудрецов · Ресерч волна 1 — 3,3 ГБ, whisper.exe ×15», в письме Джарвису — оба запуска и pause_worker", () => {
      assert.deepEqual(bothStarted, ["working", "working"]);
      assert.equal(alarm?.detail, "Стол мудрецов · Ресерч волна 1 — 3,3 ГБ, whisper.exe ×15");
      assert.match(carry, /- Стол мудрецов · Ресерч волна 1 \(#\/r\/[\w-]+\) — 3,3 ГБ, процессов 16, процессор 0 %, больше всех whisper\.exe ×15 · тормоз держит его команды/);
      assert.match(carry, /- Джарвис · Сборка панели \(#\/r\/[\w-]+\) — 2,3 ГБ, процессов 2/);
      assert.match(carry, /pause_worker/);
    });
    ok("тормоз при тревоге: самые тяжёлые, пока их сумма не покроет нехватку до порога", () => assert.deepEqual([res.isBraked(wl.id), res.isBraked(wj.id)], [true, true]));
    const listed = (await jarvisTools(js).list_workers.handler({}, {})).content[0].text as string;
    ok("list_workers: память, процессы и процессор дерева запуска и отметка тормоза", () => assert.match(listed, /Сборка панели|· 2,3 ГБ, процессов 2, процессор 0 %, тормоз держит команды/));

    // Перехват: остановка процессов проходит сразу, тяжёлая команда ждёт со строкой «ждёт памяти», прерывание — отказ
    const hook = (s: FakeSession) => s.options.hooks.PreToolUse[0].hooks[0] as (i: unknown, id: string, o: { signal: AbortSignal }) => Promise<any>;
    const pre = (command: string) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
    const killPass = await hook(sl)(pre("taskkill /F /PID 1001"), "t1", { signal: new AbortController().signal });
    const ac = new AbortController();
    const heavy = hook(sl)(pre("python cad.py"), "t2", { signal: ac.signal });
    await tick();
    const doing = c.runs.get(wl.id)!.doing;
    const noted = c.runs.get(wl.id)!.items.some((x) => x.k === "note" && x.text.startsWith("Ждёт памяти"));
    ac.abort();
    const heavyOut = await heavy;
    ok("тормоз в перехвате: taskkill идёт сразу; тяжёлая команда ждёт («ждёт памяти» в статусе и заметка), прерывание хода — отказ словами", () => {
      assert.deepEqual(killPass, {});
      assert.match(doing ?? "", /^ждёт памяти · свободно 2 ГБ из 64, ждём 6$/);
      assert.ok(noted);
      assert.equal(heavyOut.hookSpecificOutput.permissionDecision, "deny");
      assert.match(heavyOut.hookSpecificOutput.permissionDecisionReason, /ход прерван/);
    });

    // pause_worker: чужого — только Джарвис и только при тревоге; кнопка владельца — по всем ведущим
    const said = (id: string, head: string) => c.runs.get(id)!.items.some((x) => x.k === "user" && x.text.startsWith(head));
    const lsTools = jarvisTools(ls);
    // У помощника инструмент есть (свои исполнители), но исполнителя Джарвиса он не трогает и при тревоге
    const helperForeign = (await lsTools.pause_worker.handler({ runId: wj.id }, {})).content[0].text as string;
    // Пока исполнитель ждёт памяти в перехвате, приходит пауза: ожидание кончается сразу отказом с её текстом
    const waiting = hook(sl)(pre("python cad.py"), "t3", { signal: new AbortController().signal });
    await tick();
    const t0 = Date.now();
    const byJarvis = (await jarvisTools(js).pause_worker.handler({ runId: `#/r/${wl.id}` }, {})).content[0].text as string;
    const cutOut = await waiting;
    const cutMs = Date.now() - t0;
    const again = (await jarvisTools(js).pause_worker.handler({ runId: wl.id }, {})).content[0].text as string;
    const nextOut = await hook(sl)(pre("npm run build"), "t4", { signal: new AbortController().signal });
    const killOnPause = await hook(sl)(pre("Get-Process python | Stop-Process"), "t5", { signal: new AbortController().signal });
    ok("pause_worker: чужого без тревоги — отказ; при тревоге Джарвис ставит на паузу и чужого исполнителя, помощник получает письмо; помощник чужого не трогает и при тревоге", () => {
      assert.match(refusedCalm, /^Тревоги памяти сейчас нет: чужого исполнителя мягко останавливает только Джарвис/);
      assert.match(byJarvis, /^На паузе: Стол мудрецов · Ресерч волна 1/);
      assert.match(again, /уже на паузе/);
      assert.match(helperForeign, /^Идёт тревога памяти, но чужого исполнителя мягко останавливает только Джарвис/);
      assert.equal(c.runs.get(wj.id)!.softStop, null);
      const leadRun = c.runs.get(c.leadsView().find((l) => l.id === lead.id)!.runId!)!;
      assert.match(leadRun.carry.join("\n"), /Ядро поставило на мягкую паузу твоего исполнителя #\/r\/[\w-]+ «Ресерч волна 1» \(нажал Джарвис\)/);
    });
    ok("пауза против тормоза: ждущая памяти команда сразу получает отказ с текстом паузы (без дубля во входящих), следующая тяжёлая — тоже сразу, остановка процессов идёт", () => {
      assert.equal(cutOut.hookSpecificOutput.permissionDecision, "deny");
      assert.match(cutOut.hookSpecificOutput.permissionDecisionReason, /^Команда не запущена: Пауза от ядра Jarvis \(нажал Джарвис\).*погаси свои процессы/);
      assert.ok(cutMs < 1000);
      assert.ok(!said(wl.id, "Пауза ядра: мало памяти"));
      assert.ok(c.runs.get(wl.id)!.items.some((x) => x.k === "note" && x.text.startsWith("Пауза ядра: команда, ждавшая памяти")));
      assert.match(nextOut.hookSpecificOutput.permissionDecisionReason, /^Команда не запущена: Пауза от ядра Jarvis/);
      assert.deepEqual(killOnPause, {});
    });
    const out = c.pauseHeavy("owner");
    ok("кнопка «Приостановить самых тяжёлых»: пауза у тяжёлых обоих ведущих (уже стоящий на паузе не повторяется), строка в разговоре Джарвиса", () => {
      assert.deepEqual(out.paused, [`Джарвис · Сборка панели (#/r/${wj.id})`]);
      assert.ok(said(wj.id, "Пауза ядра: мало памяти"));
      assert.ok(res.isPaused(wl.id) && res.isPaused(wj.id));
      assert.ok(c.jarvis().items.some((x) => x.k === "note" && x.text.startsWith("Владелец приостановил самых тяжёлых")));
    });
    mem.free = 20 * GB;
    await c.machineTick();
    ok("память вернулась выше порога: тревога и пауза сняты, заметка «Тормоз снят»", () => {
      assert.equal(res.alarmActive, false);
      assert.deepEqual([res.isBraked(wl.id), res.isPaused(wj.id)], [false, false]);
      assert.ok(c.jarvis().items.some((x) => x.k === "note" && x.text.startsWith("Память вернулась")));
    });
    // Тик не накладывается: два вызова, пока первый ещё идёт, — один замер
    let resTicks = 0;
    const protoTick = res.tick.bind(res);
    (res as any).tick = async (f: number) => (resTicks++, protoTick(f));
    await Promise.all([c.machineTick(), c.machineTick()]);
    delete (res as any).tick;
    ok("тик замера не накладывается на идущий тик", () => assert.equal(resTicks, 1));

    // Пункт 7: остановленный исполнитель другого ведущего папку не держит
    c.stopRun(wl.id);
    const holder = c.startWorker({ projectId: "doc:orion", title: "Держит папку", task: "Правит", model: "claude-haiku-5-5", mode: "default", role: "work", lead: lead.id });
    await tick();
    const waiter = c.startWorker({ projectId: "doc:orion", title: "Ждёт папку", task: "Тоже правит", model: "claude-haiku-5-5", mode: "default", role: "work" });
    await tick();
    const held = waiter.status;
    c.stopRun(holder.id);
    await tick();
    ok("остановленный исполнитель другого ведущего папку не держит: ждущий стартует сразу после остановки", () => {
      assert.equal(held, "queued");
      assert.equal(waiter.status, "working");
    });

    // Пункт 8: оборванные перезапуском — одна карточка, продолжение по клику
    mem.free = 1 * GB;
    const queuedBefore = c.startWorker({ projectId: "doc:panel", title: "Ждал старта", task: "Задача в очереди", model: "claude-haiku-5-5", mode: "default", role: "work", parentRunId: c.jarvis().id });
    await tick();
    // «Запустить всё равно» на запуске, который ждёт памяти и вдобавок лимита подписки: он не стартует, брони не берёт
    const limitHeld = c.startWorker({ projectId: "doc:panel", title: "Ждёт лимита", task: "Задача под лимитом", model: "claude-haiku-5-5", mode: "default", role: "work" });
    await tick();
    c.quota.set("claude", Date.now() + 60_000);
    const reservedBefore = res.reserved();
    c.startAnyway(limitHeld.id);
    const anyway = { status: limitHeld.status, reserved: res.reserved() - reservedBefore };
    c.quota.set("claude", 0);
    c.stopRun(limitHeld.id);
    ok("«Запустить всё равно» под исчерпанным лимитом: запуск ждёт сброса и брони не держит", () => assert.deepEqual(anyway, { status: "queued", reserved: 0 }));
    // Дерево, поднятое после последнего тика: выключение ядра пишет его в файл учёта, чтобы следующая жизнь добила хвосты
    res.spawned("late", 4242, winfo);
    const crashed = JSON.parse(JSON.stringify(wj.snapshot()));
    c.shutdown();
    ok("выключение ядра сохраняет деревья запусков в файл учёта", () => assert.ok((JSON.parse(fs.readFileSync(resFile, "utf8")).trees as { root: { pid: number } }[]).some((t) => t.root.pid === 4242)));
    const saved = [...c.runs.values()].map((r) => JSON.parse(JSON.stringify(r.snapshot())));
    const savedById = new Map(saved.map((s) => [s.view.id, s]));
    // wj — как после падения ядра: журнал со статусом «работает» и без признака
    savedById.set(wj.id, crashed);
    for (const r of c.runs.values()) r.stop();
    const m2 = multiSdk();
    mem.free = 30 * GB;
    const res2 = new Resources({ machine: m, now: () => now, kill: async () => undefined, self: [] });
    const c2 = new Control({
      emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
      settings: () => fakeSettings({ memFloorGb: 6 }), machine: m, resources: res2, query: m2.q, persist: false, reportGapMs: 0, agentDir: path.join(tmp, "agent"),
    } as any);
    c2.restoreAll([...savedById.values()]);
    const card = c2.jarvis().items.find((x) => x.k === "resume") as { id: string; state: string; runs: { id: string; wait?: boolean }[] } | undefined;
    const started = m2.sessions.length;
    ok("после перезапуска: одна карточка «Продолжить оборванные» с исполнителями ведущих, что работали (и после падения ядра) или ждали старта; без клика ничего не стартует", () => {
      assert.ok(card && card.state === "open");
      const ids = card!.runs.map((r) => r.id);
      // ручная сессия владельца (без ведущего) и остановленный до перезапуска в карточку не входят
      assert.deepEqual([ids.includes(wj.id), ids.includes(queuedBefore.id), ids.includes(waiter.id), ids.includes(holder.id)], [true, true, false, false]);
      assert.equal(card!.runs.find((r) => r.id === queuedBefore.id)?.wait, true);
      assert.equal(started, 0);
    });
    const got = c2.resumeCut(card!.id);
    await tick();
    const prompts = m2.sessions.map((s) => s.prompts.join("\n"));
    ok("клик «Продолжить»: каждому записка «начни с git status», ждавшему — его задача и записка; повторный клик — отказ", () => {
      assert.equal(got.started, card!.runs.length);
      assert.ok(prompts.some((p) => p.includes(RESUME_RUN)));
      assert.ok(prompts.some((p) => p.includes("Задача в очереди") && p.includes(RESUME_WAIT)));
      assert.equal((c2.jarvis().items.find((x) => x.id === card!.id) as { state?: string }).state, "done");
      assert.throws(() => c2.resumeCut(card!.id), /уже закрыта/);
    });
    for (const r of c2.runs.values()) r.stop();
  }

  // ---------- ядро: MCP исполнителя по делу ----------
  {
    const hub = path.join(tmp, "UI-Library");
    const shop = path.join(tmp, "Workshop");
    for (const d of [hub, shop]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(hub, "AGENTS.md"), "Блоки и звуки — через MCP bencho.\n");
    fs.writeFileSync(path.join(shop, "CLAUDE.md"), "Модели строим в SolidCraft.\n");
    const cfg = path.join(tmp, "claude.json");
    fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { context7: { command: "c7" }, bencho: { type: "http", url: "https://bencho.example" }, solidcraft: { command: "sc" }, "chrome-devtools": { command: "cdt" }, "gemini-notebook-mcp": { command: "nlm" } } }));
    const projs = [
      { id: "doc:hub", name: "UI-Library", path: hub, kind: "documents", status: "active" },
      { id: "doc:shop", name: "Workshop", path: shop, kind: "documents", status: "active" },
    ] as any[];
    const { sessions, q } = multiSdk();
    const c = new Control({ emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(), query: q, persist: false, reportGapMs: 0, mcpConfig: cfg, agentDir: path.join(tmp, "agent") } as any);
    c.sendJarvis("Начнём");
    await tick();
    const js = sessions.at(-1)!;
    reply(js, say("Готов."));
    await endTurn(js);
    const run = async (project: string, role: string, task: string, browser = false, mcp?: string[]) => {
      const n = sessions.length;
      const said = (await jarvisTools(js).dispatch_worker.handler({ project, role, task, ...(browser ? { browser: true } : {}), ...(mcp ? { mcp } : {}) }, {})).content[0].text as string;
      await tick();
      const s = sessions[n];
      return { keys: Object.keys(s?.options.mcpServers ?? {}).filter((k) => k !== "owner").sort(), strict: s?.options.strictMcpConfig, delivery: s?.options.mcpServersDelivery, said, started: !!s };
    };
    const scout = await run("UI-Library", "inspect", "Посмотри устройство блоков");
    const hubWork = await run("UI-Library", "work", "Собери кнопку");
    const shopWork = await run("Workshop", "work", "Сделай подставку");
    const shopPlan = await run("Workshop", "plan", "Спланируй подставку");
    ok("MCP исполнителя: разведка — без серверов владельца; UI Library — bencho; мастерская — solidcraft; план — без них; строгий список через initialize", () => {
      assert.deepEqual(scout.keys, []);
      assert.deepEqual(hubWork.keys, ["bencho", "context7"]);
      assert.deepEqual(shopWork.keys, ["context7", "solidcraft"]);
      assert.deepEqual(shopPlan.keys, []);
      assert.deepEqual([scout.strict, hubWork.strict, hubWork.delivery], [true, true, "initialize"]);
    });
    const byWord = await run("Workshop", "work", "Сгенерируй обложку на imagegen через chrome-devtools-mcp");
    const research = await run("UI-Library", "inspect", "Собери ресерч по анимациям кнопок", false, ["gemini-notebook-mcp"]);
    const asked = await run("Workshop", "work", "Сверь страницу заказа", false, ["chrome-devtools"]);
    const unknown = await run("Workshop", "work", "Сверь страницу заказа", false, ["chrome-devtools-mcp"]);
    const scoutBrowser = await run("UI-Library", "inspect", "Посмотри сайт", false, ["chrome-devtools"]);
    ok("MCP по запросу ведущего: «chrome-devtools-mcp» в задаче и mcp: [chrome-devtools] дают сервер; разведка получает gemini-notebook-mcp; неизвестное имя и браузер разведке — отказ без запуска", () => {
      assert.deepEqual(byWord.keys, ["chrome-devtools", "context7", "solidcraft"]);
      assert.deepEqual(research.keys, ["gemini-notebook-mcp"]);
      assert.deepEqual(asked.keys, ["chrome-devtools", "context7", "solidcraft"]);
      assert.equal(unknown.started, false);
      assert.match(unknown.said, /^Не отправил: MCP-сервер «chrome-devtools-mcp» не найден в настройках владельца\. Доступны: bencho, chrome-devtools, context7, gemini-notebook-mcp, solidcraft\.$/);
      assert.equal(scoutBrowser.started, false);
      assert.match(scoutBrowser.said, /только исполнителю с правками/);
    });
    for (const r of c.runs.values()) r.stop();
  }

  fs.rmSync(tmp, { recursive: true, force: true });
}
