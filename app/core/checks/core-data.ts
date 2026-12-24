// Чтение истории, проектов и живых сессий, фоновая работа ядра и его старт на машине, где ничего нет. Тема идёт своим
// процессом с пустой домашней папкой: пути ядра (core/paths.ts) считаются от неё при загрузке, а настоящие «Документы» и
// история владельца в проверку не попадают.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { every, keepWatch, quietly } from "../background.ts";
import { HistoryIndex, type SessionRecord } from "../history.ts";
import { readLive, readTail, PULSE_WINDOW } from "../live.ts";
import { AUTO_START, buildPages } from "../pages.ts";
import { paths } from "../paths.ts";
import { seedMemory } from "../memory.ts";
import { Worktrees, buildProjects, projectIdFor, readCommits, type FolderCache } from "../projects.ts";
import { Hub } from "../sse.ts";
import { CORE_DIR, ok } from "./kit.ts";

const HOME = "JARVIS_CHECK_HOME";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => unknown, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) if (await fn()) return true;
  return false;
};
const homeEnv = (home: string) => ({ ...process.env, USERPROFILE: home, HOME: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), JARVIS_MEMORY: path.join(home, "agent"), OneDrive: undefined });

export async function coreData() {
  if (!process.env[HOME]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-home-"));
    try {
      const r = spawnSync(process.execPath, [path.join(CORE_DIR, "check.ts"), "core-data"], { env: { ...homeEnv(home), [HOME]: home }, encoding: "utf8", windowsHide: true, timeout: 120e3 });
      if (r.status !== 0) throw new Error(`${r.stdout}\n${r.stderr}`);
      for (const l of r.stdout.split(/\r?\n/)) if (l.startsWith("  ✓ ")) ok(l.slice(4), () => undefined);
    } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    return;
  }
  assert.deepEqual([paths.home, paths.memory], [process.env[HOME], path.join(process.env[HOME]!, "agent")], "тема работает только в подменённых папках");
  const made = seedMemory();
  ok("папки памяти ещё не было: ядро заводит её с заготовкой", () => assert.deepEqual([made.length, fs.existsSync(path.join(paths.memory, "TASKS.md"))], [5, true]));
  fs.rmSync(paths.memory, { recursive: true });
  await bareStart();
  await background();
  sse();
  await history();
  await live();
  await projects();
}

/** Заметки владельца в папке, которую он сделал памятью: под этим именем ядро ведёт индекс проектов. */
const NOTES = "# Мои заметки\r\n\r\nОглавление, которое веду сам";
const ownIndex = () => path.join(paths.memory, "index.md");

/** Ядро без «Документов», без истории и с испорченным settings.json: поднимается, объясняет и отвечает на кривые запросы. */
async function bareStart() {
  const file = path.join(paths.data, "settings.json");
  const text = '{"jarvisAccess":"normal","autonomy":"prop';
  const rules = path.join(paths.memory, "CLAUDE.md"), own = "\uFEFF# Мои правила\r\nбез перевода строки в конце {{CODE}}";
  fs.mkdirSync(paths.memory, { recursive: true });
  fs.writeFileSync(rules, own);
  fs.writeFileSync(ownIndex(), NOTES);
  fs.mkdirSync(paths.data, { recursive: true });
  fs.writeFileSync(file, text);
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
  const start = () => {
    const proc = spawn(process.execPath, [path.join(CORE_DIR, "main.ts")], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out = { proc, log: "" };
    for (const s of [proc.stdout, proc.stderr]) s.setEncoding("utf8").on("data", (d: string) => void (out.log += d));
    return out;
  };
  const gone = (p: ReturnType<typeof start>["proc"]) => p.exitCode !== null || p.signalCode !== null;
  /** Второй старт на том же порту и с теми же папками: чем кончился и что сказал. */
  const again = async () => {
    const second = start();
    await until(() => gone(second.proc), 20e3);
    second.proc.kill();
    return [second.proc.exitCode, second.log] as const;
  };
  const first = start(), core = first.proc;
  // Путь уходит как есть: fetch и URL поправили бы его раньше ядра
  const get = (p: string) =>
    new Promise<{ code: number; body: any }>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: p, agent: false }, (res) => {
        let s = "";
        res.setEncoding("utf8").on("data", (d: string) => void (s += d)).on("end", () => {
          let body: unknown = s;
          try {
            body = JSON.parse(s);
          } catch {
            // не JSON — страница
          }
          resolve({ code: res.statusCode!, body });
        });
      }).on("error", reject);
    });
  try {
    // Порт открыт раньше, чем ядро готово: запрос, пришедший в это время, ждёт и получает полный ответ
    const early = await until(async () => (await get("/api/snapshot").catch(() => null))?.code === 200, 20e3);
    assert.ok(early && await until(() => first.log.includes("[jarvis] ядро на")) && !gone(core), `ядро не поднялось: ${first.log}`);
    const odd: number[] = [];
    for (const p of ["//", "/%E0%A4%A", "/api/projects/%zz", "/api/projects/doc%3Anone"]) odd.push((await get(p)).code);
    const snap = (await get("/api/snapshot")).body;
    const work = path.join(paths.home, "Work");
    fs.mkdirSync(path.join(work, "Shop"), { recursive: true });
    const broken = fs.readFileSync(file, "utf8");
    const save = async (patch: object) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/settings`, { method: "POST", headers: { "x-jarvis": "1", "content-type": "application/json" }, body: JSON.stringify(patch) });
      return [r.status, ((await r.json()) as { error?: string }).error ?? null] as const;
    };
    const refused = await save({ projectRoots: [work, paths.data] });
    const same = (await get("/api/snapshot")).body;
    const saved = await save({ projectRoots: [work], memoryDir: path.join(paths.home, "notes") });
    const moved = (await get("/api/snapshot")).body;
    const reset = [await save({ projectRoots: null, memoryDir: null }), (await get("/api/snapshot")).body.folders];
    // Последним: Claude выключен, и ни одной подписки не осталось. Обратно не включается — включение спросило бы программу
    let stream = "";
    const events = http.get({ host: "127.0.0.1", port, path: "/api/events", agent: false }, (res) => void res.setEncoding("utf8").on("data", (d: string) => void (stream += d)));
    events.on("error", () => undefined);
    await until(() => stream.includes("retry:"));
    const off = await save({ engines: { claude: { on: false } } });
    const sent = () => stream.split("\n\n").filter((x) => /^event: roles$/m.test(x)).map((x) => JSON.parse(/^data: (.*)$/m.exec(x)![1]!));
    await until(() => sent().length);
    const roles = sent();
    const after = (await get("/api/snapshot")).body.roles;
    events.destroy();
    ok("роли в живом ядре: в снимке — все девять; выключатель программы шлёт событие roles с той же таблицей", () => {
      const ask = "Подключи подписку: Настройки → Подписки";
      assert.deepEqual(snap.roles.map((r: { id: string }) => r.id), ["lead", "helper", "work", "plan", "inspect", "review", "consult", "service", "morning"]);
      assert.ok(snap.roles.every((r: { problem: string | null }) => r.problem !== ask));
      // Событие может прийти и дважды: второе — о смене списка моделей той же программы (stamp каталога), таблица в нём та же
      assert.deepEqual(off, [200, null]);
      assert.deepEqual(roles[0].map((r: { now: unknown; problem: string }) => [r.now, r.problem]), roles[0].map(() => [null, ask]));
      for (const r of [...roles, after]) assert.deepEqual(r, roles[0]);
    });
    ok("старт ядра заводит в папке памяти недостающие файлы, а лежавшие там CLAUDE.md и index.md остаются байт в байт; о чужом index.md сказано в острове", () => {
      assert.deepEqual([fs.readFileSync(rules, "utf8"), fs.readFileSync(ownIndex(), "utf8")], [own, NOTES]);
      assert.match(snap.system.problems[1], /INDEX\.md, который собрало не ядро/);
      for (const f of ["EVOLUTION.md", "INDEX.md", "TASKS.md"]) assert.ok(fs.existsSync(path.join(paths.memory, f)), f);
      const desktop = fs.readFileSync(path.join(paths.memory, ".claude", "rules", "desktop.md"), "utf8");
      assert.ok(desktop.includes(`"${paths.code.replace(/\\/g, "/")}/app/core/pages.ts"`) && !desktop.includes("{{CODE}}"));
    });
    ok("снимок: где код, память и папки проектов; отсутствующая папка — строка с причиной", () => {
      assert.deepEqual(snap.folders, { code: paths.code, memory: paths.memory, memoryFrom: "env", memoryProblem: null, roots: [{ path: paths.documents, ok: false, note: "папки нет: диск отключён или её перенесли" }], dirs: [] });
    });
    ok("папки проектов из панели действуют сразу: новый проект в списке, жалоба на прежнюю папку снята; память ждёт перезапуска; негодная папка — 400 со словами, и ничего не меняется", () => {
      assert.equal(refused[0], 400);
      assert.match(String(refused[1]), /добавить нельзя: это данные Jarvis/);
      assert.deepEqual(same.folders, snap.folders);
      assert.deepEqual(saved, [200, null]);
      assert.deepEqual(moved.folders.roots, [{ path: work, ok: true, note: "проектов: 1" }]);
      assert.deepEqual(moved.projects.map((p: { path: string }) => p.path).sort(), [paths.code, path.join(work, "Shop")].sort());
      assert.equal(moved.system.problems.length, 2);
      assert.deepEqual([moved.folders.memory, moved.settings.memoryDir], [paths.memory, path.join(paths.home, "notes")]);
      assert.deepEqual(reset, [[200, null], snap.folders], "к умолчанию можно вернуться и без «Документов» на месте");
    });
    ok("ядро без «Документов», без истории и с испорченным settings.json поднимается с одним проектом — самим собой — и объясняет обе причины", () => {
      assert.deepEqual([snap.projects.map((p: { path: string }) => p.path), snap.sessions], [[paths.code], []]);
      assert.equal(snap.system.problems.length, 3);
      assert.match(snap.system.problems[0], /settings\.json повреждён.*settings\.broken-.*строгими настройками/);
      // Автоодобрение Обычного в панели не включается: путь назад владелец узнаёт только отсюда
      assert.match(snap.system.problems[0], /«Выключить Jarvis».*исправь прежний файл/);
      assert.ok(snap.system.problems[0].includes(file));
      assert.match(snap.system.problems[2], /Папки проектов нет/);
      assert.deepEqual([snap.settings.jarvisAccess, snap.settings.normal.autoApprove, snap.settings.autonomy, snap.settings.morning.enabled], ["normal", false, "propose", false]);
      assert.equal(broken, text, "старт испорченный файл не перезаписывает");
    });
    ok("адрес с испорченным %-кодом или без пути — 400, ядро живо", () => {
      assert.deepEqual(odd, [400, 400, 400, 404]);
      assert.equal(core.exitCode, null, first.log);
    });
    const lock = () => fs.readFileSync(path.join(paths.data, "vault.lock"), "utf8");
    const held = lock();
    const beside = await again();
    const alive = (await get("/api/snapshot")).code;
    ok("второе ядро на том же порту и с той же папкой: выходит с кодом 1 и словами, первое отвечает и держит хранилище", () => {
      assert.equal(beside[0], 1, beside[1]);
      assert.match(beside[1], new RegExp(`порт ${port} занят: Jarvis уже запущен`));
      assert.deepEqual([alive, lock()], [200, held]);
    });
  } finally {
    core.kill();
    await until(() => gone(core));
  }
  // Первое ядро в свою папку пишет и само, поэтому след второго виден только без него: порт держит проверка, а в папках —
  // то, что старт трогает: испорченные настройки, память без заготовки, незаконченная загрузка
  fs.writeFileSync(file, text);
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

async function background() {
  const was = console.error;
  const said: string[] = [];
  console.error = (...a: unknown[]) => void said.push(a.join(" "));
  let calls = 0, inside = 0, most = 0;
  const slow = every(10, "медленный", async () => {
    most = Math.max(most, ++inside);
    await wait(60);
    inside--;
    calls++;
    throw new Error("сбой тика");
  });
  await until(() => calls >= 3);
  clearInterval(slow);
  await quietly("другой", () => {
    throw new Error("сразу");
  });
  console.error = was;
  ok("таймер: сбой тика не останавливает ни ядро, ни таймер, одинаковая ошибка — одной строкой; долгий тик на себя не накладывается", () => {
    assert.ok(calls >= 3);
    assert.equal(most, 1);
    assert.deepEqual(said, ["[медленный] сбой тика", "[другой] сразу"]);
  });

  const dir = path.join(paths.home, "watched");
  const seen: (string | null)[] = [];
  const check = keepWatch("проба", dir, true, (f) => void seen.push(f));
  const hit = async (name: string) => {
    seen.length = 0;
    fs.writeFileSync(path.join(dir, name), "x");
    return until(() => seen.includes(name), 2000);
  };
  check();
  fs.mkdirSync(dir);
  check();
  const appeared = await hit("a.txt");
  fs.rmSync(dir, { recursive: true });
  await wait(150);
  seen.length = 0;
  await wait(100);
  const storm = seen.length;
  check();
  fs.mkdirSync(dir);
  check();
  const again = await hit("b.txt");
  fs.rmSync(dir, { recursive: true });
  await wait(100);
  check();
  ok("наблюдение включается, когда папка появилась, удаление папки не сыплет событиями, новая папка снова под наблюдением", () => {
    assert.deepEqual([appeared, storm, again], [true, 0, true]);
  });
}

function sse() {
  const hub = new Hub();
  const attach = (since: number) => {
    let out = "";
    hub.attach({ headers: {}, on: () => undefined } as any, { writeHead: () => undefined, write: (s: string) => ((out += s), true) } as any, String(since));
    return [...out.matchAll(/event: ([\w-]+)\ndata: (.*)\n/g)].map((m) => `${m[1]} ${m[2]}`);
  };
  hub.send("session", { id: "s1" });
  for (let i = 1; i <= 900; i++) hub.send(i % 2 ? "runs" : "machine", { i });
  ok("буфер событий: из повторяющихся снимков остаётся последний каждого вида, единичные события ими не вытесняются", () => {
    assert.deepEqual(attach(0), ['session {"id":"s1"}', 'runs {"i":899}', 'machine {"i":900}']);
    assert.deepEqual(attach(900), ['machine {"i":900}']);
    assert.deepEqual(attach(901), []);
  });
  for (let i = 0; i < 500; i++) hub.send("session", { id: `n${i}` });
  ok("буфер событий: пропущенное уже вытеснено или номер из прошлой жизни ядра — reset", () => {
    assert.deepEqual(attach(901), ["reset {}"]);
    assert.equal(attach(1401 - 10).length, 10);
    assert.deepEqual(attach(99999), ["reset {}"]);
  });
}

const user = (text: string, at: number, cwd = "C:\\x") => JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), cwd, message: { role: "user", content: text } }) + "\n";
const reply = (text: string, at: number, id: string) => JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message: { id, model: "m", content: [{ type: "text", text }] } }) + "\n";
const tool = (name: string, at: number, id: string) => JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message: { id, model: "m", content: [{ type: "tool_use", name, input: { file_path: "a/b.ts" } }] } }) + "\n";

async function history() {
  const root = path.join(paths.home, "hist");
  const idx = new HistoryIndex(path.join(paths.home, "hist-cache.json"), root);
  const empty = await idx.scan();
  ok("история: папки ещё нет — пустой проход, а не ошибка", () => assert.deepEqual([empty.changed, empty.removed], [[], []]));

  const put = (key: string, id: string, text: string, at: number) => {
    const f = path.join(root, key, `${id}.jsonl`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    fs.utimesSync(f, at / 1000, at / 1000);
    return f;
  };
  const T = Date.now() - 3600e3;
  const old = put("old", "same", user("старое место", T), T);
  const fresh = put("new", "same", user("новое место, длиннее прежнего", T + 1000), T + 60e3);
  put("new", "other", user("другая", T), T);
  const first = await idx.scan();
  const second = await idx.scan();
  const touchedOld = await idx.updateFile(old);
  ok("история: одна сессия в двух папках — запись по свежему файлу, повторный проход и событие о старом ничего не меняют", () => {
    assert.equal(first.changed.length, 2);
    assert.deepEqual([second.changed.length, second.removed.length, touchedOld], [0, 0, null]);
    assert.equal(idx.records.get("same")!.file, fresh);
    assert.equal(idx.records.get("same")!.prompts, 1);
  });
  fs.rmSync(old);
  await idx.updateFile(old);
  const kept = idx.records.has("same");
  fs.rmSync(path.join(root, "new", "other.jsonl"));
  await idx.updateFile(path.join(root, "new", "other.jsonl"));
  ok("история: удаление старого файла сессию не трогает, удаление её файла — убирает", () => assert.deepEqual([kept, idx.records.has("other")], [true, false]));

  put("new", "bad", user("не читается", T), T);
  put("new", "good", user("читается", T), T - 1000);
  const warn = console.warn;
  const said: string[] = [];
  console.warn = (...a: unknown[]) => void said.push(a.join(" "));
  const inner = idx as unknown as { refresh: (f: string, st?: fs.Stats) => Promise<SessionRecord | null> };
  const real = inner.refresh.bind(idx);
  inner.refresh = (f, st) => (path.basename(f) === "bad.jsonl" ? Promise.reject(new Error("EBUSY")) : real(f, st));
  const part = await idx.scan();
  inner.refresh = real;
  const rest = await idx.scan();
  console.warn = warn;
  ok("история: один нечитаемый файл прохода не обрывает, следующий проход его дочитывает", () => {
    assert.deepEqual([part.changed.map((r) => r.id), rest.changed.map((r) => r.id)], [["good"], ["bad"]]);
    assert.match(said.join(), /bad\.jsonl: EBUSY/);
  });
}

async function live() {
  const now = Date.now();
  const f = path.join(paths.home, "tail.jsonl");
  // Больше начального хвоста: событие окна пульса лежит глубже полумегабайта
  const pad = JSON.stringify({ type: "progress", timestamp: new Date(now - 60e3).toISOString(), text: "п".repeat(100_000) }) + "\n";
  fs.writeFileSync(f, user("давно", now - PULSE_WINDOW - 60e3) + tool("Edit", now - 120e3, "m1") + pad.repeat(5) + reply("первый ответ", now - 50e3, "m2"));
  const a = (await readTail(f, now))!;
  const line = reply("второй ответ", now - 10e3, "m3");
  fs.appendFileSync(f, tool("Read", now - 20e3, "m2") + line.slice(0, 40));
  const half = (await readTail(f, now))!;
  fs.appendFileSync(f, line.slice(40));
  // Прочитанное начало портим: второй раз его читать незачем
  const fd = fs.openSync(f, "r+");
  fs.writeSync(fd, "#".repeat(300), 0);
  fs.closeSync(fd);
  const b = (await readTail(f, now))!;
  ok("хвост живой сессии: окно пульса собирается целиком, прирост дочитывается с прошлого места, недописанная строка ждёт", () => {
    assert.deepEqual(a.pulses.map((p) => p.k), ["tool", "reply"]);
    assert.deepEqual([a.lastReply, a.doing], ["первый ответ", null]);
    assert.deepEqual([half.lastReply, half.doing, half.pulses.length], ["первый ответ", "Read · a/b.ts", 3]);
    assert.deepEqual([b.lastReply, b.doing, b.pulses.map((p) => p.k)], ["второй ответ", null, ["tool", "reply", "tool", "reply"]]);
  });
  fs.writeFileSync(f, reply("файл начат заново", now, "m9"));
  const c = (await readTail(f, now))!;
  ok("хвост живой сессии: файл стал короче — читается заново", () => assert.deepEqual([c.lastReply, c.pulses.length], ["файл начат заново", 1]));

  fs.mkdirSync(paths.sessions, { recursive: true });
  const reg = (name: string, v: unknown) => fs.writeFileSync(path.join(paths.sessions, name), JSON.stringify(v));
  reg("1.json", { pid: process.pid, sessionId: "без папки" });
  reg("2.json", null);
  reg("3.json", { pid: process.pid, sessionId: "s3", cwd: "C:\\x", status: "busy" });
  const list = await readLive(() => null);
  ok("реестр живых сессий: запись без рабочей папки пропускается, остальные видны", () => assert.deepEqual(list.map((l) => l.sessionId), ["s3"]));
}

const rec = (id: string, cwd: string, at: number): SessionRecord =>
  ({ id, cwd, startedAt: at, lastAt: at, replies: 1, prompts: 1, tokens: { output: 1 }, days: {}, customTitle: id, lastReply: null }) as unknown as SessionRecord;

async function projects() {
  const docs = paths.documents;
  // Сам Jarvis в списке всегда, где бы ни лежал его репозиторий; дальше проверяются остальные
  const others = async (...a: Parameters<typeof buildProjects>) => {
    const list = await buildProjects(...a);
    assert.equal(list.filter((p) => p.path === paths.code).length, 1);
    return list.filter((p) => p.path !== paths.code);
  };
  const at = Date.now() - 3600e3;
  const pagesDir = path.join(paths.home, "agent", "projects");
  const none = await others([rec("s", path.join(docs, "Мой Сайт", "app", "src"), at)], {}, {}, { pagesDir });
  ok("проекты: без «Документов» список собирается из истории; удалённый проект — под именем и путём своей папки, а не подпапки", () => {
    assert.deepEqual(none.map((p) => [p.id, p.name, p.path, p.kind]), [["doc:мой сайт", "Мой Сайт", path.join(docs, "Мой Сайт"), "documents"]]);
  });

  // Основной проект и рабочая копия рядом
  const dir = (...p: string[]) => (fs.mkdirSync(path.join(docs, ...p), { recursive: true }), path.join(docs, ...p));
  const stamp = (n: number) => Math.round(at / 1000) + n;
  const commit = (n: number, m: string) => `0 1 U <u@x> ${stamp(n)} +0300\tcommit: ${m}\n`;
  dir("Main", ".git", "logs");
  fs.writeFileSync(path.join(docs, "Main", ".git", "HEAD"), "ref: refs/heads/main\n");
  const reflog = path.join(docs, "Main", ".git", "logs", "HEAD");
  fs.writeFileSync(reflog, commit(1, "Работа") + Array.from({ length: 60 }, (_, i) => commit(2 + i, "OPS_LOG: перезагрузка")).join(""));
  const wt = dir("Main-wt");
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(docs, "Main", ".git", "worktrees", "Main-wt")}\n`);
  ok("коммиты: автозаписи журнала не занимают места в счёте — работа видна и за их пачкой", () => assert.deepEqual(readCommits(path.join(docs, "Main"), 1).map((c) => c.message), ["Работа"]));

  const file = path.join(paths.home, "links.json"), main = path.join(docs, "Main").toLowerCase();
  const seen = new Worktrees(file).mainOf(wt);
  const viaCore = projectIdFor(wt);
  fs.rmSync(wt, { recursive: true });
  const after = new Worktrees(file).mainOf(wt);
  dir("Main-wt");
  const reused = new Worktrees(file).mainOf(wt);
  ok("рабочая копия: связь с основным проектом переживает её удаление и перезапуск ядра, обычная папка с тем же именем связь снимает", () => {
    assert.deepEqual([seen, viaCore, after, reused, new Worktrees(file).mainOf(wt)], [main, "doc:main", main, null, null]);
  });
  fs.rmSync(path.join(docs, "Main-wt"), { recursive: true });

  // Кэш папок: читается только проект, у которого менялась история
  fs.writeFileSync(path.join(dir("Other"), "PROJECT.md"), "> Сейчас: было\n");
  const cache: FolderCache = { dirs: [], roots: [], single: [], facts: new Map(), pins: new Map() };
  const recs = [rec("a", path.join(docs, "Main"), at), rec("b", path.join(docs, "Other"), at), rec("c", path.join(docs, "Main-wt"), at)];
  const now = (list: Awaited<ReturnType<typeof buildProjects>>) => Object.fromEntries(list.map((p) => [p.name, [p.sessionIds.length, p.brief?.now ?? null]]));
  const full = now(await others(recs, {}, {}, { cache, pagesDir }));
  for (const n of ["Main", "Other"]) fs.writeFileSync(path.join(docs, n, "PROJECT.md"), "> Сейчас: стало\n");
  fs.writeFileSync(path.join(dir("Fresh"), "PROJECT.md"), "> Сейчас: новый\n");
  const more = [...recs, rec("d", path.join(docs, "Main"), at + 1), rec("e", path.join(docs, "Fresh"), at)];
  const partial = now(await others(more, {}, {}, { cache, only: new Set(["doc:main"]), pagesDir }));
  const walked = await others(more, {}, {}, { cache, pagesDir });
  ok("проекты: сборка по событию перечитывает только папку своего проекта, счёт сессий — у всех; обход подхватывает остальное; сессии удалённой рабочей копии — у основного", () => {
    assert.deepEqual(full, { Main: [2, null], Other: [1, "было"] });
    assert.deepEqual(partial, { Main: [3, "стало"], Other: [1, "было"], Fresh: [1, "новый"] });
    assert.deepEqual(now(walked), { Main: [3, "стало"], Other: [1, "стало"], Fresh: [1, "новый"] });
    assert.deepEqual(walked.map((p) => p.slug).sort(), ["fresh", "main", "other"]);
  });

  // Страницы: пропавшая папка новой страницы не получает, прежняя уходит в архив через сутки
  const agent = path.join(paths.home, "agent");
  const records = new Map(more.map((r) => [r.id, r]));
  const missing = new Map<string, number>();
  const page = (n: string) => fs.existsSync(path.join(agent, "projects", `${n}.md`));
  const t0 = Date.now();
  const said = buildPages(walked, records, { agent, now: t0, missing });
  const notes = [fs.readFileSync(ownIndex(), "utf8"), page("main")];
  fs.rmSync(ownIndex());
  buildPages(walked, records, { agent, now: t0, missing });
  const built = fs.readFileSync(ownIndex(), "utf8");
  fs.writeFileSync(ownIndex(), `\uFEFF${built.replace("main.md", "старая.md").replaceAll("\n", "\r\n")}`);
  buildPages(walked, records, { agent, now: t0, missing });
  ok("индекс: чужой index.md сборщик не трогает и говорит об этом, страницы собирает; своего нет — заводит, свой после Блокнота (BOM, CRLF) узнаёт и обновляет", () => {
    assert.deepEqual(notes, [NOTES, true]);
    assert.match(said, /INDEX\.md в папке памяти собрало не ядро: файл не тронут/);
    assert.ok(built.includes("main.md"));
    assert.equal(fs.readFileSync(ownIndex(), "utf8"), built);
  });
  const made = ["fresh", "main", "other"].map(page);
  const before = fs.readFileSync(path.join(agent, "projects", "other.md"), "utf8");
  fs.rmSync(path.join(docs, "Other"), { recursive: true });
  const ghosts = await others([...more, rec("x", path.join(docs, "Ghost", "sub"), at)], {}, {}, { pagesDir });
  buildPages(ghosts, records, { agent, now: t0, missing });
  const day0 = [page("other"), page("ghost"), fs.readFileSync(path.join(agent, "projects", "other.md"), "utf8") === before];
  buildPages(ghosts, records, { agent, now: t0 + 25 * 3600e3, missing });
  const index = fs.readFileSync(path.join(agent, "INDEX.md"), "utf8");
  ok("страницы: удалённый проект не получает новую страницу, прежняя сутки стоит нетронутой и уходит в архив, индекс на неё не ссылается", () => {
    assert.deepEqual(made, [true, true, true]);
    assert.ok(before.includes(AUTO_START));
    assert.deepEqual(day0, [true, false, true]);
    assert.deepEqual([page("other"), page("main"), fs.existsSync(path.join(agent, "archive", "pages", "other.md"))], [false, true, true]);
    assert.ok(!/other\.md|ghost\.md/.test(index) && index.includes("main.md"));
  });

  // Папка пропала на минуту, вернулась, позже пропала снова: сутки считаются от последней пропажи
  const fresh = path.join(docs, "Fresh");
  const steps: boolean[] = [];
  const build = (hours: number, there: boolean) => {
    if (there) fs.mkdirSync(fresh, { recursive: true });
    else fs.rmSync(fresh, { recursive: true, force: true });
    buildPages(walked, records, { agent, now: t0 + hours * 3600e3, missing });
    steps.push(page("fresh"));
  };
  fs.appendFileSync(path.join(agent, "projects", "fresh.md"), "\n- заметка ведущего\n");
  build(30, false);
  build(31, true);
  build(77, false);
  build(78, true);
  const kept = fs.readFileSync(path.join(agent, "projects", "fresh.md"), "utf8").includes("- заметка ведущего");
  build(79, false);
  build(104, false);
  ok("страницы: вернувшаяся папка проекта снимает счёт — вторая короткая пропажа страницу не архивирует, сутки подряд — архивируют", () => {
    assert.deepEqual([steps, kept], [[true, true, true, true, true, false], true]);
    assert.ok(fs.existsSync(path.join(agent, "archive", "pages", "fresh.md")));
  });
}
