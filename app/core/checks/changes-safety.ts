// Разбор изменений, чего он не должен испортить: чужое место на диске, похожий блок, только что сохранённый файл, обрыв на
// середине записи, ключи на экране, правки, конца которых ядро не видело, и место на диске. Каждый случай сам по себе.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Changes } from "../changes.ts";
import { ChangesDesk } from "../changes-desk.ts";
import { carry } from "../line-carry.ts";
import type { Run } from "../runner.ts";
import { ok } from "./kit.ts";

const lines = (n: number) => Array.from({ length: n }, (_, i) => `строка ${i + 1}\n`).join("");
const fakeRun = (cwd: string, id = "run-1", over: Record<string, unknown> = {}) => {
  const r = { id, kind: "worker", role: "work", mode: "auto", title: `Исполнитель ${id}`, cwd, status: "idle", isActive: false, items: [] as unknown[], carry: [] as string[], notes: [] as string[], openSurvey: () => null, note: (t: string) => void r.notes.push(t), ...over };
  return r as typeof r & Run;
};
const refused = async (fn: () => unknown, re: RegExp) => {
  await assert.rejects(async () => void (await fn()), (e: Error & { code?: number }) => e.code === 409 && re.test(e.message));
};

/** Папка проекта, журнал и исполнитель; restart — то же после перезапуска ядра. */
function bench(root: string, cap?: { run: number; total: number }) {
  const [cwd, store] = [path.join(root, "проект"), path.join(root, "store")];
  fs.mkdirSync(cwd);
  const run = fakeRun(cwd);
  let n = 0;
  const b = {
    cwd, store, run, root, log: new Changes(store, cap), desk: null as unknown as ChangesDesk,
    at: (f: string) => path.join(cwd, f),
    read: (f: string) => fs.readFileSync(path.join(cwd, f), "utf8"),
    put(f: string, body: string) {
      fs.mkdirSync(path.dirname(b.at(f)), { recursive: true });
      fs.writeFileSync(b.at(f), body);
    },
    edit(f: string, body: string, r = run) {
      const id = `call-${++n}`;
      b.log.before(r, id, "Edit", { file_path: f });
      b.put(f, body);
      b.log.after(r, id);
    },
    /** Перенос одним вызовом, как у Codex. */
    move(from: string, to: string, body: string) {
      const id = `call-${++n}`;
      b.log.before(run, id, "Edit", { file_path: from });
      b.log.before(run, `${id}#1`, "Write", { file_path: to });
      fs.rmSync(b.at(from));
      b.put(to, body);
      b.log.after(run, id);
    },
    file: async (f: string) => (await b.desk.view(run.id)).files.find((x) => x.path === f)!,
    async giveBack(f: string) {
      const { id } = await b.file(f);
      return b.desk.giveBack(run.id, id, undefined, b.desk.preview(run.id, id).stamp);
    },
    restart() {
      b.log = new Changes(store, cap);
      b.desk = new ChangesDesk({ changes: b.log, get: () => run, runs: () => [run] });
      b.desk.resumeAll?.();
    },
  };
  b.restart();
  return b;
}

/** Заменить папку проекта ссылкой на папку снаружи с тем же содержимым. */
function swap(b: ReturnType<typeof bench>, dir: string): string {
  const out = path.join(b.root, "снаружи");
  if (fs.existsSync(b.at(dir))) fs.renameSync(b.at(dir), out);
  else fs.mkdirSync(out);
  fs.symlinkSync(out, b.at(dir), "junction");
  return out;
}

/**
 * Обрыв на записи файла target: прямая запись успевает положить половину, переименование не случается. power — выключилось
 * всё ядро: после обрыва на диск не ложится уже ничего. Иначе не пишется только сам файл.
 */
async function cut(target: string, power: boolean, fn: () => unknown) {
  const real = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync, rmSync: fs.rmSync };
  let dead = false;
  const hit = (...files: unknown[]) => {
    if (files.includes(target) || (dead && power)) {
      dead = true;
      throw new Error("обрыв");
    }
  };
  Object.assign(fs, {
    writeFileSync: (f: string, body: Buffer | string, o?: object) => {
      if (f === target && !(dead && power)) real.writeFileSync(f, Buffer.from(body as string).subarray(0, 5));
      hit(f);
      real.writeFileSync(f, body, o);
    },
    renameSync: (a: string, z: string) => (hit(a, z), real.renameSync(a, z)),
    rmSync: (f: string, o?: object) => (hit(f), real.rmSync(f, o)),
  });
  try {
    await assert.rejects(async () => void (await fn()));
    assert.ok(dead);
  } finally {
    Object.assign(fs, real);
  }
}

const OURS = /^\..+\.jarvis-[0-9a-f]{8}\.tmp$/;
/** Всё, чем ядро могло бы изменить диск. */
const WRITES = ["writeFileSync", "appendFileSync", "renameSync", "rmSync", "unlinkSync", "rmdirSync", "mkdirSync", "copyFileSync", "cpSync", "linkSync", "symlinkSync", "truncateSync", "chmodSync", "utimesSync", "openSync", "createWriteStream"] as const;

/**
 * Старт ядра после обрыва. Записи в папку проекта ловятся по вызовам и по самой папке (содержимое и время каждого файла):
 * уйти может только временный файл Jarvis. Возвращает строку для владельца.
 */
async function restartQuietly(b: ReturnType<typeof bench>): Promise<string> {
  const tree = () => fs.readdirSync(b.cwd).filter((f) => !OURS.test(f)).map((f) => [f, b.read(f), fs.statSync(b.at(f)).mtimeMs]);
  const was = tree();
  const real = Object.fromEntries(WRITES.map((k) => [k, fs[k]])) as Record<string, (...a: unknown[]) => unknown>;
  const seen: string[] = [];
  Object.assign(fs, Object.fromEntries(WRITES.map((k) => [k, (...a: unknown[]) => {
    // readFileSync открывает файл этим же openSync, только на чтение
    if (k !== "openSync" || (a[1] !== undefined && a[1] !== "r")) for (const p of a.slice(0, 2)) if (typeof p === "string" && p.startsWith(b.cwd) && !(k === "rmSync" && OURS.test(path.basename(p)))) seen.push(`${k} ${p}`);
    return real[k]!(...a);
  }])));
  try {
    b.restart();
  } finally {
    Object.assign(fs, real);
  }
  assert.deepEqual(seen, []);
  assert.deepEqual(tree(), was);
  assert.ok(!fs.readdirSync(b.cwd).some((f) => OURS.test(f)));
  assert.deepEqual(b.log.ops(), []);
  return (await b.desk.view(b.run.id)).notes.join("\n");
}

const before = lines(12);
const after = before.replace("строка 6\n", "правка\n");
const KEY = `sk-ant-api03-${"q".repeat(30)}`;

const cases: [string, (root: string) => unknown][] = [
  ["перенос: правки владельца рядом с фрагментом исполнителя остаются; сам фрагмент изменён или место неясно — отказ, а не порча файла", () => {
    const before = lines(12), after = before.replace("строка 6\n", "правка\nещё правка\n");
    const now = `шапка\n${after}`.replace("строка 5\n", "моя пятая\n").replace("строка 12\n", "");
    assert.equal(carry(now, after, before), `шапка\n${before}`.replace("строка 5\n", "моя пятая\n").replace("строка 12\n", ""));
    for (const spoiled of [after.replace("ещё правка", "ещё моя правка"), after.replace("правка\nещё правка\n", ""), after.replace("правка\nещё", "правка\nмоё\nещё")]) assert.equal(carry(spoiled, after, before), null);
    assert.equal(carry("x\n}\ny\nz\n}\nв\n", "а\n}\n}\nб\n}\nв\n", "а\n}\nб\n}\nв\n"), null);
  }],
  ["перенос: переводы строк Windows и конец файла без перевода сохраняются", () => {
    const crlf = (s: string) => s.replaceAll("\n", "\r\n");
    const b = crlf(lines(8)), a = b.replace("строка 4\r\n", "новая\r\n");
    assert.equal(carry(a + "хвост", a, b), b + "хвост");
    assert.equal(carry("а\nб\nв\nмоё\n", "а\nб\nв\n", "а\nб"), "а\nб\nмоё\n");
  }],
  ["возврат дальше, отмена до и после доставки, спящий запуск после перезапуска", async root => {
    const b = bench(root), id = b.run.id;
    Object.assign(b.run, {
      isAlive: false, status: "stopped", live: () => assert.fail("спящий процесс не вызывается"),
      items: ["2", "3"].map(uuid => ({ k: "user", uuid, id: uuid })), view: () => ({ can: ["rewindFiles"] }),
    });
    b.put("a", "1");
    for (const n of ["2", "3"]) { b.log.point(id, n); b.edit("a", n); }
    b.restart();
    const back = async (item: string) => {
      const preview = await b.desk.rewind(id, item);
      assert.ok(preview.journalOnly);
      const result = await b.desk.rewind(id, item, preview.stamp);
      assert.ok(result.undo);
      return result.undo;
    };
    Object.assign(b.run, { hasBackground: true });
    await refused(() => back("3"), /фоновой команды/);
    Object.assign(b.run, { hasBackground: false });
    const first = await back("3");
    assert.equal(b.read("a"), "2");
    const line = b.run.carry[0]!;
    assert.match(line, /Перечитай/);
    const second = await back("2");
    assert.equal(b.read("a"), "1");
    assert.equal(b.run.carry.length, 2);
    b.desk.undo(id, second);
    assert.equal(b.read("a"), "2");
    assert.deepEqual(b.run.carry, [line]);
    b.run.carry.splice(0);
    b.desk.undo(id, first);
    assert.match(b.run.carry[0]!, /отменил возврат/);
    assert.equal(b.read("a"), "3");
    await back("3");
    b.put("a", "чужая правка");
    const unsafe = await b.desk.rewind(id, "2");
    assert.match(unsafe.rows[0]!.action, /изменён/);
    await refused(() => b.desk.rewind(id, "2", unsafe.stamp), /изменились/);
    assert.equal(b.read("a"), "чужая правка");
  }],
  ["возврат в соседней рабочей копии резервирует обе папки и проверяет исполнителя", async root => {
    const b = bench(root), id = b.run.id, sibling = b.at("../copy");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: b.cwd, stdio: "ignore" });
    git("init", "-q");
    git("commit", "--allow-empty", "-qm", "base");
    git("worktree", "add", "-q", "--detach", sibling);
    Object.assign(b.run, { items: [{ k: "user", uuid: "2", id: "2" }], view: () => ({ can: ["rewindFiles"] }) });
    b.log.point(id, "2");
    b.edit("../copy/file", "новое");
    const other = fakeRun(sibling, "other", { isActive: true });
    const held = new ChangesDesk({ changes: b.log, get: () => b.run, runs: () => [b.run, other] });
    await refused(() => held.rewind(id, "2"), /другой исполнитель/);
    const preview = await b.desk.rewind(id, "2");
    const result = b.desk.rewind(id, "2", preview.stamp);
    assert.ok(b.log.reserved(sibling) && b.log.reserved(b.cwd));
    const done = await result;
    assert.ok(done.undo);
    assert.equal(fs.existsSync(b.at("../copy/file")), false);
    assert.equal(b.log.reserved(sibling), false);
    b.desk.undo(id, done.undo);
    assert.equal(b.read("../copy/file"), "новое");
  }],
  ["частичный список до подтверждения: секрет, чужая папка, изменённый и доступный файлы", async root => {
    const b = bench(root), id = b.run.id;
    Object.assign(b.run, { items: [{ k: "user", uuid: "2", id: "2" }], view: () => ({ can: ["rewindFiles"] }) });
    b.log.point(id, "2");
    for (const f of [".env", "../outside", "other", "ok"]) b.edit(f, "новое");
    b.put("other", "чужое");
    const preview = await b.desk.rewind(id, "2");
    assert.deepEqual(preview.rows.filter(row => row.skip).map(row => row.name), [".env", "../outside", "other"]);
    const done = await b.desk.rewind(id, "2", preview.stamp);
    assert.deepEqual(done.rows, [...preview.rows.slice(0, 3), { ...preview.rows[3], result: "made" }]);
    assert.deepEqual([b.read(".env"), b.read("../outside"), b.read("other"), fs.existsSync(b.at("ok"))], ["новое", "новое", "чужое", false]);
  }],
  ...[false, true].map((crash): [string, (root: string) => unknown] => [
    "возврат к реплике: " + (crash ? "обрыв между файлами, восстановление без записи" : "Edit, Write, оболочка, субагент, чужая правка, гонка и отмена"),
    async root => {
      const b = bench(root), id = b.run.id;
      const paths = ["a.txt", "b.txt", "sub.txt"];
      Object.assign(b.run, {
        isAlive: true, sessionId: "test", items: [{ k: "user", uuid: "point", id: "it" }],
        view: () => ({ can: ["rewindFiles"] }),
        live: async (fn: Function) => ({ ok: await fn({ rewindFiles: (uuid: string, opts: unknown) => {
          assert.deepEqual([uuid, opts], ["point", { dryRun: true }]);
          return { canRewind: true, filesChanged: paths };
        } }) }),
      });
      b.log.point(id, "point");
      b.put("a.txt", before);
      b.edit("a.txt", after);
      for (const [file, name] of [["b.txt", "Write"], ["sub.txt", "Edit"], ["shell.txt", "Bash"]] as const) {
        b.log.before(b.run, file, name, { file_path: file }, file === "sub.txt");
        b.put(file, after);
        b.log.after(b.run, file);
      }
      const show = () => b.desk.rewind(id, "it");
      const preview = await show();
      assert.deepEqual(preview.rows.map(x => x.name), ["a.txt", "b.txt"]);
      const apply = () => b.desk.rewind(id, "it", preview.stamp);
      if (crash) {
        await cut(b.at("b.txt"), true, async () => {
          const outcome = await apply();
          if (outcome.issue) throw new Error(outcome.issue);
        });
        const note = await restartQuietly(b);
        assert.match(note, /a.txt — записан/);
        assert.match(note, /b.txt — не тронут/);
        assert.equal(b.read("a.txt"), before);
        b.desk.undo(id, (await b.desk.view(id)).returns[0]!.id);
        assert.equal(b.read("a.txt"), after);
        return;
      }
      paths.push("../not-mine");
      assert.match((await show()).rows.at(-1)!.action, /вне папки/);
      paths.pop();
      b.put("a.txt", "позже");
      await refused(apply, /изменились/);
      assert.equal(b.read("a.txt"), "позже");
      b.put("a.txt", after);
      const other = fakeRun(b.cwd, "other", { isActive: true });
      const held = new ChangesDesk({ changes: b.log, get: () => b.run, runs: () => [b.run, other] });
      await refused(() => held.rewind(id, "it"), /другой исполнитель/);
      const once = apply();
      await refused(apply, /уже идёт/);
      const done = await once;
      assert.deepEqual([b.read("a.txt"), fs.existsSync(b.at("b.txt")), b.read("shell.txt"), b.read("sub.txt")], [before, false, after, after]);
      assert.ok(done.undo);
      b.desk.undo(id, done.undo);
      assert.deepEqual([b.read("a.txt"), b.read("b.txt")], [after, after]);
      await refused(apply, /изменились/);
    },
  ]),
  ["возврат под руками не идёт: работа, очередь, фон, пауза долгой работы, сосед и чужой возврат в папке, программа без снимков — отказ, файл цел", async (root) => {
    const b = bench(root), id = b.run.id;
    const idle = { isActive: false, status: "idle", hasBackground: false, action: undefined, job: undefined, isAlive: true, sessionId: "s" };
    const seen = { canRewind: true, filesChanged: ["a.txt"], skippedForFailedBackup: 0 as unknown };
    Object.assign(b.run, idle, { items: [{ k: "user", uuid: "p", id: "p" }], view: () => ({ can: ["rewindFiles"] }), live: async () => ({ ok: seen }) });
    b.log.point(id, "p");
    b.put("a.txt", before);
    b.edit("a.txt", after);
    const f = (await b.file("a.txt")).id, stamp = b.desk.preview(id, f).stamp;
    const both = async (re: RegExp, desk = b.desk) => {
      await refused(() => desk.giveBack(id, f, undefined, stamp), re);
      await refused(() => desk.rewind(id, "p"), re);
    };
    for (const [state, re] of [
      [{ isActive: true, status: "working" }, /ещё работает/], [{ status: "queued" }, /в очереди/], [{ hasBackground: true }, /фоновой команды/], [{ action: { busy: true } }, /запроса к программе/], [{ job: { data: { phase: "paused" } } }, /Долгая работа/],
    ] as const) {
      Object.assign(b.run, state);
      await both(re);
      Object.assign(b.run, idle);
    }
    const near = (over: Record<string, unknown>) => new ChangesDesk({ changes: b.log, get: () => b.run, runs: () => [b.run, fakeRun(b.cwd, "other", over)] });
    await both(/на паузе/, near({ job: { data: { phase: "paused" } } }));
    await both(/другой исполнитель/, near({ status: "queued" }));
    const free = b.log.reserve([b.cwd])!;
    await both(/возврат файлов/);
    free();
    Object.assign(seen, { skippedForFailedBackup: 1 });
    await refused(() => b.desk.rewind(id, "p"), /не сохранил все файлы/);
    Object.assign(seen, { skippedForFailedBackup: 0, canRewind: false });
    await refused(() => b.desk.rewind(id, "p"), /./);
    assert.equal(b.read("a.txt"), after);
    const back = await b.giveBack("a.txt");
    assert.equal(b.read("a.txt"), before);
    // Отмена возврата — та же запись в папку: под работой и чужим возвратом она тоже ждёт
    Object.assign(b.run, { isActive: true, status: "working" });
    await refused(() => b.desk.undo(id, back.id), /ещё работает/);
    Object.assign(b.run, idle);
    const taken = b.log.reserve([b.cwd])!;
    await refused(() => b.desk.undo(id, back.id), /возврат файлов/);
    taken();
    assert.equal(b.read("a.txt"), before);
  }],
  // ---------- 1. пути ----------
  ["пути: отмена возврата не пишет через папку, которую подменили ссылкой", async (root) => {
    const b = bench(root);
    b.put("src/a.txt", before);
    b.edit("src/a.txt", after);
    const rec = await b.giveBack("src/a.txt");
    const out = swap(b, "src");
    await refused(() => b.desk.undo(b.run.id, rec.id), /заменили ссылкой/);
    assert.equal(fs.readFileSync(path.join(out, "a.txt"), "utf8"), before);
  }],
  ["пути: файл снаружи, служебный файл git и файл за ссылкой не снимаются и не возвращаются", async (root) => {
    const b = bench(root);
    fs.writeFileSync(path.join(root, "чужой.txt"), "снаружи было\n");
    b.put(".git/hooks/x", "было\n");
    fs.symlinkSync(fs.mkdtempSync(path.join(root, "за-")), b.at("ссылка"), "junction");
    b.put("ссылка/b.txt", "за ссылкой было\n");
    for (const f of ["../чужой.txt", ".git/hooks/x", "ссылка/b.txt"]) b.edit(f, "стало\n");
    const { files } = await b.desk.view(b.run.id);
    assert.equal(files.length, 3);
    for (const f of files) {
      assert.deepEqual([f.hidden, f.hunks.length, !!f.why], [true, 0, true]);
      await refused(() => b.desk.preview(b.run.id, f.id), /./);
    }
    assert.ok(!fs.existsSync(path.join(b.store, b.run.id, "files")));
  }],

  // ---------- 2. место правки ----------
  ["место: рядом появился такой же блок — отказ, а не второй из двух", () => {
    const [was, is] = ["А\nстарое\nБ\nВ\n", "А\nновое\nБ\nВ\n"];
    assert.equal(carry("А\nмоё\nБ\nновое\nБ\nВ\n", is, was), null);
    assert.equal(carry("А\nновое\nБ\nновое\nБ\nВ\n", is, was), null);
    // Те же одинаковые блоки, но нетронутые: порядок строк однозначен
    const [two, one] = ["а {\n  x\n}\nб {\n  x\n}\n", "а {\n  x\n}\nб {\n  y\n}\n"];
    assert.equal(carry(`шапка\n${one}`, one, two), `шапка\n${two}`);
  }],

  // ---------- 3. запись ----------
  ["запись: сохранённое владельцем между сверкой и записью не затирается ни возвратом, ни отменой", async (root) => {
    const b = bench(root);
    b.put("a.txt", before);
    b.edit("a.txt", after);
    /** Владелец сохраняет файл, когда ядро его уже прочитало и собирается писать. */
    const meanwhile = (name: "put" | "bytes", body: string) => {
      const real = b.log[name] as (...a: unknown[]) => unknown;
      Object.assign(b.log, { [name]: (...a: unknown[]) => {
        Object.assign(b.log, { [name]: real });
        fs.writeFileSync(b.at("a.txt"), body);
        return real.apply(b.log, a);
      } });
    };
    const { id } = await b.file("a.txt");
    const { stamp } = b.desk.preview(b.run.id, id);
    meanwhile("put", `моё\n${after}`);
    await refused(() => b.desk.giveBack(b.run.id, id, undefined, stamp), /изменился/);
    assert.equal(b.read("a.txt"), `моё\n${after}`);
    assert.equal((await b.desk.view(b.run.id)).returns.length, 0);

    const rec = await b.giveBack("a.txt");
    meanwhile("bytes", `моё\n${before}и это моё\n`);
    await refused(() => b.desk.undo(b.run.id, rec.id), /изменился/);
    assert.equal(b.read("a.txt"), `моё\n${before}и это моё\n`);
    assert.equal((await b.desk.view(b.run.id)).returns.length, 1);
    assert.deepEqual(fs.readdirSync(b.cwd), ["a.txt"]);
  }],
  ["обрыв до замены: на старте ядро в проект не пишет, говорит «файл не тронут», и возврат нажимается снова", async (root) => {
    const b = bench(root);
    b.put("a.txt", before);
    b.edit("a.txt", after);
    const { id } = await b.file("a.txt");
    const { stamp } = b.desk.preview(b.run.id, id);
    await cut(b.at("a.txt"), true, () => b.desk.giveBack(b.run.id, id, undefined, stamp));
    assert.equal(fs.readdirSync(b.cwd).length, 2);
    assert.match(await restartQuietly(b), /^Возврат «a\.txt, файл целиком» прервался: файл не тронут\.$/m);
    const v = await b.desk.view(b.run.id);
    assert.deepEqual([b.read("a.txt"), v.returns.length, v.files.length], [after, 0, 1]);
    b.desk.undo(b.run.id, (await b.giveBack("a.txt")).id);
    assert.equal(b.read("a.txt"), after);
  }],
  ["обрыв после замены: на старте ядро в проект не пишет, говорит «файл возвращён», и возврат отменяется", async (root) => {
    const b = bench(root);
    b.put("a.txt", before);
    b.edit("a.txt", after);
    // Файл заменён, а журнал правок записаться не успел
    b.log.save = () => {
      throw new Error("обрыв");
    };
    await assert.rejects(b.giveBack("a.txt"));
    assert.equal(b.read("a.txt"), before);
    assert.match(await restartQuietly(b), /прервался: файл возвращён\./);
    const v = await b.desk.view(b.run.id);
    assert.deepEqual([v.returns.length, v.returns[0]!.ended, v.files.length], [1, undefined, 0]);
    b.desk.undo(b.run.id, v.returns[0]!.id);
    assert.equal(b.read("a.txt"), after);
  }],
  ["занятый файл: сохранённое между попытками замены не затирается", async (root) => {
    const b = bench(root);
    b.put("a.txt", before);
    b.edit("a.txt", after);
    const { id } = await b.file("a.txt");
    const { stamp } = b.desk.preview(b.run.id, id);
    const real = fs.renameSync;
    let busy = 0;
    Object.assign(fs, { renameSync: (a: string, z: string) => {
      if (z !== b.at("a.txt") || busy++) return real(a, z);
      // Редактор держал файл, потому что как раз его сохранял
      fs.writeFileSync(z, `моё\n${after}`);
      throw Object.assign(new Error("занят"), { code: "EBUSY" });
    } });
    try {
      await refused(() => b.desk.giveBack(b.run.id, id, undefined, stamp), /изменился/);
    } finally {
      Object.assign(fs, { renameSync: real });
    }
    assert.deepEqual([busy, b.read("a.txt"), fs.readdirSync(b.cwd)], [1, `моё\n${after}`, ["a.txt"]]);
  }],
  ["корень проекта подменили ссылкой: ни отмена, ни возврат в другую папку не пишут", async (root) => {
    const b = bench(root);
    for (const f of ["a.txt", "b.txt"]) {
      b.put(f, before);
      b.edit(f, after);
    }
    const rec = await b.giveBack("a.txt");
    const out = path.join(root, "другая");
    fs.renameSync(b.cwd, out);
    fs.symlinkSync(out, b.cwd, "junction");
    await refused(() => b.desk.undo(b.run.id, rec.id), /другое место/);
    const f = await b.file("b.txt");
    await refused(() => b.desk.preview(b.run.id, f.id), /другое место/);
    assert.deepEqual([b.read("a.txt"), b.read("b.txt"), fs.readdirSync(out)], [before, after, ["a.txt", "b.txt"]]);
  }],
  ["запись: занятый файл цел, а запись о возврате не пропадает, пока отмена не легла", async (root) => {
    const b = bench(root);
    b.put("a.txt", before);
    b.edit("a.txt", after);
    const rec = await b.giveBack("a.txt");
    await cut(b.at("a.txt"), false, () => b.desk.undo(b.run.id, rec.id));
    b.restart();
    assert.deepEqual([b.read("a.txt"), (await b.desk.view(b.run.id)).returns.length], [before, 1]);
    b.desk.undo(b.run.id, rec.id);
    assert.equal(b.read("a.txt"), after);
  }],

  // ---------- 4. снимки и показ ----------
  ["показ: файл ключей виден как изменённый, содержимого нет ни на экране, ни в журнале", async (root) => {
    const b = bench(root);
    b.put(".env", "НИЧЕЙ=один-два\n");
    b.edit(".env", "НИЧЕЙ=три-четыре\n");
    const v = await b.desk.view(b.run.id);
    assert.deepEqual(v.files.map((f) => [f.path, f.hidden, f.hunks.length]), [[".env", true, 0]]);
    assert.match(v.files[0]!.why!, /содержимое скрыто/);
    assert.equal(b.desk.count(b.run.id).files, 1);
    assert.ok(!/один-два|три-четыре/.test(JSON.stringify(v) + fs.readFileSync(path.join(b.store, b.run.id, "index.json"), "utf8")));
    assert.ok(!fs.existsSync(path.join(b.store, b.run.id, "files")));
  }],
  ["показ: изменённое командой — ключи и файлы за ссылкой не читаются", async (root) => {
    const b = bench(root);
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...a], { cwd: b.cwd, stdio: "ignore" });
    git("init", "-q");
    b.put(".env", "НИЧЕЙ=один-два\n");
    b.put("a.txt", before);
    git("add", "-f", ".");
    git("commit", "-qm", "0");
    const out = fs.mkdtempSync(path.join(root, "за-"));
    fs.writeFileSync(path.join(out, "x.txt"), "личное снаружи\n");
    Object.assign(b.run, { isActive: true });
    b.log.turn(b.run);
    await (b.log as unknown as { turns: Map<string, Promise<unknown>> }).turns.get(b.run.id);
    b.put(".env", "НИЧЕЙ=три-четыре\n");
    b.put("a.txt", after);
    fs.symlinkSync(out, b.at("ссылка"), "junction");
    Object.assign(b.run, { isActive: false });
    b.log.turn(b.run);
    await b.log.settled(b.run.id);
    const v = await b.desk.view(b.run.id);
    assert.equal(v.files.find((f) => f.path === "a.txt")!.hunks.length, 1);
    assert.equal(v.files.find((f) => f.path === ".env")!.hidden, true);
    assert.ok(!/один-два|три-четыре|личное снаружи/.test(JSON.stringify(v) + fs.readFileSync(path.join(b.store, b.run.id, "index.json"), "utf8")));
  }],
  ["показ: похожее на ключ в обычном файле скрыто на экране и в предпросмотре, а возвращается как было", async (root) => {
    const b = bench(root);
    b.put("a.ts", `const k = "${KEY}";\nа\n`);
    b.edit("a.ts", "const k = env();\nа\n");
    const v = await b.desk.view(b.run.id);
    assert.ok(!JSON.stringify([v, b.desk.preview(b.run.id, v.files[0]!.id)]).includes("q".repeat(12)));
    await b.giveBack("a.ts");
    assert.equal(b.read("a.ts"), `const k = "${KEY}";\nа\n`);
  }],

  // ---------- 5. правка без точного конца ----------
  ["субагент: конца правки ядро не видело — чужая строка не уходит вместе с возвратом, причина на экране", async (root) => {
    const b = bench(root);
    b.put("a.txt", before);
    Object.assign(b.run, { isActive: true });
    b.log.turn(b.run);
    b.log.before(b.run, "sub", "Edit", { file_path: "a.txt" });
    b.put("a.txt", after);
    // Пока ход идёт, владелец дописывает своё; ответа на вызов субагента ядро не получает
    b.put("a.txt", `моё\n${after}`);
    Object.assign(b.run, { isActive: false });
    b.log.turn(b.run);
    const f = await b.file("a.txt");
    await refused(() => b.desk.preview(b.run.id, f.id), /не видело, когда эта правка закончилась/);
    await refused(() => b.desk.preview(b.run.id, f.id, "0.0"), /не видело, когда эта правка закончилась/);
    assert.match(f.why!, /субагентов Codex/);
    assert.equal(b.read("a.txt"), `моё\n${after}`);
  }],

  // ---------- 7. место на диске ----------
];

export async function changesSafety() {
  for (const [name, fn] of cases) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-safety-")));
    let error: unknown;
    try {
      await fn(root);
    } catch (e) {
      error = e;
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    ok(name, () => {
      if (error) throw error;
    });
  }
}
