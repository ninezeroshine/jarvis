// Старт и сохранность: настоящее ядро в пустой домашней папке, занятый порт, испорченные файлы данных, выбор папки памяти,
// подмена пакетов и панели, живая лента после обрыва, история сессий. Тема идёт своим процессом с подменённой домашней
// папкой: пути ядра (core/paths.ts) считаются от неё при загрузке, настоящие «Документы» владельца в проверку не попадают.
// Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DependenciesStuck, lockId, READY, refuseHalfUpdate, takeNextDependencies } from "../dependencies.ts";
import { writeAtomic } from "../files.ts";
import { HistoryIndex, type SessionRecord } from "../history.ts";
import { Leads } from "../leads.ts";
import { takeNextPanel } from "../panel-build.ts";
import { memoryProblem, paths, pickMemory } from "../paths.ts";
import { morningDue } from "../schedule.ts";
import { Hub } from "../sse.ts";
import { readPage } from "../transcript.ts";
import { CORE_DIR, inOwnHome, ok, ownHome } from "./kit.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => unknown, ms = 20e3) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) if (await fn()) return true;
  return false;
};

export async function start() {
  const home = ownHome();
  if (!home) return inOwnHome("start", (dir) => ({ JARVIS_MEMORY: path.join(dir, "agent") }));
  assert.deepEqual([paths.home, paths.memory], [home, path.join(home, "agent")], "тема работает только в подменённых папках");
  await liveCore();
  dataFiles();
  memoryFolder();
  packages();
  feed();
  await history();
  ok("утренний обход: один раз в день, не раньше назначенного времени и только когда включён", () => {
    const at = (h: number, over: object = {}) => morningDue({ morning: { enabled: true, time: "09:00" }, lastMorning: "2026-12-26", ...over }, new Date(2026, 11, 27, h, 5));
    assert.deepEqual([at(8), at(9), at(9, { lastMorning: "2026-12-27" }), at(9, { morning: { enabled: false, time: "09:00" } })], [false, true, false, false]);
  });
}

/** Ядро без «Документов», без истории и с испорченным settings.json — и второе ядро рядом с ним. */
async function liveCore() {
  const settings = path.join(paths.data, "settings.json"), text = '{"jarvisAccess":"normal","autonomy":"prop';
  const rules = path.join(paths.memory, "CLAUDE.md"), own = "\uFEFF# Мои правила\r\nбез перевода строки в конце";
  fs.mkdirSync(paths.memory, { recursive: true });
  fs.writeFileSync(rules, own);
  fs.mkdirSync(paths.data, { recursive: true });
  fs.writeFileSync(settings, text);
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  // PATH без программ владельца: ни claude, ни другой движок ядро отсюда не поднимет
  const sys = process.env.SystemRoot ?? "C:\\Windows";
  const env: NodeJS.ProcessEnv = { ...process.env, JARVIS_PORT: String(port), JARVIS_MANAGED: "" };
  for (const k of Object.keys(env)) if (k.toLowerCase() === "path") delete env[k];
  env.Path = [path.join(sys, "System32"), path.join(sys, "System32", "WindowsPowerShell", "v1.0")].join(";");
  const launch = () => {
    const proc = spawn(process.execPath, [path.join(CORE_DIR, "main.ts")], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out = { proc, log: "" };
    for (const s of [proc.stdout, proc.stderr]) s.setEncoding("utf8").on("data", (d: string) => void (out.log += d));
    return out;
  };
  const gone = (p: ReturnType<typeof launch>["proc"]) => p.exitCode !== null || p.signalCode !== null;
  const again = async () => {
    const second = launch();
    await until(() => gone(second.proc));
    second.proc.kill();
    return [second.proc.exitCode, second.log] as const;
  };
  const get = (p: string, host = "127.0.0.1") =>
    new Promise<{ code: number; body: any }>((resolve, reject) => {
      http.get({ host, port, path: p, agent: false, timeout: 3000 }, (res) => {
        let s = "";
        res.setEncoding("utf8").on("data", (d: string) => void (s += d)).on("end", () => resolve({ code: res.statusCode!, body: s.startsWith("{") ? JSON.parse(s) : s }));
      }).on("timeout", function (this: http.ClientRequest) { this.destroy(new Error("молчит")); }).on("error", reject);
    });
  const first = launch(), core = first.proc;
  try {
    const up = await until(async () => (await get("/api/snapshot").catch(() => null))?.code === 200);
    assert.ok(up && !gone(core), `ядро не поднялось: ${first.log}`);
    const snap = (await get("/api/snapshot")).body;
    ok("ядро без «Документов», без истории и с испорченными настройками поднимается со строгими, говорит владельцу почему и чужих файлов не трогает", () => {
      assert.match(snap.system.problems.join("\n"), /settings\.json повреждён.*settings\.broken-/);
      assert.deepEqual([snap.settings.jarvisAccess, snap.settings.normal.autoApprove, snap.settings.autonomy, snap.settings.morning.enabled], ["normal", false, "propose", false]);
      assert.deepEqual([fs.readFileSync(settings, "utf8"), fs.readFileSync(rules, "utf8")], [text, own]);
      assert.ok(fs.existsSync(path.join(paths.memory, "TASKS.md")), "недостающий файл памяти заведён");
    });
    const outside = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address;
    const fromLan = outside ? await get("/", outside).then(() => "ответило", () => "закрыто") : "закрыто";
    ok("ядро отвечает только этому компьютеру: с адреса домашней сети порт закрыт", () => assert.equal(fromLan, "закрыто"));
    const lock = () => fs.readFileSync(path.join(paths.data, "vault.lock"), "utf8");
    const held = lock();
    const beside = await again();
    const alive = (await get("/api/snapshot")).code;
    ok("второе ядро на том же порту и с той же папкой выходит со словами, первое отвечает и держит хранилище", () => {
      assert.equal(beside[0], 1, beside[1]);
      assert.match(beside[1], new RegExp(`порт ${port} занят: Jarvis уже запущен`));
      assert.deepEqual([alive, lock()], [200, held]);
    });
  } finally {
    core.kill();
    await until(() => gone(core));
  }
  // Первое ядро пишет в свою папку и само, поэтому след второго виден только без него: порт держит проверка
  fs.renameSync(paths.memory, `${paths.memory}-away`);
  fs.mkdirSync(paths.attachments, { recursive: true });
  fs.writeFileSync(path.join(paths.attachments, "x.part"), "");
  const tree = () => fs.readdirSync(paths.home, { recursive: true, withFileTypes: true }).map((e) => {
    const f = path.join(e.parentPath, e.name);
    return e.isFile() ? `${f} ${fs.statSync(f).mtimeMs} ${fs.readFileSync(f, "utf8")}` : f;
  }).sort();
  const before = tree();
  const busy = net.createServer().listen(port, "127.0.0.1");
  await new Promise((r) => busy.once("listening", r));
  const [code, words] = await again();
  busy.close();
  ok("порт занят — ядро не записало ничего: ни настроек, ни памяти, ни очередей", () => {
    assert.equal(code, 1, words);
    assert.deepEqual(tree(), before);
  });
  fs.renameSync(`${paths.memory}-away`, paths.memory);
}

function dataFiles() {
  const dir = path.join(paths.home, "files");
  const file = path.join(dir, "leads.json");
  fs.mkdirSync(dir);
  fs.writeFileSync(file, '{"leads":[{"id":"abc","name":"Пятн');
  const real = { error: console.error, rename: fs.renameSync };
  console.error = () => undefined;
  const leads = new Leads({} as any, file, 0);
  ok("испорченный файл помощников: причина словами, новый помощник — отказ, файл остаётся как был", () => {
    assert.match(leads.problem ?? "", /Файл помощников не прочитан/);
    assert.throws(() => leads.create({ name: "Среда", model: "", effort: "", fallbacks: [], projectIds: [], about: "" }), /не прочитан/);
    assert.throws(() => leads.save(), /не прочитан/);
    assert.equal(fs.readFileSync(file, "utf8"), '{"leads":[{"id":"abc","name":"Пятн');
  });
  console.error = real.error;

  const data = path.join(dir, "data.json");
  writeAtomic(data, "прежнее");
  let halfway = "";
  // Сбой в последний миг: новый текст уже записан, замена не прошла
  fs.renameSync = () => {
    halfway = fs.readFileSync(data, "utf8");
    throw Object.assign(new Error("диск отключён"), { code: "EIO" });
  };
  try {
    assert.throws(() => writeAtomic(data, "новое"), /диск отключён/);
  } finally {
    fs.renameSync = real.rename;
  }
  ok("сбой посреди записи: прежний файл цел в любой миг, временный убран", () => {
    assert.deepEqual([halfway, fs.readFileSync(data, "utf8")], ["прежнее", "прежнее"]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["data.json", "leads.json"]);
    writeAtomic(data, "новое");
    assert.equal(fs.readFileSync(data, "utf8"), "новое");
  });
}

function memoryFolder() {
  const at = (...p: string[]) => path.join(paths.home, "mem", ...p);
  for (const d of ["repo/agent", "own/shop", "empty"]) fs.mkdirSync(at(d), { recursive: true });
  fs.writeFileSync(at("repo", "agent", "TASKS.md"), "");
  const file = at("settings.json"), chosen = at("own", "memory");
  const pick = (code: string, s: unknown, env = "") => {
    fs.writeFileSync(file, JSON.stringify(s));
    const r = pickMemory({ env, file, code, home: at() });
    return [r.dir, r.from, r.problem];
  };
  ok("память: переменная, потом выбор владельца, потом agent/ рядом с кодом; пропавшая папка не подменяется другой памятью, а названа", () => {
    assert.deepEqual(pick(at("repo"), { memoryDir: chosen }, at("env")), [at("env"), "env", null]);
    const [dir, from, why] = pick(at("repo"), { memoryDir: chosen });
    assert.deepEqual([dir, from], [chosen, "settings"]);
    assert.match(String(why), /нет на месте.*Новую на её месте ядро не заводит/);
    assert.deepEqual(pick(at("repo"), {}), [at("repo", "agent"), "repo", null]);
    assert.deepEqual(pick(at("empty"), {}), [at("jarvis-memory"), "default", null]);
  });
  ok("память не ставится в данные Jarvis, код, домашнюю папку, корень диска и вокруг проекта", () => {
    for (const d of [path.join(paths.data, "memory"), paths.code, path.join(paths.code, "app", "core"), paths.home, path.parse(paths.home).root, "memory"]) assert.ok(memoryProblem(d, []), d);
    assert.match(String(memoryProblem(at("own"), [at("own", "shop")])), /внутри неё папка проектов/);
    assert.equal(memoryProblem(chosen, [at("own", "shop")]), null);
  });
}

function packages() {
  const app = path.join(paths.home, "app");
  const live = path.join(app, "node_modules"), next = `${live}.next`, prev = `${live}.prev`;
  const fresh = () => {
    fs.rmSync(app, { recursive: true, force: true });
    for (const [dir, file] of [[live, "old"], [next, "new"]] as const) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file), "");
    }
    fs.writeFileSync(path.join(app, "package-lock.json"), "{}");
    fs.writeFileSync(path.join(next, READY), lockId(app));
  };
  const old = () => fs.existsSync(path.join(live, "old"));
  const fail = () => { throw Error("сломанный пакет"); };
  fresh();
  fs.writeFileSync(path.join(next, READY), "stale");
  const stale = [takeNextDependencies(app, () => undefined), old()];
  fresh();
  const refused = [takeNextDependencies(app, fail), old()];
  const taken = [takeNextDependencies(app, () => undefined), old(), fs.existsSync(path.join(prev, "old"))];
  ok("новые пакеты: чужие и негодные не встают — Jarvis остаётся на прежних и говорит об этом; годные встают, прежние целы для отката", () => {
    assert.match(String(stale[0]), /package-lock/);
    assert.match(String(refused[0]), /проверка новых пакетов/);
    assert.deepEqual([stale[1], refused[1], taken], [true, true, [null, false, true]]);
  });
  fresh();
  // Аварийный выход настоящим процессом: умирает внутри проверки, как снятое ядро
  const mod = new URL("../dependencies.ts", import.meta.url).href;
  const crash = spawnSync(process.execPath, ["--input-type=module", "-e", `(await import(${JSON.stringify(mod)})).takeNextDependencies(${JSON.stringify(app)}, () => process.exit(9))`], { windowsHide: true }).status;
  const words = takeNextDependencies(app, fail);
  ok("ядро снято посреди проверки пакетов: следующий старт возвращает прежние и негодные больше не берёт", () => {
    assert.equal(crash, 9);
    assert.match(String(words), /вернул прежнюю версию/);
    assert.deepEqual([old(), fs.existsSync(next), takeNextDependencies(app, fail)], [true, false, null]);
  });
  const half = () => {
    try {
      return refuseHalfUpdate(app);
    } catch (e) {
      return e;
    }
  };
  fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ version: "0.2.0", dependencies: { fresh: "1" } }));
  fs.writeFileSync(path.join(live, ".package-lock.json"), JSON.stringify({ version: "0.1.1" }));
  const torn = half() as DependenciesStuck;
  fs.mkdirSync(path.join(live, "fresh"));
  fs.writeFileSync(path.join(live, "fresh", "package.json"), "{}");
  ok("код новый, а пакеты прежние: ядро не стартует молча, а называет, чем закончить установку и как вернуться; пакеты на месте — старт как обычно", () => {
    assert.ok(torn instanceof DependenciesStuck);
    assert.match(torn.message, /уже 0\.2\.0.*от 0\.1\.1/);
    assert.deepEqual(torn.steps.map((s) => s.command), ["powershell -ExecutionPolicy Bypass -File install.ps1", "git reset --keep v0.1.1"]);
    assert.equal(half(), undefined);
  });

  const dist = path.join(paths.home, "dist");
  const page = (dir: string) => fs.readFileSync(path.join(dir, "index.html"), "utf8");
  const build = (dir: string, text: string) => (fs.mkdirSync(dir), fs.writeFileSync(path.join(dir, "index.html"), text));
  build(dist, "прежняя");
  build(`${dist}-next`, "новая");
  const rename = fs.renameSync;
  // Папку новой панели держит антивирус: прежняя к этому мигу уже отодвинута
  fs.renameSync = (a, b) => {
    if (String(a) === `${dist}-next`) throw Object.assign(new Error("занято"), { code: "EIO" });
    rename(a, b);
  };
  let stuck: string | null;
  try {
    stuck = takeNextPanel(dist);
  } finally {
    fs.renameSync = rename;
  }
  const left = page(dist);
  const moved = takeNextPanel(dist);
  ok("новая панель встаёт на место при старте, прежняя цела; не встала — владелец видит прежнюю и причину", () => {
    assert.ok(stuck);
    assert.equal(left, "прежняя");
    assert.deepEqual([moved, page(dist), page(`${dist}-prev`)], [null, "новая", "прежняя"]);
  });
}

function feed() {
  const hub = new Hub();
  // Счёт событий идёт от часов ядра: номера в проверке — от начала этой жизни
  const born = hub.last;
  const attach = (since: number) => {
    let out = "";
    hub.attach({ headers: {}, on: () => undefined } as any, { writeHead: () => undefined, write: (s: string) => ((out += s), true) } as any, String(born + since));
    return [...out.matchAll(/event: ([\w-]+)\ndata: (.*)\n/g)].map((m) => `${m[1]} ${m[2]}`);
  };
  hub.send("session", { id: "s1" });
  for (let i = 1; i <= 900; i++) hub.send(i % 2 ? "runs" : "machine", { i });
  const caught = attach(0);
  for (let i = 0; i < 500; i++) hub.send("session", { id: `n${i}` });
  ok("обрыв связи: панель догоняет пропущенное, а когда его уже нет или ядро перезапущено — перечитывает всё", () => {
    assert.deepEqual(caught, ['session {"id":"s1"}', 'runs {"i":899}', 'machine {"i":900}']);
    assert.equal(attach(1401 - 10).length, 10);
    assert.deepEqual([attach(901), attach(99_999), attach(-50_000)], [["reset {}"], ["reset {}"], ["reset {}"]]);
  });
  // Уснувший телефон ничего не забирает: очередь растёт в памяти ядра
  const phone = { writableLength: 0, gone: false, writeHead: () => undefined, write: (s: string) => void (phone.writableLength += s.length), destroy: () => void (phone.gone = true) };
  const others = hub.size;
  hub.attach({ headers: {}, on: () => undefined } as any, phone as any);
  const big = "я".repeat(1024 * 1024);
  const held = Array.from({ length: 8 }, () => (hub.send("navigate", { big }, true), phone.gone));
  ok("отставший клиент: больше 4 МБ невзятого — соединение рвётся и очередь не растёт", () => {
    assert.deepEqual(held, [false, false, false, false, true, true, true, true]);
    assert.ok(phone.writableLength < 6 * 1024 * 1024);
    assert.equal(hub.size, others);
  });
}

async function history() {
  const root = path.join(paths.home, "hist");
  const idx = new HistoryIndex(path.join(paths.home, "hist-cache.json"), root);
  const line = (text: string) => JSON.stringify({ type: "user", timestamp: new Date().toISOString(), cwd: "C:\\x", message: { role: "user", content: text } });
  const put = (id: string, ...lines: string[]) => {
    const f = path.join(root, "p", `${id}.jsonl`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join("\n") + "\n");
    return f;
  };
  const strange = ['{"type":"brand-new-record","message":42}', '{"type":"assistant","message":{"content":"не список"}}', '{"type":"user","message":null}', '{"type":"user","message":{"content":"оборв', "null"];
  const file = put("odd", line("первая"), ...strange, line("вторая"));
  put("bad", line("не читается"));
  const inner = idx as unknown as { refresh: (f: string, st?: fs.Stats) => Promise<SessionRecord | null> };
  const refresh = inner.refresh.bind(idx), warn = console.warn;
  console.warn = () => undefined;
  inner.refresh = (f, st) => (path.basename(f) === "bad.jsonl" ? Promise.reject(new Error("EBUSY")) : refresh(f, st));
  const part = (await idx.scan()).changed.map((r) => r.id);
  inner.refresh = refresh;
  const rest = (await idx.scan()).changed.map((r) => r.id);
  console.warn = warn;
  const page = await readPage(file, {});
  ok("история: незнакомые и оборванные записи пропущены, реплики вокруг них видны; занятый файл прохода не обрывает и дочитан следующим", () => {
    assert.deepEqual([part, rest], [["odd"], ["bad"]]);
    assert.deepEqual(page.items.filter((x) => x.k === "prompt").map((x) => (x as { text: string }).text), ["первая", "вторая"]);
  });
}
