// Память машины: ожидание старта при нехватке памяти, автостарт, тревога и её частота, снимок процессов с кэшем.
// Только подменённые замеры: настоящая память, PowerShell и ps не трогаются.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { ALARM_GAP_MS, GB, Machine, alarmStep, type AlarmState } from "../machine.ts";
import { loadSettings } from "../schedule.ts";
import { fakeSettings, jarvisTools, multiSdk, ok, reply, say, endTurn, tick } from "./kit.ts";

export async function machine() {
  console.log("Память машины:");

  ok("тревога: только два замера подряд ниже 3 ГБ; повтор не чаще раза в 10 минут; замер выше порога сбрасывает счёт", () => {
    const st: AlarmState = { low: 0, lastAt: -Infinity };
    const t0 = 1_000_000;
    const seq = [
      alarmStep(st, 2 * GB, t0),
      alarmStep(st, 2 * GB, t0 + 30e3),
      alarmStep(st, 2 * GB, t0 + 60e3),
      alarmStep(st, 5 * GB, t0 + 90e3),
      alarmStep(st, 2 * GB, t0 + ALARM_GAP_MS + 31e3),
      alarmStep(st, 2 * GB, t0 + ALARM_GAP_MS + 60e3),
    ];
    assert.deepEqual(seq, [false, true, false, false, false, true]);
    // ровно на границе 3 ГБ — не тревога
    const edge: AlarmState = { low: 0, lastAt: -Infinity };
    assert.deepEqual([alarmStep(edge, 3 * GB, 0), alarmStep(edge, 3 * GB, 1)], [false, false]);
  });

  ok("загрузка процессора — по разнице двух тиков; до второго тика её нет", () => {
    let idle = 100, busy = 100;
    const m = new Machine({ mem: () => ({ free: 10 * GB, total: 64 * GB }), cpus: () => [{ model: "x", speed: 1, times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }] });
    m.tick();
    const first = m.cpuPct();
    idle += 25;
    busy += 75;
    m.tick();
    assert.deepEqual([first, m.cpuPct()], [null, 75]);
  });

  // Снимок процессов: топ-5 по памяти, группа копий одной программы, кэш 30 секунд, один снимок на параллельные вызовы
  {
    let calls = 0;
    let now = 0;
    const whisper = Array.from({ length: 9 }, (_, i) => ({ name: "whisper.exe", pid: 100 + i, bytes: 2.9 * GB, cmd: `whisper.exe --model large-v3 clip${i}.wav` }));
    const procs = [...whisper, { name: "chrome.exe", pid: 7, bytes: 3.5 * GB, cmd: "chrome.exe --type=renderer   --lang=ru" }, ...Array.from({ length: 30 }, (_, i) => ({ name: "svchost.exe", pid: 500 + i, bytes: 20 * 2 ** 20, cmd: "" }))];
    const m = new Machine({ now: () => now, procs: async () => (calls++, procs) });
    const [a, b] = await Promise.all([m.top(), m.top()]);
    now += 10_000;
    await m.top();
    now += 30_000;
    await m.top();
    ok("топ процессов: пять самых тяжёлых с МБ и началом команды, копии одной программы суммой; снимок с кэшем на 30 секунд", () => {
      assert.deepEqual(a, b);
      assert.deepEqual(a.list.map((p) => [p.name, p.pid]), [["chrome.exe", 7], ["whisper.exe", 100], ["whisper.exe", 101], ["whisper.exe", 102], ["whisper.exe", 103]]);
      assert.equal(a.list[0]!.cmd, "chrome.exe --type=renderer --lang=ru");
      assert.equal(a.list[1]!.mb, Math.round((2.9 * GB) / 2 ** 20));
      assert.match(a.groups, /^whisper\.exe ×9 — 26,1 ГБ$/);
      assert.equal(calls, 2);
    });
    const broken = new Machine({ procs: async () => Promise.reject(new Error("нет PowerShell")) });
    const got = await broken.top();
    ok("снимок процессов упал — пустой список, а не ошибка", () => assert.deepEqual(got, { list: [], groups: "" }));
  }

  ok("порог в настройках: старый файл без поля и неверное значение — 6 ГБ, ноль — выключено", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-mem-"));
    const file = path.join(dir, "settings.json");
    try {
      fs.writeFileSync(file, JSON.stringify({ autonomy: "delegate" }));
      const old = loadSettings({ file }).memFloorGb;
      fs.writeFileSync(file, JSON.stringify({ memFloorGb: 2.5 }));
      const bad = loadSettings({ file }).memFloorGb;
      fs.writeFileSync(file, JSON.stringify({ memFloorGb: 0 }));
      const off = loadSettings({ file }).memFloorGb;
      assert.deepEqual([old, bad, off], [6, 6, 0]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Ядро с подменённой памятью: ожидание, автостарт, «Запустить всё равно», тревога
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-memproj-"));
  const projs = [{ id: "doc:orion", name: "Orion", path: dir }] as any[];
  const mem = { free: 2 * GB, total: 64 * GB };
  let now = 5_000_000;
  let procCalls = 0;
  const machineFake = new Machine({
    mem: () => mem,
    now: () => now,
    procs: async () => (procCalls++, [
      { name: "whisper.exe", pid: 41, bytes: 3 * GB, cmd: "whisper.exe --token sk-test-not-a-key a.wav" },
      { name: "whisper.exe", pid: 42, bytes: 3 * GB, cmd: "whisper.exe b.wav" },
      { name: "whisper.exe", pid: 43, bytes: 3 * GB, cmd: "whisper.exe c.wav" },
      { name: "node.exe", pid: 9, bytes: 1 * GB, cmd: "node vite" },
    ]),
  });
  const notices: { tone: string; title: string; detail?: string }[] = [];
  let floor: number | undefined = 6;
  const { sessions, q } = multiSdk();
  const c = new Control({
    emit: () => undefined,
    projects: () => projs,
    liveState: () => ({}),
    searchSessions: () => "",
    buildPages: async () => "",
    onRateLimit: () => undefined,
    settings: () => fakeSettings(floor === undefined ? {} : { memFloorGb: floor }),
    onNotice: (n: { tone: string; title: string; detail?: string }) => void notices.push(n),
    machine: machineFake,
    query: q,
    persist: false,
    reportGapMs: 0,
  } as any);
  c.sendJarvis("Запусти три задачи по Ориону");
  await tick();
  const js = sessions[0]!;
  reply(js, say("Запускаю."));
  await endTurn(js);
  const sent = [] as string[];
  for (const t of ["Поправь заголовок", "Собери сборку", "Проверь ссылки"]) sent.push((await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role: "work", task: t }, {})).content[0].text as string);
  await tick();
  const workers = c.list().filter((v) => v.kind === "worker");
  const listed = (await jarvisTools(js).list_workers.handler({}, {})).content[0].text as string;
  ok("мало памяти: запуск ждёт старта с причиной в ответе dispatch_worker, list_workers, снимке и ленте; процесса нет", () => {
    assert.equal(sessions.length, 1);
    assert.ok(workers.length === 3 && workers.every((v) => v.status === "queued" && v.memWait === true));
    assert.match(workers[0]!.queuedWhy ?? "", /^ждёт: мало памяти — свободно 2 ГБ из 64, порог 6 ГБ: ядро запустит его само, когда память освободится$/);
    for (const s of sent) assert.match(s, /^Агент-исполнитель ждёт старта: .* Он ждёт: мало памяти — свободно 2 ГБ/);
    assert.match(listed, /мало памяти/);
    const run = c.runs.get(workers[0]!.id)!;
    assert.ok(run.items.some((x) => x.k === "note" && x.text.startsWith("Ещё не стартовал: ждёт: мало памяти")));
  });

  // Тик при нехватке — по-прежнему ждут; первый тик ниже 3 ГБ тревоги не даёт
  await c.machineTick();
  ok("тик при той же нехватке: ждут дальше, первый замер ниже 3 ГБ тревоги не даёт", () => {
    assert.equal(sessions.length, 1);
    assert.equal(notices.length, 0);
  });
  now += 30_000;
  await c.machineTick();
  const carry = c.jarvis().carry.join("\n");
  ok("второй замер подряд ниже 3 ГБ: уведомление владельцу и строка Джарвису с тяжёлыми процессами; ничего не остановлено", () => {
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.tone, "coral");
    assert.match(notices[0]!.title, /^Мало памяти: свободно 2 ГБ из 64$/);
    assert.match(notices[0]!.detail ?? "", /whisper\.exe ×3 — 9 ГБ/);
    assert.match(carry, /Тревога ядра: на машине владельца мало памяти/);
    assert.match(carry, /- whisper\.exe \(PID 41\) — 3\s072 МБ · whisper\.exe --token/);
    assert.match(carry, /3 ждут старта из-за памяти/);
    assert.ok(c.jarvis().items.some((x) => x.k === "note" && /^Мало памяти \(\d\d:\d\d\): свободно 2 ГБ/.test(x.text)));
    // время замера и счёт по ведущим — в письме (аудит 12.12, ошибка 3: тревогу двухчасовой давности Джарвис выдал за текущую)
    assert.match(carry, /свободно 2 ГБ из 64, замер в \d\d:\d\d .*Если читаешь это намного позже — сверь live_state/);
    assert.match(carry, /Исполнителей работает: твоих 0, у помощников 0; 3 ждут старта из-за памяти/);
    assert.ok(workers.every((v) => c.runs.get(v.id)!.status === "queued"));
  });
  now += 5 * 60_000;
  await c.machineTick();
  ok("тревога не повторяется раньше 10 минут", () => assert.equal(notices.length, 1));
  now += 6 * 60_000;
  await c.machineTick();
  ok("через 10 минут нехватки — тревога снова, непрочитанное прежнее письмо заменено новым", () => {
    assert.equal(notices.length, 2);
    assert.equal(c.jarvis().carry.filter((x) => x.startsWith("Тревога ядра")).length, 1);
  });

  // «Запустить всё равно» владельцем — один стартует при нехватке
  c.startAnyway(workers[0]!.id);
  await tick();
  ok("«Запустить всё равно» на ждущем памяти: стартует сейчас, остальные ждут", () => {
    assert.equal(c.runs.get(workers[0]!.id)!.status, "working");
    assert.deepEqual(workers.slice(1).map((v) => c.runs.get(v.id)!.status), ["queued", "queued"]);
    assert.equal(sessions.length, 2);
  });

  // Память освободилась — следующий тик отпускает всех сразу: это не потолок числа
  mem.free = 20 * GB;
  await c.machineTick();
  await tick();
  ok("память освободилась: тик сам отпускает всех ждущих сразу, причина из снимка ушла", () => {
    assert.deepEqual(workers.map((v) => c.runs.get(v.id)!.status), ["working", "working", "working"]);
    assert.equal(sessions.length, 4);
    assert.ok(c.list().every((v) => !v.memWait && !v.queuedWhy));
    // непрочитанное письмо о тревоге устарело: вместо него Джарвису — что тревога снята
    assert.equal(c.jarvis().carry.filter((x) => x.startsWith("Тревога ядра")).length, 0);
    assert.ok(c.jarvis().carry.some((x) => /^Память вернулась в \d\d:\d\d: свободно 20 ГБ из 64\. Тормоз снят\. Тревога памяти, о которой ядро писало раньше, уже снята/.test(x)));
  });
  const anywayRefused = (() => {
    try {
      c.startAnyway(workers[1]!.id);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  })();
  ok("«Запустить всё равно» на запуске, который ничего не ждёт, — отказ", () => assert.match(anywayRefused, /уже не ждёт/));

  // Порог 0 — не ждёт даже при 1 ГБ; без поля в настройках — порог 6 ГБ
  mem.free = 1 * GB;
  floor = 0;
  const free0 = c.startWorker({ projectId: "doc:orion", task: "Без порога", model: "claude-haiku-5-5", mode: "default" });
  floor = undefined;
  const dflt = c.startWorker({ projectId: "doc:orion", task: "Порог по умолчанию", model: "claude-haiku-5-5", mode: "default" });
  await tick();
  ok("порог 0 — стартует при любой памяти; без поля в настройках действует 6 ГБ", () => {
    assert.equal(free0.status, "working");
    assert.equal(dflt.status, "queued");
  });

  // Сбой замера (12.12 05:10: «свободно 0 ГБ из 63,9» — libuv отдаёт 0 при сбое GlobalMemoryStatusEx): данных нет
  mem.free = 0;
  const noticesBefore = notices.length;
  now += 11 * 60_000;
  await c.machineTick();
  now += 30_000;
  await c.machineTick();
  await tick();
  ok("замер памяти 0 ГБ два тика подряд — сбой замера, а не нехватка: тревоги нет, ждавший памяти стартует", () => {
    assert.equal(notices.length, noticesBefore);
    assert.equal(dflt.status, "working");
  });

  // Ядро без замера (все прочие проверки) память не смотрит
  {
    const m2 = multiSdk();
    const c2 = new Control({ emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(), query: m2.q, persist: false, reportGapMs: 0 } as any);
    const w = c2.startWorker({ projectId: "doc:orion", task: "Без замера", model: "claude-haiku-5-5", mode: "default" });
    await tick();
    await c2.machineTick();
    ok("ядро без замера памяти: запуск стартует сразу, тик ничего не делает", () => assert.equal(w.status, "working"));
    for (const r of c2.runs.values()) r.stop();
  }

  for (const r of c.runs.values()) r.stop();
  // Тики тревоги (три) снимают список по разу, с кэшем на уведомление; до тревоги и после неё (живых деревьев нет) — ни разу
  ok("список процессов снимается только пока идёт тревога (раз на тик), а не на каждый тик", () => assert.equal(procCalls, 3));
  fs.rmSync(dir, { recursive: true, force: true });
}
