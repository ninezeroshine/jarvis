// Доступ издалека: настоящий внешний слушатель (core/remote/) на свободном порту, passkey — программный ключ этой проверки,
// часы подменены, части ядра — как в теме http. Что издалека закрыто и что подтверждается, перечислено здесь поимённо.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { HOME_ONLY, server, type Route } from "../http.ts";
import { paths, PORT } from "../paths.ts";
import { CARD_RULE } from "../policy.ts";
import { Push } from "../push.ts";
import { setVaultSecrets } from "../redact.ts";
import { Remote, remoteOrigin } from "../remote/index.ts";
import { hashPassword, totp, totpStep, unbase32 } from "../remote/codes.ts";
import { COOKIE, MARK, PROOF } from "../remote/login.ts";
import { decisionRoutes } from "../routes/decisions.ts";
import { fileRoutes } from "../routes/files.ts";
import { leadRoutes } from "../routes/leads.ts";
import { pushRoutes } from "../routes/push.ts";
import { remoteRoutes } from "../routes/remote.ts";
import { systemRoutes } from "../routes/system.ts";
import { Hub } from "../sse.ts";
import { Vault } from "../vault.ts";
import { Viewer } from "../viewer.ts";
import { fakeTable, sample } from "./http.ts";
import { CORE_DIR, emptyServices, fakeSettings, init, jarvisTools, multiSdk, ok, tick, until } from "./kit.ts";

/** Издалека закрыто при любом входе. Новый маршрут без away сюда не впишется сам, и проверка об этом скажет. */
const CLOSED = [
  "GET /api/keys(?:/.*)?", "POST /api/engines/([a-z][a-z0-9-]{0,30})/login", "POST /api/engines/([a-z][a-z0-9-]{0,30})/login/cancel", "POST /api/files/reveal", "POST /api/keys(?:/.*)?", "POST /api/keys/import", "POST /api/open",
  "POST /api/remote/caddy", "POST /api/remote/codes", "POST /api/remote/devices/([\\w-]+)/known", "POST /api/remote/link", "POST /api/remote/name", "POST /api/remote/on", "POST /api/remote/pair", "POST /api/remote/password", "POST /api/remote/password/confirm", "POST /api/remote/server", "POST /api/remote/way",
];
/** Решает по телу: одно и то же тело либо требует отпечатка, либо проходит. */
const JUDGED = [
  "POST /api/leads/([a-z0-9]{1,20})", "POST /api/leads/([a-z0-9]{1,20})/close", "POST /api/projects/([^/]+)/actions/save", "POST /api/proposals", "POST /api/runs", "POST /api/runs/([\\w-]+)/decide", "POST /api/runs/([\\w-]+)/long", "POST /api/settings",
];
/** Просит отпечаток при любом теле. */
const PROVED = ["POST /api/leads", "POST /api/projects/([^/]+)/context/file", "POST /api/system/restart", "POST /api/system/shutdown"];
/** Что из этого переживёт отзыв телефона, расширяет права агентов или тратит деньги — с отпечатком. */
const WITH_PROOF: [string, object][] = [
  ["/api/settings", { autonomy: "all" }], ["/api/settings", { roles: {} }], ["/api/settings", { webDomains: ["a.example"] }], ["/api/settings", { memoryDir: "C:/x" }], ["/api/settings", { autoHandoff: { on: true } }],
  ["/api/settings", { setupDone: true, jarvisAccess: "auto" }], ["/api/settings", { newField: 1 }],
  ["/api/leads", { name: "Помощник", about: "указания" }], ["/api/leads", { name: "Помощник" }], ["/api/leads/abc/close", {}], ["/api/leads/busy/close", { force: true }], ["/api/system/shutdown", {}],
  ["/api/leads/jarvis", { model: "x" }], ["/api/leads/jarvis", { access: "auto" }], ["/api/leads/abc", { about: "указания" }], ["/api/leads/abc", { name: "Имя", projectIds: [] }],
  ["/api/projects/doc%3AAlpha/context/file", { path: "CLAUDE.md", text: "правило" }], ["/api/projects/doc%3AAlpha/actions/save", { command: "npm test" }],
  ["/api/runs", { task: "x", long: { credits: true } }], ["/api/proposals", { accept: true, long: { credits: true } }], ["/api/runs/abc/long", { action: "resume", credits: true }],
  // Кредиты разрешены раньше: новые пределы и продолжение тратят их дальше
  ["/api/runs/paid/long", { action: "limits", hours: 9 }], ["/api/runs/paid/long", { action: "resume" }],
];
/** То же рядом, но без этих последствий — без отпечатка. */
const WITHOUT: [string, object][] = [
  ["/api/settings", { setupDone: true }], ["/api/settings", { leadSuggestions: true, reportWaitMin: 5, memFloorGb: 2, updateCheck: false }],
  ["/api/leads/busy/close", {}], ["/api/leads/abc", { name: "Имя" }], ["/api/leads/jarvis", { access: "normal" }],
  ["/api/projects/doc%3AAlpha/actions/start", { command: "npm test" }], ["/api/projects/doc%3AAlpha/actions/remove", { command: "npm test" }],
  ["/api/runs", { task: "x" }], ["/api/runs", { task: "x", long: { credits: false } }], ["/api/proposals", { accept: false, long: { credits: true } }], ["/api/runs/abc/long", { action: "resume" }], ["/api/runs/abc/long", { action: "pause" }], ["/api/runs/abc/long", { action: "limits", hours: 9 }], ["/api/runs/paid/long", { action: "pause" }],
  ["/api/voice/transcribe", {}],
];

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest();

/** Ключ входа, какой держит телефон: пара P-256, счётчик и подпись по правилам WebAuthn. */
class Phone {
  readonly id = randomBytes(16);
  readonly key: KeyObject;
  private readonly cose: Buffer;
  counter = 0;
  user = "";
  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.key = privateKey;
    const { x, y } = publicKey.export({ format: "jwk" });
    // CBOR: {1: 2, 3: -7, -1: 1, -2: x, -3: y}
    this.cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(x!, "base64url"), Buffer.from("225820", "hex"), Buffer.from(y!, "base64url")]);
  }
  get publicKey(): string {
    return b64(this.cose);
  }
  private data(rp: string, flags: number): Buffer {
    const n = Buffer.alloc(5);
    n[0] = flags;
    n.writeUInt32BE(++this.counter, 1);
    return Buffer.concat([sha(rp), n]);
  }
  private client(type: string, challenge: string, origin: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }
  create(o: any, origin: string, flags = 0x45) {
    this.user = o.user.id;
    const data = Buffer.concat([this.data(o.rp.id, flags), Buffer.alloc(16), Buffer.from([0, 16]), this.id, this.cose]);
    // CBOR: {"fmt": "none", "attStmt": {}, "authData": data}
    const att = Buffer.concat([Buffer.from("a363666d74646e6f6e656761747453746d74a068617574684461746158", "hex"), Buffer.from([data.length]), data]);
    return { id: b64(this.id), rawId: b64(this.id), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(this.client("webauthn.create", o.challenge, origin)), attestationObject: b64(att), transports: ["internal"] } };
  }
  get(o: any, origin: string, flags = 5) {
    const data = this.data(o.rpId, flags), client = this.client("webauthn.get", o.challenge, origin);
    return {
      id: b64(this.id), rawId: b64(this.id), type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(sign("sha256", Buffer.concat([data, sha(client)]), this.key)), userHandle: this.user },
    };
  }
}

interface Answer { code: number; body: any; headers: http.IncomingHttpHeaders }

const freePort = () => new Promise<number>((r) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address() as net.AddressInfo;
    s.close(() => r(port));
  });
});

export async function remote() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-remote-"));
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "index.html"), "<!doctype html><title>панель</title>");
  fs.writeFileSync(path.join(root, "assets", "a.js"), "1");
  const port = await freePort();
  let origin = `http://localhost:${port}`, host = `localhost:${port}`;
  const T0 = Date.UTC(2026, 11, 28, 12);
  let now = T0;
  let changes = 0;
  const holders = new Map<string, string>();
  /** Входы, о конце или замке которых слушатель сказал ядру. */
  const ended: string[] = [];
  /** Сдвиг счётчика времени, которого не касается перевод часов. */
  let steady = 0;
  /** Просмотрщик страниц связан со входом так же, как в ядре (core/runtime.ts). */
  const eyes = new Viewer(async () => undefined);
  const boot = () => new Remote({ data: root, webDist: root, holder: (t) => holders.get(t) ?? eyes.awayHolder(t), ended: (ids) => (void ended.push(...ids), eyes.endSessions(ids)), changed: () => void changes++, now: () => now, tick: () => performance.now() + steady, stand: true, gatePort: port, authMs: 1500 });

  // Две таблицы: все маршруты на подменённых частях и настоящие — уровень допуска, карточки, поток событий, управление доступом
  const { table, calls } = fakeTable(root);
  const { sessions, q } = multiSdk();
  const settings = fakeSettings();
  const alpha = path.join(root, "alpha");
  fs.mkdirSync(alpha);
  // Выдуманный ключ во временном хранилище без DPAPI: без него карточка выдачи не ложится
  const flip = async (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
  const vault = new Vault(path.join(root, "keys", "vault.json"), { protect: flip, unprotect: flip });
  await vault.open();
  await vault.add({ name: "OPENAI_API_KEY", value: "sk-test-FAKE-remote-0000-aaaa" });
  const control: Control = new Control({
    emit: () => undefined, projects: () => [{ id: "doc:Alpha", name: "Alpha", path: alpha, kind: "documents", status: "active" }], ...emptyServices, settings: () => settings, vault, query: q, persist: false, reportGapMs: 0,
    applySettings: async (p: any) => void Object.assign(settings, p),
  } as any);
  const hub = new Hub();
  let gate = boot();
  const real = (): Route[] => [
    ...leadRoutes({ control, applySettings: async () => undefined }), ...decisionRoutes({ control }), ...remoteRoutes({ remote: gate }),
    ...systemRoutes({ hub, snapshot: () => ({ ok: true }), updates: {} as any, managed: false, exit: () => undefined }),
    ...fileRoutes({ viewer: eyes, thumbs: {} as any, control, records: new Map(), projects: () => [] }),
    ...pushRoutes(new Push({ login: gate.login, lib: async () => ({ generateVAPIDKeys: () => ({ publicKey: "BB", privateKey: "AA" }), sendNotification: async () => ({}) }) as any })),
    { method: "GET", path: "/api/new", need: "open", run: () => void calls.push("new") },
    { method: "POST", path: "/api/slow", away: "open", run: async () => (await until(() => slowDone), { ok: "дошло" }) },
  ];
  let slowDone = false;

  const ask = (method: string, p: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<Answer>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: p, agent: false, headers: { host, ...headers, ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }) } }, (res) => {
        let text = "";
        res.on("error", reject);
        res.setEncoding("utf8").on("data", (d: string) => void (text += d)).on("end", () => resolve({ code: res.statusCode!, body: String(res.headers["content-type"]).startsWith("application/json") ? JSON.parse(text) : text, headers: res.headers }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const says = (a: Answer) => `${a.code} ${a.body?.error ?? ""}`.trim();
  /** Запрос страницы входа. */
  const auth = (p: string, b: unknown = {}, h: Record<string, string> = {}) => ask("POST", `/auth/${p}`, { origin, "sec-fetch-site": "same-origin", ...h }, JSON.stringify(b));
  /** Запрос вошедшей панели. */
  const from = (cookie: string) => (method: string, p: string, b?: unknown, h: Record<string, string> = {}) =>
    ask(method, p, { cookie, origin, "x-jarvis": "1", "sec-fetch-site": "same-origin", ...h }, method === "GET" || method === "DELETE" ? undefined : JSON.stringify(b ?? {}));
  const cookieOf = (a: Answer) => String(a.headers["set-cookie"]?.[0]).split(";")[0]!;
  const forgets = (a: Answer) => a.code === 200 && /Max-Age=0/.test(String(a.headers["set-cookie"])) && a.headers["clear-site-data"] === '"cache", "storage"';
  /** Метка браузера: вторая cookie ответа на вход. */
  const markOf = (a: Answer) => String(a.headers["set-cookie"]?.[1]).split(";")[0]!;
  const idOf = (name: string) => gate.view(null).devices.find((d) => d.name === name)?.id ?? "нет";
  /** Подключиться по коду: устройство ждёт «Это я». */
  const knock = async (phone: Phone, name: string, h: Record<string, string> = {}) => {
    const o = await auth("register/options", { code: gate.pair().code });
    return auth("register", { name, response: phone.create(o.body, origin) }, h);
  };
  const join = async (phone: Phone, name: string) => {
    const a = await knock(phone, name);
    gate.known(gate.view(null).devices.find((d) => d.waits)!.id);
    return a;
  };
  const enter = async (phone: Phone, h: Record<string, string> = {}) => auth("passkey", { response: phone.get((await auth("passkey/options")).body, origin) }, h);
  /** Отпереть вход: отпечатком или паролем, если телефон не назван. */
  const unlock = async (cookie: string, key: Phone | string) =>
    auth("unlock", typeof key === "string" ? { password: key } : { response: key.get((await auth("unlock/options", {}, { cookie })).body, origin) }, { cookie });
  const touch = async (cookie: string) => (await auth("touch", {}, { cookie })).code;
  const stateOf = async (cookie: string) => (await ask("GET", "/auth/state", { cookie })).body;
  /** Открытый поток событий: gone — оборван ли. */
  const stream = async (cookie: string) => {
    const s = { gone: false };
    await new Promise<void>((r) => http.get({ host: "127.0.0.1", port, path: "/api/events", agent: false, headers: { host, cookie } }, (res) => {
      res.on("data", () => r()).on("close", () => void (s.gone = true)).on("error", () => undefined);
    }).on("error", () => undefined));
    return s;
  };

  let second: Remote | null = null, third: Remote | null = null;
  const realError = console.error;
  console.error = () => undefined;
  try {
    const refusedNames = ["", "http://panel.example", "https://panel.example:8443", "https://panel.example/x", "https://127.0.0.1", "https://localhost", "https://a@panel.example", "https://panel", "file:///c:/"].filter((n) => {
      try {
        return remoteOrigin(n, false), true;
      } catch {
        return false;
      }
    });
    const early = await gate.on().then(() => "", (e: Error) => e.message);
    await gate.open(table);
    const silent = [gate.view(null).on, gate.view(null).port, await gate.on().then(() => "", (e: Error) => e.message)];
    await gate.name(origin, false);
    await gate.on();
    ok("выключатель: по умолчанию выключено и слушателя нет; включить нельзя без адреса и до готовности ядра; адрес — только https и имя", () => {
      assert.deepEqual(refusedNames, []);
      assert.equal(remoteOrigin(" https://Panel.Example/ ", false), "https://panel.example");
      assert.throws(() => remoteOrigin(origin, false), /https/);
      assert.match(early, /ещё запускается/);
      assert.deepEqual(silent.slice(0, 2), [false, null]);
      assert.match(String(silent[2]), /укажи адрес/);
      assert.equal(gate.view(null).port, port);
    });

    // ---------- Граница: без сессии ----------
    const own = { "x-jarvis": "1", origin, "sec-fetch-site": "same-origin" };
    const seen = new Set<string>();
    const shut = async (m: string, p: string, h: Record<string, string> = {}, body?: string) => {
      const a = await ask(m, p, h, body);
      seen.add(`${a.code} ${JSON.stringify(a.body)}`);
    };
    for (const r of table) await shut(r.method, sample(r), own, r.method === "GET" || r.method === "DELETE" ? undefined : "{}");
    for (const p of ["/index.html", "/assets/a.js", "/assets/none.js", "/any", "/api/none", "/api/files/site/zz/a", "//evil.example/x", "/%zz", "/auth/none", "/auth/..%2findex.html"]) await shut("GET", p, own);
    await shut("GET", "/api/snapshot", { ...own, cookie: `${COOKIE}=${"a".repeat(43)}` });
    await shut("GET", "/auth/", { host: "evil.example" });
    await shut("GET", "/auth/", { host: `127.0.0.1:${port}` });
    await shut("POST", "/", own, "{}");
    await shut("POST", "/api/runs", own, "x".repeat(300 * 1024)).catch(() => undefined); // большое тело: ответ или обрыв, но не чтение
    const [toLogin, page, script, state] = [await ask("GET", "/"), await ask("GET", "/auth/"), await ask("GET", "/auth/login.js"), await ask("GET", "/auth/state")];
    const untouched = [...calls];
    ok(`граница: без сессии все ${table.length} маршрутов, файлы панели, чужой Host и чужая cookie дают один и тот же отказ, ни одна часть ядра не вызвана; страница входа открывается`, () => {
      assert.deepEqual([...seen], ['401 {"error":"Нужен вход"}']);
      assert.deepEqual(untouched, []);
      assert.deepEqual([toLogin.code, toLogin.headers.location, page.code, script.code, state.body], [302, "/auth/", 200, 200, { in: false, state: "out" }]);
      assert.match(page.body, /Вход в Jarvis/);
      assert.match(String(page.headers["content-security-policy"]), /default-src 'none'.*frame-ancestors 'none'/);
      for (const a of [toLogin, page, state]) assert.match(String(a.headers["strict-transport-security"]), /max-age/);
    });

    // ---------- Пределы до входа: домашняя панель — свой сервер того же ядра на той же таблице ----------
    const homePanel = server(table, root), homeHttp = http.createServer((req, res) => void homePanel(req, res));
    await new Promise<void>((r) => homeHttp.listen(0, "127.0.0.1", r));
    const atHomeNow = () => new Promise<number>((r) => http.get({ host: "127.0.0.1", port: (homeHttp.address() as net.AddressInfo).port, path: "/api/settings", agent: false, headers: { host: `127.0.0.1:${PORT}` } }, (res) => (res.resume(), r(res.statusCode!))).on("error", () => r(0)));
    /** Соединения, которые прислали это и молчат. */
    const crowd = (n: number, text = "") => Promise.all(Array.from({ length: n }, () => new Promise<{ s: net.Socket; gone: boolean }>((r) => {
      const x = { s: net.connect(port, "127.0.0.1", () => (x.s.write(text), r(x))), gone: false };
      x.s.on("error", () => r(x)).on("close", () => void (x.gone = true)).resume();
    })));
    /** Повторять, пока не выйдет нужное: счёт соединений ядро видит чуть позже клиента. */
    const settles = async (f: () => Promise<number>, want: (n: number) => boolean) => {
      let n = await f();
      for (let i = 0; i < 100 && !want(n); i++) n = (await tick(), await f());
      return n;
    };
    const options = () => auth("passkey/options").then((a) => a.code, () => 0);
    // Начали тело и замолчали: 64 таких запроса занимают весь вход
    const slow = await crowd(64, `POST /auth/passkey/options HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\n{`);
    const busyEntry = [await settles(options, (n) => n === 503), await atHomeNow()];
    await until(() => slow.every((x) => x.gone), 10e3);
    const freed = [slow.every((x) => x.gone), await options()];
    // Пачками: очередь ждущих соединений у Windows короче 256
    const idlers = [await crowd(64), await crowd(64), await crowd(64), await crowd(64)].flat();
    const packed = [await settles(options, (n) => n === 0), await atHomeNow()];
    for (const x of idlers) x.s.destroy();
    const unpacked = await settles(options, (n) => n === 200);
    homeHttp.close();
    calls.length = 0;
    ok("пределы до входа: 65-й запрос входа — отказ, недосланное тело обрывается по времени, соединение сверх 256 закрывается; домашняя панель всё это время отвечает, а вход потом работает", () => {
      assert.deepEqual(busyEntry, [503, 200]);
      assert.deepEqual(freed, [true, 200]);
      assert.deepEqual([...packed, unpacked], [0, 200, 200]);
    });

    // ---------- Устройство ----------
    const phone = new Phone(), thief = new Phone();
    const first = gate.pair().code;
    const { code: pin } = gate.pair();
    const stale = says(await auth("register/options", { code: first }));
    const wrongPin = says(await auth("register/options", { code: pin === "00000000" ? "1" : "00000000" }));
    const o1 = (await auth("register/options", { code: `${pin.slice(0, 4)} ${pin.slice(4)}` })).body;
    const noUv = says(await auth("register", { name: "Без проверки", response: thief.create(o1, origin, 0x41) }));
    const burned = says(await auth("register/options", { code: pin }));
    const o2 = (await auth("register/options", { code: gate.pair().code })).body;
    const twice = await Promise.all([auth("register", { name: "Телефон", response: phone.create(o2, origin) }), auth("register", { name: "Чужой", response: thief.create(o2, origin) })]);
    const { code: tired } = gate.pair();
    for (let i = 0; i < 5; i++) await auth("register/options", { code: "нет" });
    const news = () => gate.view(null).devices.filter((d) => d.fresh).map((d) => d.name);
    const fresh = news(), told = changes;
    gate.known(idOf("Телефон"));
    const settled = news();
    const exhausted = says(await auth("register/options", { code: tired }));
    const { code: late } = gate.pair();
    now += 6 * 60e3;
    const expired = says(await auth("register/options", { code: late }));
    const foreign = says(await auth("passkey/options", {}, { origin: "https://evil.example" })), sibling = says(await auth("passkey/options", {}, { "sec-fetch-site": "same-site" }));
    const noOrigin = says(await ask("POST", "/auth/passkey/options", {}, "{}")), fat = says(await auth("passkey/options", { x: "x".repeat(9000) }));
    ok("устройство: код из домашней панели одноразовый, живёт пять минут и пять попыток; из двух ответов на один код проходит один; без проверки человека, с чужой страницы и с большим телом — отказ; дома о нём напоминают до «это я»", () => {
      for (const s of [stale, wrongPin, noUv, burned, exhausted, expired]) assert.match(s, /^403 Код не подошёл/);
      assert.deepEqual(twice.map((a) => a.code).sort(), [200, 403]);
      assert.equal(twice[0]!.code, 200);
      assert.match(String(twice[0]!.headers["set-cookie"]?.[0]), /^__Host-jarvis=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
      assert.deepEqual([fresh, settled], [["Телефон"], []]);
      assert.ok(told > 0);
      assert.deepEqual([foreign, sibling, noOrigin].map((s) => s.slice(0, 3)), ["403", "403", "403"]);
      assert.match(fat, /^413/);
    });

    // ---------- Ждёт «Это я» ----------
    {
      const key = new Phone(), cookie = cookieOf(await knock(key, "Ждущий")), waiter = from(cookie);
      calls.length = 0;
      const met = new Set<string>();
      for (const r of table) {
        const a = await waiter(r.method, sample(r));
        // Страница в рамке открывается билетом, а не cookie: для неё ждущий — никто
        met.add(r.away === "ticket" ? `билет ${a.code}` : `${a.code} ${a.body.state}`);
      }
      for (const p of ["/index.html", "/assets/a.js", "/api/none"]) met.add(`${(await waiter("GET", p)).code} waits`);
      const held = [calls.length, (await waiter("GET", "/")).headers.location, await stateOf(cookie), says(await enter(key)), gate.view(null).devices.filter((d) => d.waits).map((d) => [d.name, d.inside])];
      gate.known(idOf("Ждущий"));
      const let_in = [await stateOf(cookie), (await waiter("GET", "/api/settings")).code, gate.view(null).devices.filter((d) => d.waits).length];
      ok(`новое устройство ждёт: ни один из ${table.length} маршрутов и ни один файл панели ему не открыт, ядро не вызвано, его ключ не входит; «Это я» дома впускает тот же браузер без нового кода`, () => {
        assert.deepEqual([...met].sort(), ["423 waits", "билет 401"]);
        assert.deepEqual(held, [0, "/auth/", { in: false, state: "waits", name: "Ждущий" }, "403 Вход не прошёл. Попробуй ещё раз", [["Ждущий", false]]]);
        assert.deepEqual(let_in, [{ in: true, state: "in" }, 200, 0]);
      });

      const refusedKey = new Phone(), no = cookieOf(await knock(refusedKey, "Чужой"));
      gate.drop(idOf("Чужой"));
      const dropped = [(await stateOf(no)).state, (await from(no)("GET", "/api/settings")).code, (await enter(refusedKey)).code];
      const own = new Phone(), one = cookieOf(await knock(own, "Раздумал")), gaveUp = await auth("logout", {}, { cookie: one });
      const slow = new Phone(), old = cookieOf(await knock(slow, "Долгий")), id = idOf("Долгий");
      // Тот же браузер попросился ещё раз: ждёт одно устройство
      const re = new Phone(), again = cookieOf(await knock(re, "Долгий 2", { cookie: old })), id2 = idOf("Долгий 2");
      const pair = [(await stateOf(old)).state, (await stateOf(again)).state, idOf("Долгий")];
      now += 14 * 60e3;
      const before = (await stateOf(again)).state;
      now += 60e3;
      const after = [(await stateOf(again)).state, (await from(again)("GET", "/api/settings")).code, gate.view(null).devices.some((d) => d.waits)];
      assert.throws(() => gate.known(id2), /уже не ждёт/);
      assert.throws(() => gate.known(id), /уже не ждёт/);
      gate.login.sweep();
      const lines = gate.view(null).log.map((l) => `${l.what} · ${l.name}`);
      const lateKey = (await enter(re)).code;
      ok("ожидание кончается: «Отключить» дома, «Отменить» на телефоне и 15 минут без ответа убирают устройство, и ключ его больше не входит; «Это я» после срока — отказ словами", () => {
        assert.deepEqual(dropped, ["out", 401, 403]);
        assert.deepEqual([forgets(gaveUp), idOf("Раздумал")], [true, "нет"]);
        assert.deepEqual(pair, ["out", "waits", "нет"]);
        assert.deepEqual([before, ...after, lateKey], ["waits", "out", 401, false, 403]);
        assert.ok(lines.some((l) => /забыто.*Долгий 2/.test(l)), lines.join("\n"));
      });

      // Двое подключены, ещё восемнадцать ждут: место кончилось
      for (let i = 0; i < 18; i++) await knock(new Phone(), `Лишний ${i}`);
      const full = gate.view(null).devices.length;
      ok("потолок устройств считает и ждущих", () => {
        assert.equal(full, 20);
        assert.throws(() => gate.pair(), /уже 20 устройств/);
      });
      now += 15 * 60e3;
      gate.login.sweep();
      gate.drop(idOf("Ждущий"));
    }

    // ---------- Метка браузера ----------
    {
      const strange = (session: string | null = null) => gate.view(session).devices.filter((d) => d.strange && d.fresh).map((d) => d.name);
      const same = await enter(phone, { cookie: markOf(twice[0]!) });
      const quiet = strange();
      const alien = await enter(phone);
      const seenBy = [strange(), strange(gate.login.session(cookieOf(same))!.id), strange(gate.login.session(cookieOf(alien))!.id)];
      const noted = gate.view(null).log[0]!.what;
      gate.known(idOf("Телефон"));
      const calm = [strange(), (await enter(phone, { cookie: markOf(alien) }), strange()), (await enter(phone, { cookie: `${MARK}=${"a".repeat(43)}` }), strange())];
      gate.known(idOf("Телефон"));
      ok("знакомый ключ из браузера без метки входит, но виден строкой всем, кроме него самого, до «это я»; с меткой — молча; выдуманная метка не годится", () => {
        assert.match(String(same.headers["set-cookie"]?.[1]), /^__Host-jarvis-device=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000$/);
        assert.deepEqual(quiet, []);
        assert.deepEqual(seenBy, [["Телефон"], ["Телефон"], []]);
        assert.match(noted, /из нового браузера/);
        assert.deepEqual(calm, [[], [], ["Телефон"]]);
      });
    }

    // ---------- Вход по passkey ----------
    const lo =(await auth("passkey/options")).body;
    const good = phone.get(lo, origin);
    const inside = await auth("passkey", { response: good });
    const replay = says(await auth("passkey", { response: good }));
    const tries = [
      async () => ({ response: phone.get((await auth("passkey/options")).body, "https://evil.example") }),
      async () => ({ response: phone.get((await auth("passkey/options")).body, origin, 1) }),
      async () => ({ response: thief.get((await auth("passkey/options")).body, origin) }),
      async () => ({ response: { ...phone.get((await auth("passkey/options")).body, origin), response: { ...phone.get(lo, origin).response } } }),
      async () => ({ response: phone.get({ ...lo, challenge: b64(randomBytes(56)) }, origin) }),
      async () => {
        const o = (await auth("passkey/options")).body;
        now += 4 * 60e3;
        return { response: phone.get(o, origin) };
      },
      async () => ({}),
    ];
    const refused: string[] = [];
    for (const t of tries) refused.push(says(await auth("passkey", await t())));
    ok("вход по passkey: ответ годится один раз; чужой адрес, без проверки человека, чужой ключ, чужой и просроченный вызов — один и тот же отказ; вызов не называет устройств", () => {
      assert.equal(inside.code, 200);
      assert.deepEqual([...new Set([replay, ...refused])], ["403 Вход не прошёл. Попробуй ещё раз"]);
      assert.deepEqual(lo.allowCredentials ?? [], []);
    });

    // ---------- Права вошедшего ----------
    const cookie = cookieOf(inside), me = from(cookie);
    calls.length = 0;
    const closed: string[] = [], confirmed: string[] = [], proved = table.filter((r) => r.away === "confirm").map((r) => `${r.method} ${r.path}`);
    for (const r of table) {
      const was = calls.length;
      const a = await me(r.method, sample(r));
      if (a.code === 403 && a.body.error === HOME_ONLY) {
        closed.push(`${r.method} ${r.path}`);
        assert.equal(calls.length, was, r.path);
      }
      if (typeof r.away === "function") confirmed.push(`${r.method} ${r.path}`);
    }
    const [panel, asset] = [await me("GET", "/"), await me("GET", "/assets/a.js")];
    const bad = [
      await ask("GET", "/api/snapshot", { cookie, origin: "https://evil.example" }), await ask("GET", "/api/snapshot", { cookie, "sec-fetch-site": "same-site" }),
      await ask("POST", "/api/tasks", { cookie, "x-jarvis": "1" }, "{}"), await me("POST", "/api/tasks", {}, { origin: "https://evil.example" }), await ask("POST", "/api/tasks", { cookie, origin }, "{}"),
    ].map((a) => a.code);
    ok("права: ключи, вход в программы, окна на домашнем компьютере и расширение доступа издалека закрыты до обработчика; панель открывается; чужой источник и запись без Origin или x-jarvis — отказ", () => {
      assert.deepEqual(closed.sort(), CLOSED);
      assert.deepEqual(confirmed.sort(), JUDGED);
      assert.deepEqual(proved.sort(), PROVED);
      assert.deepEqual([panel.code, asset.code], [200, 200]);
      assert.match(panel.body, /<meta name="jarvis-away" \/>/);
      assert.match(String(panel.headers["content-security-policy"]), new RegExp(`^script-src ${origin}/assets/;.*frame-ancestors 'none'$`));
      assert.deepEqual(bad, [403, 403, 403, 403, 403]);
    });

    calls.length = 0;
    const asks: number[] = [];
    for (const [p, b] of WITH_PROOF) asks.push((await me("POST", p, b)).code);
    const reachedCore = [...calls], free: string[] = [];
    for (const [p, b] of WITHOUT) {
      const a = await me("POST", p, b);
      if ([401, 403, 423, 428].includes(a.code)) free.push(`${p} ${JSON.stringify(b)}: ${says(a)}`);
    }
    ok("отпечаток: настройки, помощник (создать, закрыть, указания и модель), выключение Jarvis, файл правил, сохранение команды и трата кредитов, в том числе разрешённых раньше, без него не доходят до ядра; имя, возврат к Обычному, запуск сохранённой команды, пауза и диктовка идут без него", () => {
      assert.deepEqual(asks, WITH_PROOF.map(() => 428));
      assert.deepEqual(reachedCore, []);
      assert.deepEqual(free, []);
    });

    const ticket = "ab".repeat(16), other = "cd".repeat(16);
    const mySession = gate.login.session(cookie)!.id;
    holders.set(ticket, mySession);
    calls.length = 0;
    holders.set(other, "нет такой сессии");
    const frame = [await ask("GET", `/api/files/site/${ticket}/a.html`, { origin: "null", "sec-fetch-site": "cross-site", cookie: "t=1" }), await ask("GET", `/api/files/site/${other}/a.html`), await ask("POST", `/api/files/site/${ticket}/a.html`, own, "{}"), await ask("GET", `/api/files/site/${ticket}/../../../runs`)].map((a) => a.code);
    const paged = [...calls];
    // Скрипт страницы стучится в ядро: своего источника у рамки нет, и даже донесённая cookie не помогает
    const inFrame = { origin: "null", "sec-fetch-site": "cross-site", "x-jarvis": "1" };
    const script2 = [await ask("GET", "/api/snapshot", inFrame), await ask("GET", "/api/snapshot", { ...inFrame, cookie }), await ask("POST", "/api/tasks", { ...inFrame, cookie }, "{}")];
    // Настоящий конец сессии: тот же билет, который только что открывал страницу
    const brief = cookieOf(await enter(phone)), short1 = "ef".repeat(16);
    holders.set(short1, gate.login.session(brief)!.id);
    calls.length = 0;
    const own2 = () => ask("GET", `/api/files/site/${short1}/a.html`, { origin: "null", "sec-fetch-site": "cross-site" });
    await own2();
    const reached = calls.length;
    await auth("logout", {}, { cookie: brief });
    const expiredTicket = [(await own2()).code, calls.length];
    ok("страница в рамке: билет открывает только себя и гаснет вместе с сессией, которой он выдан; ответов ядра рамка не получает ни без cookie, ни с ней", () => {
      assert.deepEqual(frame.slice(1), [401, 401, 401]);
      // Страницы в подменённом просмотрщике нет: важно, что дошло до него, с чьей сессией и что cookie билета он видит (сверяет её Viewer.page)
      assert.deepEqual(paged, [`page("${ticket}","a.html","${origin}","${mySession}","t=1")`]);
      assert.deepEqual(script2.map((a) => [a.code, a.headers["access-control-allow-origin"]]), [[401, undefined], [403, undefined], [403, undefined]]);
      assert.deepEqual([reached, ...expiredTicket], [1, 401, 1]);
    });

    // ---------- Настоящие карточки и уровень допуска: ядро перезапущено, вход остался ----------
    gate.close();
    await tick();
    gate = boot();
    await gate.open(real());
    const novel = says(await me("GET", "/api/new"));
    const alive = (await me("GET", "/api/snapshot")).code;
    ok("новый маршрут без пометки издалека закрыт и не вызывается; вход пережил перезапуск ядра", () => {
      assert.deepEqual([novel, alive, calls.includes("new")], [`403 ${HOME_ONLY}`, 200, false]);
    });

    const j = control.sendJarvis("Дай ключ");
    await until(() => sessions.length > 0);
    init(sessions[0]!, "j-remote");
    await tick();
    const w = control.startWorker({ projectId: "doc:Alpha", task: "Проверь", model: "claude-opus-5-5", mode: "acceptEdits", role: "work", parentRunId: j.id } as any);
    await until(() => sessions.length > 1);
    init(sessions[1]!, "w-remote");
    await tick();
    /** Карточка на вызов: команду просит исполнитель, остальное — Джарвис. */
    const lay = async (tool: string, input: object) => {
      const [run, s] = tool === "Bash" ? [w, sessions[1]!] : [j, sessions[0]!];
      const was = run.items.length;
      const wait = s.options.canUseTool(tool, input, { signal: new AbortController().signal }) as Promise<{ behavior: string }>;
      await until(() => run.items.slice(was).some((x) => x.k === "permission"));
      const card = run.items.slice(was).find((x) => x.k === "permission");
      assert.ok(card, `карточки нет: ${tool} ${JSON.stringify(run.items.slice(was))}`);
      let done = "";
      void wait.then((r) => void (done = r.behavior));
      return { id: card.id, run, rule: (card as { rule?: string }).rule, done: async () => (await tick(), done) };
    };
    const answer = async (c: { id: string; run: { id: string } }, d: object) => says(await me("POST", `/api/runs/${c.run.id}/decide`, { itemId: c.id, decision: d }));
    const yes = { kind: "permission", allow: true }, wrongKind = [{ kind: "ask", answers: {} }, { kind: "plan", approve: true, mode: "auto" }];
    const KEY = { key: "OPENAI_API_KEY", project: "Alpha" };
    // Дома ключ выдан: теперь есть что и отзывать
    const homeCard = await lay("mcp__jarvis__grant_key", KEY);
    for (const d of wrongKind) assert.throws(() => control.decide(j.id, homeCard.id, d as any), /не подходит к этой карточке/);
    const kept = await homeCard.done();
    control.decide(j.id, homeCard.id, { kind: "permission", allow: true });
    const atHome = await homeCard.done();
    await jarvisTools(sessions[0]!).grant_key.handler(KEY, {});
    const cards: [string, object][] = [["mcp__jarvis__grant_key", KEY], ["mcp__jarvis__revoke_key", KEY], ["Bash", { command: `curl http://127.0.0.1:${PORT}/api/settings` }]];
    const held: { rule?: string; got: string[]; open: string; sameMode: boolean; end: string }[] = [];
    for (const [tool, input] of cards) {
      const c = await lay(tool, input), got: string[] = [], was = c.run.view().mode;
      for (const d of [yes, { ...yes, always: true }, ...wrongKind]) got.push((await answer(c, d)).slice(0, 3));
      const open = await c.done(), sameMode = c.run.view().mode === was;
      const no = await answer(c, { kind: "permission", allow: false });
      held.push({ rule: c.rule, got, open, sameMode, end: `${no} ${await c.done()}` });
    }
    ok("карточка ключа и самого ядра: издалека не разрешается ни «Разрешить», ни ответом чужого типа, отклоняется — да; дома ответ чужого типа тоже отказ, а «Разрешить» работает", () => {
      for (const h of held) assert.deepEqual([h.got, h.open, h.sameMode, h.end], [["403", "403", "400", "400"], "", true, "200 deny"], h.rule);
      assert.deepEqual([kept, atHome], ["", "allow"]);
    });

    // ---------- Карточки с отпечатком ----------
    const proof = (a: Answer, p = phone, at = origin) => ({ [PROOF]: b64(Buffer.from(JSON.stringify(p.get(a.body.confirm, at)))) });
    const soft: { rule?: string; got: unknown[] }[] = [];
    for (const file of [path.join(paths.claudeDir, "jarvis-check-none.md"), path.join(CORE_DIR, "jarvis-check-none.ts")]) {
      const [a, b] = [await lay("Write", { file_path: file, content: "x" }), await lay("Write", { file_path: file, content: "y" })];
      const to = (c: typeof a, d: object, h?: Record<string, string>) => me("POST", `/api/runs/${c.run.id}/decide`, { itemId: c.id, decision: d }, h);
      const bare = await to(a, yes), waits = await a.done();
      const elsewhere = [await to(b, yes, proof(bare)), await to(a, { ...yes, always: true }, proof(await to(a, yes)))].map((x) => x.code);
      const good2 = await to(a, yes, proof(await to(a, yes)));
      soft.push({ rule: a.rule, got: [bare.code, waits, ...elsewhere, await b.done(), good2.code, await a.done(), (await to(b, { kind: "permission", allow: false })).code, await b.done()] });
    }
    ok("карточка настроек программ и кода Jarvis: издалека «Разрешить» просит отпечаток на эту самую карточку и этот самый ответ, соседней он не годится; «Отклонить» — без него", () => {
      assert.deepEqual(soft.map((x) => x.rule), [CARD_RULE.claudeSettings, CARD_RULE.jarvisCode]);
      for (const x of soft) assert.deepEqual(x.got, [428, "", 403, 403, "", 200, "allow", 200, "deny"], x.rule);
    });

    // ---------- Турбо ----------
    const level = () => control.leadsView().find((l) => l.id === "jarvis")!.access;
    const turbo = { access: "turbo" }, LEAD = "/api/leads/jarvis";
    const key = await lay("mcp__jarvis__revoke_key", KEY);
    const asked = await me("POST", LEAD, turbo);
    const other1 = says(await me("POST", LEAD, { access: "turbo", x: 1 }, proof(asked)));
    const other2 = says(await me("POST", "/api/leads/abc", turbo, proof(await me("POST", LEAD, turbo))));
    const loginProof = says(await me("POST", LEAD, turbo, proof({ ...asked, body: { confirm: (await auth("passkey/options")).body } })));
    const stolen = says(await me("POST", LEAD, turbo, proof(await me("POST", LEAD, turbo), thief)));
    const junk = says(await me("POST", LEAD, turbo, { [PROOF]: "???" }));
    const before = level();
    const right = proof(await me("POST", LEAD, turbo));
    const done = says(await me("POST", LEAD, turbo, right));
    const on = level(), keyStill = await key.done();
    const off = says(await me("POST", LEAD, { access: "normal" }));
    const offLevel = level();
    const again = says(await me("POST", LEAD, turbo, right));
    ok("Турбо издалека: без отпечатка — 428 с вызовом; ответ на другое действие, на вход, чужого ключа и повтор — отказ; с ним включается, выключается без него; карточку ключа смена уровня не пропускает", () => {
      assert.equal(asked.code, 428);
      assert.equal(asked.body.confirm.allowCredentials.length, 1);
      for (const s of [other1, other2, loginProof, stolen, junk, again]) assert.match(s, /^403 Подтверждение не прошло/);
      assert.deepEqual([before, done, on, keyStill, off, offLevel, level()], ["normal", "200", "turbo", "", "200", "normal", "normal"]);
    });

    // ---------- Пароль с кодом ----------
    ok("код из приложения: контрольные значения RFC 6238", () => {
      const secret = Buffer.from("12345678901234567890");
      for (const [t, want] of [[59, "94287082"], [1111111109, "07081804"], [1234567890, "89005924"], [20000000000, "65353130"]] as const) assert.equal(totp(secret, totpStep(t * 1000), 8), want);
    });
    const PASS = "верный пароль 2026";
    const short = await gate.password("коротко").then(() => "", (e: Error) => e.message);
    const nobody = says(await auth("password", { password: PASS, code: "000000", name: "П" }));
    const { secret, uri } = await gate.password(PASS);
    const codeAt = (t = now) => totp(unbase32(secret), totpStep(t));
    assert.throws(() => gate.acceptPassword("нет"), /Код не подошёл/);
    const { codes } = gate.acceptPassword(codeAt());
    const pw = async (password: string, code: string) => auth("password", { password, code, name: "Гость" });
    const reused = says(await pw(PASS, codeAt())); // этим кодом пароль уже подтвердили
    now += 60e3;
    const race = await Promise.all([pw(PASS, codeAt()), pw(PASS, codeAt())]);
    const guest = from(cookieOf(race.find((a) => a.code === 200) ?? race[0]!));
    const paper = [says(await pw(PASS, codes[0]!)), says(await pw(PASS, codes[0]!.toLowerCase().replace(/-/g, " ")))];
    ok("пароль: короткий не принимается; код из приложения и с бумаги годится один раз, даже двумя запросами разом; без пароля и с неверным — один и тот же отказ", () => {
      assert.match(short, /не короче 12/);
      assert.match(uri, /^otpauth:\/\/totp\/Jarvis%3Alocalhost\?secret=[A-Z2-7]{32}&issuer=Jarvis$/);
      assert.equal(new Set(codes).size, 8);
      assert.deepEqual([...new Set([nobody, reused, paper[1]])], ["403 Пароль или код не подошли"]);
      assert.deepEqual(race.map((a) => a.code).sort(), [200, 403]);
      assert.equal(paper[0], "200");
      assert.ok(!fs.readFileSync(path.join(root, "remote", "vault-remote.json"), "utf8").includes(codes[1]!.replace(/-/g, "")));
    });

    // Пароль входит, но Турбо просит отпечаток; ключ другого устройства годится, отсутствие ключей — отказ
    const guestTurbo = await guest("POST", LEAD, turbo);
    const wall: string[] = [];
    await pw(PASS, codes[3]!); // верный вход снимает прежние ошибки
    for (let i = 0; i < 5; i++) wall.push(says(await pw("неверный пароль", codeAt())).slice(0, 3));
    wall.push(says(await pw(PASS, codes[2]!)));
    gate.close();
    await tick();
    gate = boot();
    await gate.open(real());
    const afterBoot = says(await pw(PASS, codes[2]!)).slice(0, 3), passkeyWorks = (await enter(phone)).code;
    now += 15 * 60e3 + 1;
    for (let i = 0; i < 5; i++) await pw("неверный пароль", "1");
    now += 16 * 60e3;
    const longer = says(await pw(PASS, codes[2]!)).slice(0, 3);
    now += 15 * 60e3;
    const opened = says(await pw(PASS, codes[2]!));
    ok("перебор: пять ошибок закрывают вход паролем на 15 минут, потом на 30, и перезапуск ядра этого не снимает; passkey всё это время работает; Турбо со входом по паролю просит отпечаток", () => {
      assert.deepEqual(wall.slice(0, 5), Array(5).fill("403"));
      assert.match(wall[5]!, /^429 Вход паролем закрыт/);
      assert.deepEqual([afterBoot, passkeyWorks, longer, opened], ["429", 200, "429", "200"]);
      assert.equal(guestTurbo.code, 428);
    });

    // ---------- Замок ----------
    const MIN = 60e3;
    {
      const jar = cookieOf(await enter(phone)), it = from(jar), feed = await stream(jar), own3 = "0a".repeat(16);
      holders.set(own3, gate.login.session(jar)!.id);
      const page = () => ask("GET", `/api/files/site/${own3}/a.html`, { origin: "null", "sec-fetch-site": "cross-site" });
      // 55 минут панель сама перечитывает данные, а человека нет
      const busy: number[] = [];
      for (let i = 0; i < 5; i++) {
        now += 11 * MIN;
        gate.login.sweep();
        busy.push((await it("GET", "/api/remote")).code, (await it("POST", "/api/leads/jarvis", { access: "normal" })).code);
      }
      const open = [feed.gone, (await page()).code !== 423];
      slowDone = false;
      const slow = it("POST", "/api/slow");
      await tick();
      now += 5 * MIN;
      // Запросов нет, и уборка раз в минуту не нужна: ядро запирает само, когда вышел час
      await until(() => feed.gone);
      slowDone = true;
      const shut = [(await slow).body, feed.gone, says(await it("GET", "/api/remote")), says(await it("POST", "/api/leads/jarvis", { access: "normal" })), (await page()).code, await touch(jar), await stateOf(jar)];
      const icons = await Promise.all(["manifest.json", "icon-192.png", "badge.png"].map((f) => ask("GET", `/auth/${f}`, { cookie: jar })));
      ok("замок: через час без касаний вход заперт, хотя панель всё это время перечитывала данные; поток оборван, билет страницы погас, а начатое до замка действие своим ответом договаривает; значок для уведомления открыт и под замком", () => {
        assert.deepEqual(busy, Array(10).fill(200));
        assert.deepEqual(open, [false, true]);
        const no = "423 Вход заперт: подтверди отпечатком или Face ID";
        assert.deepEqual(shut, [{ ok: "дошло" }, true, no, no, 423, 423, { in: false, state: "locked" }]);
        assert.deepEqual(icons.map((a) => a.code), [200, 200, 200]);
      });

      // Чужие ответы: на вызов входа, на вызов другого входа, другого ключа; потом свой и он же повторно
      const twin = cookieOf(await enter(phone)), theirs = (await auth("unlock/options", {}, { cookie: twin })).body;
      const mine = (await auth("unlock/options", {}, { cookie: jar })).body, answer = phone.get(mine, origin);
      const wrong = [
        await auth("unlock", { response: phone.get((await auth("passkey/options")).body, origin) }, { cookie: jar }), await auth("unlock", { response: phone.get(theirs, origin) }, { cookie: jar }),
        await auth("unlock", { response: thief.get(mine, origin) }, { cookie: jar }), await auth("unlock", { password: PASS }, { cookie: jar }), await auth("unlock", { response: answer }),
      ].map((a) => a.code);
      const still = (await stateOf(jar)).state;
      const right = await auth("unlock", { response: answer }, { cookie: jar }), again = (await auth("unlock", { response: answer }, { cookie: jar })).code;
      const back = (await it("GET", "/api/remote")).code;
      const kept: number[] = [];
      for (let i = 0; i < 3; i++) {
        now += 50 * MIN;
        kept.push(await touch(jar));
      }
      // Касание записано на диск: перезапуск ядра час не сбрасывает и не продлевает
      gate.close();
      await tick();
      gate = boot();
      await gate.open(real());
      now += 50 * MIN;
      const booted = (await it("GET", "/api/remote")).code;
      now += 10 * MIN;
      const later = (await it("GET", "/api/remote")).code;
      gate.close();
      await tick();
      gate = boot();
      await gate.open(real());
      now -= 30 * MIN;
      const stays = (await stateOf(jar)).state;
      now += 30 * MIN;
      ok("отпирание: только ответ того же ключа на вызов этого входа, один раз; вход остаётся тем же, cookie прежняя; касания держат его открытым дальше часа; запертый остаётся заперт после перезапуска ядра и перевода часов", () => {
        assert.deepEqual([mine.allowCredentials.length, ...wrong, still], [1, 403, 403, 403, 403, 401, "locked"]);
        assert.deepEqual([right.code, right.headers["set-cookie"], back, again], [200, undefined, 200, 403]);
        assert.deepEqual([...kept, booted, later, stays], [200, 200, 200, 200, 423, "locked"]);
      });

      const cookieP = cookieOf(await pw(PASS, codeAt())), byPass = from(cookieP);
      now += 60 * MIN;
      const askedP = [await stateOf(cookieP), (await auth("unlock/options", {}, { cookie: cookieP })).body];
      const noP = [says(await unlock(cookieP, "неверный пароль")), says(await auth("unlock", { password: PASS }))];
      const yesP = [(await unlock(cookieP, PASS)).code, (await byPass("GET", "/api/remote")).code];
      for (let i = 0; i < 11; i++) {
        now += 55 * MIN;
        await touch(cookieP);
      }
      now += 54 * MIN;
      const lastHour = (await stateOf(cookieP)).state;
      now += 2 * MIN;
      const over = (await stateOf(cookieP)).state;
      ok("вход паролем отпирается паролем без кода, и его 12 часов от этого не растут", () => {
        assert.deepEqual(askedP, [{ in: false, state: "locked", by: "password" }, { password: true }]);
        assert.deepEqual(noP, ["403 Пароль не подошёл", "401 Нужен вход"]);
        assert.deepEqual([...yesP, lastHour, over], [200, 200, "in", "out"]);
      });

      // Часы компьютера перевели назад, а час прошёл: срок считается и по счётчику, которого перевод не касается
      const ahead = cookieOf(await enter(phone)), feed2 = await stream(ahead);
      now -= 30 * MIN;
      steady = 59 * MIN;
      await new Promise((r) => setTimeout(r, 1200));
      const early = feed2.gone;
      steady = 60 * MIN;
      await until(() => feed2.gone);
      const turned = [early, feed2.gone, (await stateOf(ahead)).state];
      [now, steady] = [now + 30 * MIN, 0];
      ok("перевод часов назад замка не откладывает: поток оборван через час по счётчику времени", () => assert.deepEqual(turned, [false, true, "locked"]));

      // Страница /auth/ у запертого входа паролем: «Войти» — обычный вход отпечатком, пароль — обычный вход с кодом
      const locked = async () => {
        const jar = cookieOf(await pw(PASS, codeAt()));
        now += 61 * MIN;
        return jar;
      };
      const [p1, p2] = [await locked(), await locked()], wasLocked = [(await stateOf(p1)).state, (await stateOf(p2)).state];
      const challenge = (await auth("passkey/options", {}, { cookie: p1 })).body, byFinger = await auth("passkey", { response: phone.get(challenge, origin) }, { cookie: p1 });
      const byCode = await auth("password", { password: PASS, code: codeAt(), name: "Гость" }, { cookie: p2 });
      const replaced = [byFinger.code, (await stateOf(cookieOf(byFinger))).state, (await stateOf(p1)).state, byCode.code, (await stateOf(cookieOf(byCode))).state, (await stateOf(p2)).state];
      ok("страница входа запертый вход не отпирает, а заменяет новым: и отпечатком, и паролем с кодом; прежний этим кончается", () => {
        assert.deepEqual(wasLocked, ["locked", "locked"]);
        assert.ok(challenge.challenge);
        assert.deepEqual(replaced, [200, "in", "out", 200, "in", "out"]);
        assert.doesNotMatch(script.body, /unlock/);
      });

      // Уведомления живут, пока этот браузер внутри, чем бы в него ни вошли
      const told = () => gate.login.subscriptions.length;
      const sub = { kinds: ["wait"], sub: { endpoint: "https://fcm.googleapis.com/fcm/send/phone", keys: { p256dh: b64(randomBytes(65)), auth: b64(randomBytes(16)) } } };
      const both = (a: Answer, mark = markOf(a)) => `${cookieOf(a)}; ${mark}`;
      const over1: unknown[] = [];
      for (const how of ["выход", "выключатель"]) {
        const a = await enter(phone), one = both(a);
        await from(one)("POST", "/api/push", sub);
        now += 61 * MIN;
        const two = both(await auth("password", { password: PASS, code: codeAt(), name: "Гость" }, { cookie: one }), markOf(a));
        const seenP = [told(), (await stateOf(one)).state, (await from(two)("GET", "/api/push")).body.kinds];
        const off = how === "выход" ? (await auth("logout", {}, { cookie: two })).code : (await from(two)("DELETE", "/api/push")).code;
        over1.push([...seenP, off, told()]);
      }
      // Дюжина незнакомых браузеров того же ключа: метка телефона и его подписка на месте
      const home = both(await enter(phone));
      await from(home)("POST", "/api/push", sub);
      for (let i = 0; i < 12; i++) await enter(phone);
      gate.known(idOf("Телефон"));
      const back8 = await enter(phone, { cookie: home }), kept8 = [told(), gate.view(null).devices.some((d) => d.strange)];
      await auth("logout", {}, { cookie: both(back8) });
      ok("уведомления: вход паролем поверх запертого видит подписку этого браузера, «Выйти» и выключатель её снимают; дюжина незнакомых браузеров не вытесняет ни метку телефона, ни его подписку", () => {
        assert.deepEqual(over1, [[1, "out", ["wait"], 200, 0], [1, "out", ["wait"], 200, 0]]);
        assert.deepEqual([...kept8, told()], [1, false, 0]);
      });
    }

    // ---------- Срок, отключение, «Выйти везде» ----------
    now += 12 * 3600e3;
    const guestLate = (await guest("GET", "/api/remote")).code, phoneStill = [(await me("GET", "/api/remote")).code, (await unlock(cookie, phone)).code, (await me("GET", "/api/remote")).code];
    const tablet = new Phone();
    const t2 = from(cookieOf(await join(tablet, "Планшет <b>")));
    const live = cookieOf(await enter(tablet));
    const [mine, theirs] = [await stream(cookie), await stream(live)];
    const list = (await me("GET", "/api/remote")).body;
    const row = list.devices.find((d: any) => d.name.startsWith("Планшет"));
    const ids = [live, cookie].map((c) => gate.login.session(c)!.id), named = () => ids.map((id) => ended.includes(id));
    // О замке этих входов ядро уже слышало
    ended.length = 0;
    const dropped = await me("POST", `/api/remote/devices/${row.id}/off`);
    await until(() => theirs.gone);
    const cut = [theirs.gone, mine.gone, ...named()];
    const outside = [(await t2("GET", "/api/remote")).code, (await enter(tablet)).code, (await me("GET", "/api/remote")).code];
    const everywhere = await me("POST", "/api/remote/logout-all");
    await until(() => mine.gone);
    const after = [mine.gone, ...named(), (await me("GET", "/api/remote")).code, (await enter(phone)).code];
    const laptop = from(cookieOf(await join(new Phone(), "Ноутбук")));
    const itself = await laptop("POST", `/api/remote/devices/${gate.view(null).devices.find((d) => d.name === "Ноутбук")!.id}/off`);
    ok("отзыв: «Отключить» рвёт поток событий этого устройства и не пускает его снова, остальные работают; «Выйти везде» рвёт все, но своё устройство входит заново; вход паролем живёт 12 часов", () => {
      assert.deepEqual([guestLate, ...phoneStill], [401, 423, 200, 200]);
      assert.equal(row.name, "Планшет b");
      assert.deepEqual(list.devices.filter((d: any) => d.here).map((d: any) => d.name), ["Телефон"]);
      assert.ok(!JSON.stringify(list).includes("publicKey") && !JSON.stringify(list).includes(secret));
      // Рядом с обрывом потока — назван ли кончившийся вход ядру
      assert.deepEqual([dropped.code, ...cut], [200, true, false, true, false]);
      assert.deepEqual(outside, [401, 403, 200]);
      assert.deepEqual([everywhere.code, ...after], [200, true, true, true, 401, 200]);
      // Кончился свой вход — браузер забывает cookie и данные тем же ответом; чужой — нет
      assert.deepEqual([everywhere, itself, dropped].map(forgets), [true, true, false]);
    });

    // ---------- Страница в рамке и вход: настоящий просмотрщик за этим же слушателем ----------
    const sheet = path.join(root, "страница", "i.html");
    fs.mkdirSync(path.dirname(sheet));
    fs.writeFileSync(sheet, "<p>страница");
    fs.writeFileSync(path.join(path.dirname(sheet), "s.css"), "p{}");
    /** Открыть страницу этим входом: её адрес и её cookie, какой её получил бы браузер. */
    const show = async (jar: string) => {
      const a = await from(jar)("POST", "/api/files/site", { path: sheet, scope: "" }), set = (a.headers["set-cookie"] ?? []).filter((c) => !c.startsWith(COOKIE));
      return { url: a.body.url as string, body: a.body as object, set, key: String(set[0]).split(";")[0]! };
    };
    const load = async (url: string, key?: string) => (await ask("GET", url, { origin: "null", "sec-fetch-site": "cross-site", ...(key ? { cookie: key } : {}) })).code;
    const reader = cookieOf(await enter(phone)), one = await show(reader), two = await show(cookieOf(await enter(phone))), css = one.url.replace("i.html", "s.css");
    const opened1 = [await load(one.url, one.key), await load(css, `a=1; ${one.key}`)];
    const lacking = [await load(one.url), await load(css), await load(one.url, two.key), await load(one.url, reader)];
    // Cookie страницы лежит у того же браузера, что и вход, но входом не служит ни сама, ни под его именем
    const asEntry = await Promise.all([one.key, `${COOKIE}=${one.key.split("=")[1]}`].map((c) => from(c)("GET", "/api/snapshot")));
    ok("страница издалека: её cookie доходит до браузера и обратно; адрес без неё, с чужой или с cookie входа — 404, а сама она входом не служит", () => {
      assert.deepEqual(Object.keys(one.body), ["url"]);
      assert.equal(one.set.length, 1);
      assert.match(one.set[0]!, new RegExp(`^__Secure-jarvis-page=[a-f0-9]{32}; Path=${one.url.replace("i.html", "")}; Secure; HttpOnly; SameSite=None; Max-Age=\\d+$`));
      assert.deepEqual([opened1, lacking, asEntry.map((a) => a.code)], [[200, 200], [404, 404, 404, 404], [401, 401]]);
    });

    const reading = new Phone();
    await join(reading, "Читалка");
    const ends: Record<string, (jar: string) => unknown> = {
      "Выйти": (jar) => auth("logout", {}, { cookie: jar }),
      "Отключить": () => gate.drop(idOf("Читалка")),
      "замок": () => void (now += 61 * MIN),
      "срок": () => (now += 7 * 86400e3 + 1, gate.login.sweep()),
    };
    const shown: Record<string, unknown> = {};
    for (const [how, end] of Object.entries(ends)) {
      const jar = cookieOf(await enter(how === "Отключить" ? reading : phone)), { url, key } = await show(jar), ticket = /[a-f0-9]{32}/.exec(url)![0];
      const was = await load(url, key);
      await end(jar);
      // Замок и срок ядро замечает само, без запросов
      await until(() => !eyes.awayHolder(ticket));
      shown[how] = [was, await load(url, key)];
      if (how !== "замок") continue;
      await unlock(jar, phone);
      const fresh = await show(jar);
      shown["отперли"] = [await load(url, key), await load(fresh.url, fresh.key)];
    }
    ok("страница издалека гаснет вместе со входом: «Выйти», «Отключить», замок и срок; после отпирания прежний адрес мёртв, новый открывается", () => {
      assert.deepEqual(shown, { "Выйти": [200, 401], "Отключить": [200, 401], "замок": [200, 401], "отперли": [401, 200], "срок": [200, 401] });
    });

    const idle = cookieOf(await enter(phone)), watched = await stream(idle);
    now += 7 * 86400e3 + 1;
    gate.login.sweep();
    await until(() => watched.gone);
    const idleCode = (await from(idle)("GET", "/api/remote")).code;
    const used = cookieOf(await enter(phone));
    const days: number[] = [];
    for (let i = 0; i < 6; i++) {
      now += 5 * 86400e3 + 600e3;
      days.push((await stateOf(used)).state === "out" ? 401 : (await unlock(used, phone)).code);
    }
    ok("срок: неделя без захода или 30 дней всего кончают вход, открытый поток рвётся сам; отпирание считается заходом, но 30 дней не продлевает", () => {
      assert.deepEqual([watched.gone, idleCode], [true, 401]);
      assert.deepEqual(days, [200, 200, 200, 200, 200, 401]);
    });

    // Пока сверялась подпись: доступ выключили; срок запертого входа вышел
    const meanwhile: unknown[] = [];
    {
      const inner = gate.login as unknown as { proved: (...a: unknown[]) => Promise<unknown> }, proved = inner.proved.bind(gate.login);
      const during = (act: () => void) => (inner.proved = async (...a) => {
        const d = await proved(...a);
        inner.proved = proved;
        act();
        return d;
      });
      const reply = phone.get((await auth("passkey/options")).body, origin);
      during(() => void gate.off());
      meanwhile.push(await gate.login.passkey({ response: reply }, undefined).then(() => "вошёл", (e: Error) => e.message));
      await gate.on();
      meanwhile.push(gate.view(null).devices.some((d) => d.inside));
      const jar = cookieOf(await enter(phone));
      now += 2 * 3600e3;
      const held9 = phone.get((await auth("unlock/options", {}, { cookie: jar })).body, origin);
      during(() => void (now += 7 * 86400e3));
      meanwhile.push(says(await auth("unlock", { response: held9 }, { cookie: jar })), (await stateOf(jar)).state);
    }
    ok("пока сверялась подпись, доступ выключили — вход не остаётся ждать включения; вышел срок — отпирание его не продлевает", () => assert.deepEqual(meanwhile, ["Вход не прошёл. Попробуй ещё раз", false, "401 Нужен вход", "out"]));

    const last = from(cookieOf(await enter(phone)));
    const quit = cookieOf(await enter(phone));
    const logout = await auth("logout", {}, { cookie: quit });
    const loggedOut = (await from(quit)("GET", "/api/remote")).code;
    const renamed = await gate.name("https://panel.example", false).then(() => "", (e: Error) => e.message);
    const offRemote = await last("POST", "/api/remote/off");
    const dead = await ask("GET", "/auth/").then(() => "отвечает", () => "нет слушателя");
    const status = gate.view(null);
    const damaged = path.join(root, "remote", "vault-remote.json");
    fs.writeFileSync(damaged, '{"on":true,"origin":"https://panel.example"}');
    const broken = boot();
    await broken.open(real());
    ok("выход, выключение издалека и испорченный файл: сессии кончились, слушателя нет, устройства целы; смена адреса при подключённых устройствах — только с согласия", () => {
      assert.deepEqual([logout, offRemote].map(forgets), [true, true]);
      assert.deepEqual([logout.code, loggedOut], [200, 401]);
      assert.match(renamed, /подключить заново/);
      assert.deepEqual([offRemote.code, dead, status.on, status.port], [200, "нет слушателя", false, null]);
      assert.deepEqual(status.devices.map((d) => [d.name, d.inside]), [["Телефон", false]]);
      assert.deepEqual([broken.view(null).on, broken.view(null).port], [false, null]);
      assert.match(String(broken.problem), /повреждён/);
    });

    // ---------- Файл входов, записанный прежним ядром: ни меток, ни ждущих, ни способа связи в нём нет ----------
    {
      gate.close();
      broken.close();
      await tick();
      const key = new Phone(), salt = "c29sbGVzcw", secret = "JBSWY3DPEHPK3PXP", token = (n: number) => String(n).padStart(43, "0"), t = now;
      key.user = b64(Buffer.from("vladelec-0000000"));
      const session = (n: number, more: object = {}) => ({ id: `s${n}`, hash: sha(token(n)).toString("hex"), device: "d1", name: "Старый телефон", createdAt: t - 86400e3, lastAt: t - 1000 + n, ...more });
      fs.writeFileSync(damaged, JSON.stringify({
        on: true, origin, link: { user: "jarvis", host: "relay.example", port: 22, remotePort: 9443, key: "ssh-ed25519 AAAAFAKE" }, user: key.user,
        devices: [{ id: "d1", name: "Старый телефон", createdAt: t - 9 * 86400e3, lastAt: t - 1000, cred: { id: b64(key.id), publicKey: key.publicKey, counter: 0, transports: ["internal"] } }],
        // Полный список: следующий вход вытеснит самый давний. Отметки касания (actAt) в прежнем файле нет
        sessions: Array.from({ length: 50 }, (_, i) => session(i, i === 40 ? { locked: true } : {})),
        password: { salt, hash: await hashPassword(PASS, salt), totp: secret, step: 0, codes: [] }, wall: { fails: 0, until: 0, rounds: 0 },
      }));
      gate = boot();
      await gate.open(real());
      const jar = `${COOKIE}=${token(49)}`, first = await from(jar)("GET", "/api/remote");
      const mark = String(first.headers["set-cookie"]?.[0]).split(";")[0]!, next = await from(`${jar}; ${mark}`)("GET", "/api/remote");
      const eldest = await stream(`${COOKIE}=${token(0)}`), younger = await stream(`${COOKIE}=${token(1)}`);
      const entered = await enter(key, { cookie: mark });
      await until(() => eldest.gone);
      const pushed = [eldest.gone, younger.gone, (await stateOf(`${COOKIE}=${token(0)}`)).state];
      const byPassword = says(await auth("password", { password: PASS, code: totp(unbase32(secret), totpStep(now)), name: "Запас" }));
      const shutJar = `${COOKIE}=${token(40)}`, shut = [await stateOf(shutJar), await from(shutJar)("GET", "/api/remote"), await from(shutJar)("GET", "/")] as const;
      const again = await enter(key, { cookie: `${shutJar}; ${mark}` });
      const swapped = [again.code, ...(await Promise.all([shutJar, cookieOf(again), `${COOKIE}=${token(2)}`].map(stateOf))).map((x) => x.state)];
      const v = gate.view(null);
      ok("файл входов прежнего ядра: устройство внутри без нового входа и молча получает метку, адрес и запасной вход на месте; 51-й вход вытесняет самый давний вместе с его потоком", () => {
        assert.deepEqual([first.code, next.code, next.headers["set-cookie"], entered.code, byPassword], [200, 200, undefined, 200, "200"]);
        assert.match(mark, /^__Host-jarvis-device=[\w-]{43}$/);
        assert.deepEqual([v.on, v.origin, v.server, v.password], [true, origin, "jarvis@relay.example:22 9443", { codesLeft: 0 }]);
        assert.deepEqual(v.devices.filter((d) => d.kind === "passkey").map((d) => [d.name, d.fresh, d.waits, d.strange]), [["Старый телефон", false, false, false]]);
        assert.deepEqual(pushed, [true, false, "out"]);
      });
      ok("запертый вход: 423 со своей причиной и без данных, браузер его не забывает; новый вход из него же заменяет запертый и чужих не вытесняет", () => {
        assert.deepEqual(swapped, [200, "out", "in", "in"]);
        assert.deepEqual(shut[0], { in: false, state: "locked" });
        assert.deepEqual([shut[1].code, shut[1].body.state, shut[1].headers["clear-site-data"]], [423, "locked", undefined]);
        assert.deepEqual([shut[2].code, shut[2].headers.location], [302, "/auth/"]);
      });
    }

    // ---------- Адрес вида *.ts.net: для входа он такой же, как свой домен ----------
    {
      gate.close();
      await tick();
      [origin, host] = ["https://my-pc.tail1234.ts.net", "my-pc.tail1234.ts.net"];
      fs.writeFileSync(damaged, JSON.stringify({ on: true, origin, user: b64(Buffer.from("vladelec-0000000")), devices: [], sessions: [], password: null, wall: { fails: 0, until: 0, rounds: 0 } }));
      gate = boot();
      await gate.open(real());
      // Соседний компьютер той же сети для браузера «тот же сайт»
      const key = new Phone(), next = "https://other.tail1234.ts.net";
      const strangers = [
        await ask("GET", "/auth/state", { host: `localhost:${port}` }), await ask("GET", "/auth/state", { host: "other.tail1234.ts.net" }), await auth("passkey/options", {}, { origin: next, "sec-fetch-site": "same-site" }),
      ].map((a) => a.code);
      const joined = await knock(key, "Телефон"), jar = `${cookieOf(joined)}; ${markOf(joined)}`, it = from(jar), waits = (await stateOf(jar)).state;
      gate.known(idOf("Телефон"));
      const alien = (await auth("passkey", { response: key.get((await auth("passkey/options")).body, next) })).code;
      const subscribe = async (endpoint: string) => (await it("POST", "/api/push", { kinds: ["wait"], sub: { endpoint, keys: { p256dh: b64(randomBytes(65)), auth: b64(randomBytes(16)) } } })).code;
      const pushed = [await subscribe(`${origin}/push`), await subscribe("https://fcm.googleapis.com.tail1234.ts.net/a"), await subscribe("https://fcm.googleapis.com/fcm/send/a"), gate.login.subscriptions.length];
      const feed = await stream(jar), { id } = gate.login.session(jar)!;
      now += 60 * MIN;
      await until(() => feed.gone);
      const shut = [(await it("GET", "/api/remote")).code, ended.includes(id), (await unlock(jar, thief).catch(() => ({ code: 0 }))).code, (await unlock(jar, key)).code, (await it("GET", "/api/remote")).code];
      const again = await stream(jar);
      gate.drop(idOf("Телефон"));
      await until(() => again.gone);
      const off = [(await stateOf(jar)).state, (await enter(key)).code, gate.login.subscriptions.length];
      ok("адрес *.ts.net: вход, passkey, уведомления, замок и «Отключить» те же, что у своего домена; соседний компьютер той же сети Tailscale — чужой", () => {
        assert.deepEqual([...strangers, waits, alien], [401, 401, 403, "waits", 403]);
        assert.deepEqual(pushed, [400, 400, 200, 1]);
        assert.deepEqual(shut, [423, true, 403, 200, 200]);
        assert.deepEqual(off, ["out", 403, 0]);
      });
    }

    // ---------- Программа связи: свой сервер отдаёт архив, обрывает его или подменяет ----------
    const pack = path.join(root, "pack"), exeText = "выдуманный Caddy, не запускается";
    fs.mkdirSync(pack);
    fs.writeFileSync(path.join(pack, "caddy.exe"), exeText);
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-a", "-cf", "good.zip", "caddy.exe"], { cwd: pack, windowsHide: true });
    const zip = fs.readFileSync(path.join(pack, "good.zip"));
    let gives: "cut" | "wrong" | "good" = "cut", downloads = 0;
    const github = http.createServer((_, res) => {
      downloads++;
      res.writeHead(200, { "content-length": String(zip.length) });
      if (gives === "cut") return void res.write(zip.subarray(0, 40), () => setTimeout(() => res.destroy(), 50));
      res.end(gives === "good" ? zip : Buffer.alloc(zip.length, 1));
    }).listen(0, "127.0.0.1");
    await until(() => github.listening);
    const home2 = path.join(root, "install"), bin = path.join(home2, "remote", "bin");
    const boxes = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("jarvis-caddy-")).length;
    const boxesBefore = boxes();
    const inst: Remote = (third = new Remote({
      data: home2, webDist: root, holder: () => null, changed: () => undefined, stand: true, gatePort: await freePort(),
      caddy: { url: `http://127.0.0.1:${(github.address() as net.AddressInfo).port}/caddy.zip`, sha512: createHash("sha512").update(zip).digest("hex") },
    }));
    const program = () => inst.view(null).program;
    /** Нажали дважды: идёт одна установка. */
    const press = async (what: typeof gives) => {
      gives = what;
      inst.install();
      inst.install();
      const going = program().going !== null;
      await until(() => !program().going);
      return [going, program().ready, program().problem, fs.existsSync(bin) ? fs.readdirSync(bin) : [], boxes() - boxesBefore];
    };
    await inst.open(real());
    await inst.name("https://panel.example", false);
    const bare = [await inst.on().then(() => "", (e: Error) => e.message), inst.view(null).on];
    const torn = await press("cut"), alien = await press("wrong"), whole = await press("good"), fetched = downloads;
    inst.install();
    await inst.on();
    const lit = [inst.view(null).on, inst.view(null).port !== null, inst.view(null).tunnel.stage, downloads - fetched, fs.readFileSync(path.join(bin, "caddy.exe"), "utf8")];
    github.close();
    ok("программа связи: без неё доступ не включается; обрыв скачивания и чужой файл — причина словами, на диске ничего не остаётся; повтор ставит, и доступ включается без перезапуска ядра", () => {
      assert.match(String(bare[0]), /установи программу связи/);
      assert.equal(bare[1], false);
      assert.deepEqual([torn[0], torn[1], ...torn.slice(3)], [true, false, [], 0]);
      assert.match(String(torn[2]), /оборвалось.*проверь интернет/);
      assert.deepEqual([alien[0], alien[1], ...alien.slice(3)], [true, false, [], 0]);
      assert.match(String(alien[2]), /не совпал с официальным/);
      assert.deepEqual(whole, [true, true, null, ["caddy.exe"], 0]);
      assert.equal(fetched, 3);
      assert.deepEqual(lit, [true, true, "server", 0, exeText]);
    });

    // ---------- Переключения: порт один, ошибка не оставляет «включён» без слушателя ----------
    const data = path.join(root, "second"), [shared, p1, p2] = [await freePort(), await freePort(), await freePort()];
    const r = (second = new Remote({ data, webDist: root, holder: () => null, changed: () => undefined, stand: true, gatePort: shared }));
    const why = (p: Promise<unknown> | (() => unknown)) => Promise.resolve().then(() => (typeof p === "function" ? p() : p)).then(() => "", (e: Error) => e.message);
    const look = () => { const v = r.view(null); return [v.on, v.port, v.tunnel.stage]; };
    const reply = (at: number) => new Promise<number>((done) => http.get({ host: "127.0.0.1", port: at, path: "/auth/state", agent: false, headers: { host: new URL(r.view(null).origin!).host } }, (res) => (res.resume(), done(res.statusCode!))).on("error", () => done(0)));
    fs.mkdirSync(path.join(data, "remote", "bin"), { recursive: true });
    fs.copyFileSync(path.join(bin, "caddy.exe"), path.join(data, "remote", "bin", "caddy.exe"));
    await r.open(real());
    await r.name("https://one.example", false);
    await r.on();
    const steps = [look()];
    // Соединение, которое никто не закрывает: порт всё равно должен освободиться
    const holding = net.connect(shared, "127.0.0.1").on("error", () => undefined);
    await until(() => !holding.connecting);
    await r.name("https://two.example", false);
    steps.push([...look(), await reply(shared)]);
    r.off();
    r.off();
    await r.on();
    steps.push([...look(), await reply(shared)]);
    await r.name(`http://localhost:${p1}`, false);
    steps.push([...look(), await reply(p1), await reply(shared)]);
    const plug = net.createServer().listen(p2, "127.0.0.1");
    await until(() => plug.listening);
    const taken = await why(r.name(`http://localhost:${p2}`, false)), limping = [r.view(null).on, r.view(null).port, r.problem];
    const offNow = (r.off(), await until(() => r.problem === null), [r.view(null).on, r.problem]);
    const noStart = [await why(r.on()), r.view(null).on, r.problem];
    await new Promise((done) => plug.close(done));
    await r.on();
    steps.push([...look(), await reply(p2)]);
    // Диск не пишется: на месте файла — папка
    const file = path.join(data, "remote", "vault-remote.json"), saved = fs.readFileSync(file);
    fs.rmSync(file);
    fs.mkdirSync(file);
    const stuck = [await why(r.name(`http://localhost:${p1}`, false)), r.view(null).origin, await reply(p2)];
    const offBad = [await why(() => r.off()), r.view(null).on];
    await until(() => r.view(null).tunnel.stage === "off");
    const onBad = [await why(r.on()), ...look()];
    await new Promise((done) => setTimeout(done, 1100));
    const gone = await reply(p2);
    fs.rmdirSync(file);
    fs.writeFileSync(file, saved);
    ok("переключения: смена адреса и быстрое «выключить — включить» ждут свой же порт; переход на localhost гасит связь; порт занят или диск не пишется — включение не оставляет «включён», смена адреса говорит причину, выключение действует всё равно", () => {
      assert.deepEqual(steps, [[true, shared, "server"], [true, shared, "server", 200], [true, shared, "server", 200], [true, p1, "off", 200, 0], [true, p2, "off", 200]]);
      assert.match(taken, /порт занят/);
      assert.deepEqual(limping.slice(0, 2), [true, null]);
      assert.match(String(limping[2]), /порт занят.*пробует снова/);
      assert.deepEqual(offNow, [false, null]);
      assert.match(String(noStart[0]), /порт занят/);
      assert.deepEqual(noStart.slice(1), [false, null]);
      assert.match(String(stuck[0]), /не записан на диск/);
      assert.deepEqual(stuck.slice(1), [`http://localhost:${p2}`, 200]);
      assert.match(String(offBad[0]), /до перезапуска Jarvis отзыв действует/);
      assert.equal(offBad[1], false);
      assert.match(String(onBad[0]), /не записан на диск/);
      assert.deepEqual([...onBad.slice(1), gone], [false, null, "off", 0]);
    });
  } finally {
    console.error = realError;
    second?.close();
    third?.close();
    gate.close();
    for (const r of control.runs.values()) r.stop();
    setVaultSecrets([]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
