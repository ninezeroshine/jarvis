// Уведомления: что ядро считает новостью (core/news.ts), кому её шлёт (core/push.ts) и что подписка уходит вместе с устройством.
// Служба доставки подменная, запуски — на подменённом SDK, вход — настоящий файл входов во временной папке.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { failCode } from "../errors.ts";
import { api, type Route } from "../http.ts";
import { NewsDesk, runNews, type News } from "../news.ts";
import { Push, pushEndpoint } from "../push.ts";
import { COOKIE, Login, MARK } from "../remote/login.ts";
import { RemoteStore } from "../remote/store.ts";
import type { RunView } from "../run-types.ts";
import { leadRoutes } from "../routes/leads.ts";
import { pushRoutes } from "../routes/push.ts";
import { runRoutes } from "../routes/runs.ts";
import { desk, endTurn, ok, reply, say, tick, until } from "./kit.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const token = (n: number) => String(n).padStart(43, "0");
const SECRET = "секретная-задача";

export async function push() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-push-"));
  const realError = console.error;
  const errors: string[] = [];
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  const k = desk(root, { emit: (type: string, payload: unknown) => void (type === "runs" && news.onRuns(payload as RunView[])) });
  let told: News[] = [];
  const news: NewsDesk = new NewsDesk({ projectName: (id) => (id === "doc:p" ? "P" : "без проекта"), leads: () => [{ id: "jarvis", name: "Джарвис" }], tell: (n) => void told.push(n) });
  try {
    // ---------- Что считается новостью ----------
    const view = (over: object): RunView => ({ id: "r1", kind: "worker", projectId: "doc:p", status: "working", pending: 0, survey: null, ...over }) as unknown as RunView;
    const between = (a: object, b: object) => runNews([view(a)], [view(b)], () => "P").map((n) => `${n.title} ${n.href}`);
    const long = (outcome?: string) => ({ status: "idle", long: { outcome } });
    ok("новость: ждёт решения — карточка или лист; закончено — ход дошёл до конца; сломалось — сбой, обрыв и вставшая долгая работа; остановленное и прерванное рукой, повтор и ход с открытым листом — не новость", () => {
      const cases: [object, object, string[]][] = [
        [{}, { status: "waiting", pending: 1 }, ["Ждёт решения · P #/r/r1"]],
        [{ status: "waiting", pending: 1 }, { status: "waiting", pending: 1 }, []],
        [{}, { survey: { id: "s" } }, ["Ждёт решения · P #/r/r1"]],
        [{ survey: { id: "s" } }, { status: "idle", survey: { id: "s" } }, []],
        [{}, { status: "idle" }, ["Закончено · P #/r/r1"]],
        [{ status: "idle" }, { status: "idle" }, []],
        [{}, { status: "error" }, ["Сломалось · P #/r/r1"]],
        [{ status: "error" }, { status: "error" }, []],
        [{}, { status: "idle", cut: true }, ["Сломалось · P #/r/r1"]],
        [{}, { status: "idle", cut: true, byHand: true }, []],
        [{}, { status: "stopped" }, ["Сломалось · P #/r/r1"]],
        [{}, { status: "stopped", byHand: true }, []],
        [long(), long("paused"), ["Сломалось · P #/r/r1"]],
        [long(), long("done"), ["Закончено · P #/r/r1"]],
        [long("done"), long("done"), []],
      ];
      for (const [a, b, want] of cases) assert.deepEqual(between(a, b), want, JSON.stringify([a, b]));
      // Пачка исполнителей одного ведущего — одна новость, когда закончил последний
      const w = (id: string, status: string) => view({ id, status, parentRunId: "j" });
      const names = (a: RunView[], b: RunView[]) => runNews(a, b, () => "P").map((n) => `${n.title} ${n.href}`);
      assert.deepEqual(names([w("a", "working"), w("b", "working")], [w("a", "idle"), w("b", "working")]), []);
      assert.deepEqual(names([w("a", "idle"), w("b", "working")], [w("a", "idle"), w("b", "idle")]), ["Закончено · P #/"]);
      assert.deepEqual(names([w("a", "working"), w("b", "working")], [w("a", "error"), w("b", "working")]), ["Сломалось · P #/r/a"]);
    });

    // ---------- Устройства ----------
    const dir = path.join(root, "remote"), file = path.join(dir, "vault-remote.json");
    fs.mkdirSync(dir);
    const T0 = Date.UTC(2026, 11, 28, 12);
    let now = T0;
    const cred = (id: string) => ({ id, publicKey: "AA", counter: 0, transports: [] });
    const session = (n: number, device: string | null) => ({ id: `s${n}`, hash: sha(token(n)), device, name: "x", createdAt: T0, lastAt: T0, actAt: T0, ...(device ? { mark: sha(token(100 + n)) } : {}) });
    const device = (id: string, name: string, marks: number[]) => ({ id, name, createdAt: T0, lastAt: T0, cred: cred(`c${id}`), marks: marks.map((n) => sha(token(n))) });
    fs.writeFileSync(file, JSON.stringify({
      on: true, origin: "https://panel.example", user: "u",
      // Один ключ в двух браузерах, второй телефон и ждущий «Это я»
      devices: [device("d1", "Телефон", [101, 102]), device("d2", "Планшет", [103])],
      pending: [{ id: "p1", name: "Чужой", createdAt: T0, hash: sha(token(5)), mark: sha(token(105)), cred: cred("cp") }],
      sessions: [session(1, "d1"), session(2, "d1"), session(3, "d2"), session(4, null), { ...session(6, "d2"), mark: undefined }],
      password: null, wall: { fails: 0, until: 0, rounds: 0 },
    }));
    const open = () => new Login({ store: new RemoteStore(dir, () => undefined), ended: () => undefined, lapsed: (subs) => post.bye(subs), now: () => now });
    let login = open();
    const sent: { to: string; n: News; opts: any }[] = [], answers = new Map<string, number[]>();
    let made = 0;
    const lib = async () => ({
      generateVAPIDKeys: () => ({ publicKey: `открытый-${++made}`, privateKey: "закрытый" }),
      sendNotification: async (sub: { endpoint: string }, payload: string, opts: any) => {
        sent.push({ to: sub.endpoint.split("/").pop()!, n: JSON.parse(payload), opts });
        const code = answers.get(sub.endpoint.split("/").pop()!)?.shift();
        if (code) throw Object.assign(new Error("отказ"), { statusCode: code });
        return {} as any;
      },
    });
    let post: Push = new Push({ login, lib: lib as any, again: [5, 5] });
    const jar = (n: number, mark = 100 + n) => `${COOKIE}=${token(n)}; ${MARK}=${token(mark)}`;
    /** Запрос через маршруты: сессию называет внешний слушатель, метку — cookie. */
    const call = async (n: number, method: string, b: object = {}, mark?: number): Promise<any> => {
      const cookie = jar(n, mark), routes: Route[] = pushRoutes(post), url = new URL("https://panel.example/api/push");
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(b))]), { method, headers: { host: url.host, origin: url.origin, "x-jarvis": "1", "content-type": "application/json", cookie } });
      const id = login.session(cookie)?.id ?? "нет";
      try {
        return (await api(routes)(req as unknown as http.IncomingMessage, {} as http.ServerResponse, url, { from: "away", session: id, origin: url.origin, pass: async () => null })).body;
      } catch (e) {
        return `${failCode(e)} ${(e as Error).message}`;
      }
    };
    const keys = { p256dh: randomBytes(65).toString("base64url"), auth: randomBytes(16).toString("base64url") };
    const sub = (name: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys });
    const ALL = ["wait", "done", "broken"];

    ok("адрес доставки: только https служб Google, Mozilla, Apple и Microsoft; чужой, похожий, с портом и из домашней сети — отказ", () => {
      for (const u of ["https://fcm.googleapis.com/fcm/send/a", "https://updates.push.services.mozilla.com/wpush/v2/a", "https://web.push.apple.com/a", "https://db5p.notify.windows.com/w/?token=a"]) assert.equal(pushEndpoint(u), u);
      for (const u of ["http://fcm.googleapis.com/a", "https://fcm.googleapis.com.evil.example/a", "https://evil.example/fcm.googleapis.com", "https://fcm.googleapis.com:8443/a", "https://a@fcm.googleapis.com/a", "https://evilpush.apple.com/a", "https://127.0.0.1/a", "https://notify.windows.com.evil.example/", "file:///c:/a", "", null, 7])
        assert.throws(() => pushEndpoint(u), /службу, которой Jarvis не знает/, String(u));
    });

    const before = await call(1, "GET"), guest = [await call(4, "GET"), await call(4, "POST", { sub: sub("гость"), kinds: ALL })];
    const foreign = await call(1, "POST", { sub: { endpoint: "https://evil.example/x", keys }, kinds: ALL }), badKey = await call(1, "POST", { sub: { ...sub("a"), keys: { ...keys, auth: "AA" } }, kinds: ALL });
    answers.set("a", [500]);
    const refused = [await call(1, "POST", { sub: sub("a"), kinds: ALL }), (await call(1, "GET")).kinds];
    sent.length = 0;
    const on = await call(1, "POST", { sub: sub("a"), kinds: ALL });
    await call(2, "POST", { sub: sub("b"), kinds: ALL });
    await call(3, "POST", { sub: sub("c"), kinds: ALL });
    const hello = sent.map((x) => `${x.to} ${x.n.title}`);
    // Служба сменила адрес, а новый пока не приняла: прежний ещё работает и остаётся
    answers.set("a2", [503]);
    const moved = [await call(1, "POST", { sub: sub("a2"), kinds: ALL }), login.subscriptions.map((x) => x.endpoint.split("/").pop())];
    // Первые запросы после обновления идут парой: метку браузеру выдают оба
    const first = login.entry(jar(6)), pair = [0, 1].map(() => first.state === "in" && login.markLive(first.session, `${COOKIE}=${token(6)}`)), both = await call(6, "GET");
    sent.length = 0;
    const less = await call(2, "POST", { kinds: ["wait", "лишнее"] }), quiet = sent.length, others = (await call(1, "GET")).kinds;
    ok("включение: у каждого браузера своя настройка, даже на одном ключе; оно сразу проверяется уведомлением, и отказ службы не оставляет «включено», а прежнюю подписку не трогает; пара первых запросов входа паролем не делает; вход паролем и чужой адрес — отказ", () => {
      assert.deepEqual(before, { can: true, key: "открытый-1", kinds: null });
      assert.deepEqual(guest[0], { can: false, key: null, kinds: null });
      assert.match(guest[1], /^409 .*вход паролем их не получает/);
      assert.match(foreign, /^400 .*Jarvis не знает/);
      assert.match(badKey, /^400 .*негодный ключ/);
      assert.match(refused[0], /^502 Служба уведомлений не приняла это устройство \(ответ 500\)/);
      assert.equal(refused[1], null);
      assert.deepEqual(on.kinds, ALL);
      assert.deepEqual(hello, ["a", "b", "c"].map((x) => `${x} Уведомления включены`));
      assert.deepEqual([less.kinds, quiet, others], [["wait"], 0, ALL]);
      assert.match(moved[0], /^502 .*ответ 503/);
      assert.deepEqual(moved[1], ["a", "b", "c"]);
      assert.deepEqual([pair.every(Boolean), both.can, both.kinds], [true, true, null]);
    });

    // ---------- Настоящие запуски: три события доходят по галочкам, текста задачи в них нет ----------
    news.onRuns([]);
    const c = k.boot();
    const to = (n: News[]) => n.map((x) => x.title);
    const until1 = async (title: string) => until(() => told.some((n) => n.title === title));
    const a = await k.work(c, `${SECRET} один`);
    const wait = a.s.options.canUseTool("Bash", { command: `git push ${SECRET}` }, { signal: new AbortController().signal });
    await until1("Ждёт решения · P");
    c.decide(a.r.id, a.r.items.find((x) => x.k === "permission")!.id, { kind: "permission", allow: true });
    await wait;
    reply(a.s, say(`${SECRET} готово`));
    await endTurn(a.s);
    await until1("Закончено · P");
    const b = await k.work(c, `${SECRET} два`);
    b.s.push({ crash: `${SECRET} упало` });
    await until1("Сломалось · P");
    const three = told;
    told = [];
    const [d, e] = [await k.work(c, `${SECRET} три`), await k.work(c, `${SECRET} четыре`)];
    await until(() => c.list().filter((r) => r.status === "working" && [d.r.id, e.r.id].includes(r.id)).length === 2);
    c.stopRun(d.r.id);
    await e.r.interrupt();
    e.s.push({ type: "result", subtype: "error_during_execution", duration_ms: 1, num_turns: 1 });
    await until(() => !d.r.isActive && !e.r.isActive);
    await new Promise((r) => setTimeout(r, 400));
    const byHand = to(told).filter((t) => t.endsWith("· P"));
    ok("настоящий запуск: ждёт решения, закончил и сломался — по одной новости; остановленный и прерванный владельцем — ни одной", () => {
      const own = to(three).filter((t) => t.endsWith("· P"));
      assert.deepEqual(own, ["Ждёт решения · P", "Закончено · P", "Сломалось · P"]);
      assert.deepEqual(byHand, []);
    });

    sent.length = 0;
    for (const n of three) post.send(n);
    await until(() => sent.length >= 2 * three.length + 1);
    const got = (name: string) => sent.filter((x) => x.to === name).map((x) => x.n);
    const body = JSON.stringify(sent);
    ok("уведомление: каждому по его галочкам, в тексте — событие и проект, а задачи, команды и ответа нет; адрес ведёт в разговор", () => {
      assert.deepEqual(to(got("a")), to(three));
      assert.deepEqual(got("c"), three);
      assert.deepEqual([...new Set(to(got("b")))], ["Ждёт решения · P"]);
      assert.ok(!body.includes(SECRET) && !body.includes("git push"), body);
      assert.equal(got("a").find((n) => n.kind === "wait")!.href, `#/r/${a.r.id}`);
      assert.deepEqual([...new Set(sent.map((x) => [x.opts.vapidDetails.publicKey, x.opts.TTL].join(" ")))], ["открытый-1 86400"]);
    });

    // ---------- Кому: запертый — да, новое устройство — всем, отключённый — нет ----------
    const N: News = { id: "n1", kind: "done", title: "Закончено · P", href: "#/" };
    const heard = async (n: News = N) => {
      sent.length = 0;
      post.send(n);
      await tick();
      await tick();
      return sent.map((x) => x.to).sort();
    };
    now += 61 * 60e3;
    login.sweep();
    const locked = [login.entry(jar(1)).state, ...(await heard())];
    now = T0;
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), sessions: [session(1, "d1"), session(2, "d1"), session(3, "d2"), session(4, null)] }));
    login = open();
    post = new Push({ login, lib: lib as any, again: [5, 5] });
    const rebooted = [(await call(1, "GET")).key, ...(await heard())];
    const newcomer = await heard({ ...N, id: "n2", kind: "device", title: "Новое устройство: Чужой" });
    answers.set("a", [503, 429]);
    const retried = [await heard(), await until(() => sent.filter((x) => x.to === "a").length === 3), sent.filter((x) => x.to === "a").length, new Set(sent.filter((x) => x.to === "a").map((x) => x.n.id)).size];
    answers.set("a", [400]);
    await heard();
    await new Promise((r) => setTimeout(r, 40));
    const once = sent.filter((x) => x.to === "a").length;
    answers.set("a", [410]);
    await heard();
    const goneBy410 = [(await call(1, "GET")).kinds, await heard()];
    await call(1, "POST", { sub: sub("a"), kinds: ALL });
    const off = [(await call(1, "DELETE")).kinds, await heard()];
    await call(1, "POST", { sub: sub("a"), kinds: ALL });
    login.logout(jar(1));
    const out = await heard();
    login.drop("d2");
    const dropped = await heard();
    await call(2, "POST", { kinds: ALL });
    const last = await heard();
    // Срок входа вышел: последнее уведомление говорит об этом, дальше тишина
    sent.length = 0;
    now += 8 * 24 * 3600e3;
    login.sweep();
    await tick();
    await tick();
    const bye = [sent.map((x) => `${x.to} ${x.n.title}`), await heard()];
    now = T0;
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), sessions: [session(2, "d1")] }));
    login = open();
    post = new Push({ login, lib: lib as any, again: [5, 5] });
    await call(2, "POST", { sub: sub("b"), kinds: ALL });
    login.exitAll();
    const all = await heard();
    ok("кому: запертому телефону — да, о новом устройстве — всем без галочки; сбой службы — повтор с тем же номером, отказ — без повтора; ответ 410, выключатель, выход, «Отключить» и «Выйти везде» убирают подписку только свою; вход вышел по сроку — прощальное уведомление, и подписки нет", () => {
      assert.deepEqual(locked, ["locked", "a", "c"]);
      // Ключи подписи те же: прежние подписки пережили перезапуск ядра
      assert.deepEqual(rebooted, ["открытый-1", "a", "c"]);
      assert.deepEqual(newcomer, ["a", "b", "c"]);
      assert.deepEqual([retried[2], retried[3], once], [3, 1, 1]);
      assert.deepEqual(goneBy410, [null, ["c"]]);
      assert.deepEqual(off, [null, ["c"]]);
      assert.deepEqual([out, dropped, last, all], [["c"], [], ["b"], []]);
      assert.deepEqual(bye, [["b Уведомления выключены"], []]);
      assert.ok(errors.some((x) => /ответ 400/.test(x)) && !errors.join().includes("fcm.googleapis"), errors.join("\n"));
    });

    // ---------- Перезапуск ядра и новое устройство ----------
    const again: string[] = [];
    const after = new NewsDesk({ projectName: () => "P", leads: () => [], tell: (n) => void again.push(n.title) });
    const row = { id: "p1", name: "Чужой", kind: "passkey" as const, fresh: true, waits: true, strange: null as string | null };
    after.onRuns([view({ status: "error" })]);
    after.onDevices([row]);
    // Прошлый разговор подняли из истории: он упал давно. А новый запуск упал раньше первого своего снимка
    after.onRuns([view({ status: "error" }), view({ id: "r0", status: "error", createdAt: T0 - 1e9 })]);
    after.onDevices([row]);
    const silent = [...again];
    after.onRuns([view({ id: "r2", status: "error", createdAt: Date.now() })]);
    after.onDevices([row, { ...row, id: "p2", name: "Ещё один" }]);
    after.onDevices([{ ...row, fresh: false }]);
    after.onDevices([{ ...row, waits: false, strange: "один" }]);
    after.onDevices([{ ...row, waits: false, strange: "один" }]);
    after.onDevices([{ ...row, waits: false, strange: "другой" }]);
    ok("повтора нет: первый снимок после старта ядра — точка отсчёта; запуск, упавший сразу, не пропущен; о новом устройстве говорится один раз, а о знакомом ключе — снова из каждого незнакомого браузера", () => {
      assert.deepEqual([silent, again], [[], ["Сломалось · P", "Новое устройство: Ещё один", "Новый браузер: Чужой", "Новый браузер: Чужой"]]);
    });

    // ---------- Сообщение в миг замка ----------
    const routes = [...leadRoutes({ control: c, applySettings: async () => undefined }), ...runRoutes({ control: c, fileFor: () => null })];
    const send = async (p: string, b: object): Promise<any> => {
      const url = new URL(`http://127.0.0.1${p}`), req = Object.assign(Readable.from([Buffer.from(JSON.stringify(b))]), { method: "POST", headers: { "x-jarvis": "1", "content-type": "application/json" } });
      return api(routes)(req as unknown as http.IncomingMessage, {} as http.ServerResponse, url).then((r) => r.body, (x: Error) => `${failCode(x)} ${x.message}`);
    };
    const said = (words: string) => k.sessions.flatMap((s) => s.contents).filter((x) => JSON.stringify(x).includes(words)).length;
    const one = { text: "Письмо раз", sendId: "abcdefgh-1" };
    const [r1, r2] = await Promise.all([send("/api/leads/jarvis/send", one), send("/api/leads/jarvis/send", one)]), r3 = await send("/api/leads/jarvis/send", one);
    await until(() => said("Письмо раз") > 0);
    const w = await k.work(c, "Работа"), two = { text: "Дополнение", sendId: "abcdefgh-2" };
    const u1 = await send(`/api/runs/${w.r.id}/send`, two), u2 = await send(`/api/runs/${w.r.id}/send`, two);
    await send(`/api/runs/${w.r.id}/send`, { ...two, sendId: "abcdefgh-3" });
    await until(() => w.r.items.filter((x) => x.k === "user" && x.text === "Дополнение").length > 1);
    const empty = [await send("/api/leads/jarvis/send", { text: "", sendId: "abcdefgh-4" }), await send("/api/leads/jarvis/send", { text: "Со второй попытки", sendId: "abcdefgh-4" })];
    ok("повтор отправки: тот же номер — тот же ответ и одно сообщение, даже двумя запросами разом; другой номер — новое сообщение; отказ не запоминается", () => {
      assert.ok(r1.runId);
      assert.deepEqual([r2, r3], [r1, r1]);
      assert.equal(c.jarvis().items.filter((x) => x.k === "user" && x.text === "Письмо раз").length, 1);
      assert.deepEqual(u2, u1);
      assert.equal(w.r.items.filter((x) => x.k === "user" && x.text === "Дополнение").length, 2);
      assert.match(empty[0], /^400 Пустое/);
      assert.ok(empty[1].runId);
    });
  } finally {
    console.error = realError;
    await k.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
