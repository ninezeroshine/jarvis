// Стенд доступа издалека одной командой, без сервера, интернета-адреса и модели. Настоящие здесь ядро, панель, вход, Caddy и
// ssh; подставные — сервер связи (на этом же компьютере, посредник рвёт или подвешивает связь), сертификат (свой корень
// Caddy), отпечаток (виртуальный, в Edge), модель и служба уведомлений (scripts/stand-model.mjs): наружу не уходит ничего.
//
//   npm run remote:stand                  — открыть телефон и домашнюю панель в окнах Edge; команды стенда — в этой консоли
//   npm run remote:stand -- --pass        — пройти весь путь самому без окон (около трёх минут) и выйти
//   npm run remote:stand -- --pass --lock — только вход, замок и уведомления (около двух минут)
//   npm run remote:stand -- --pass --files — только замок поверх открытого файла (около минуты)
//   npm run remote:stand -- --headless    — поднять без окон и держать 30 минут или до q: для приёмщика, который бьёт запросами
//   … --caddy <файл.zip>                  — взять уже скачанный архив Caddy (сумма сверяется)
//   … --shots <папка>                     — складывать снимки экрана
//
// Данные, память и профиль — во временной папке, порты свои (4794–4799); уходя, стенд гасит своё и убирает папку.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { createHash, createHmac, X509Certificate } from "node:crypto";
import { installCaddy } from "../core/remote/caddy.ts";

const arg = (n: string) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
/** Выбранный элемент — по CSS, остальное — по надписи. */
const CSS = /^([.#[]|button\[)/;
const PASS = process.argv.includes("--pass"), QUIET = PASS || process.argv.includes("--headless"), SHOTS = arg("--shots");
const CORE = 4796, GATE = CORE + 2, CADDY = CORE + 3, SSH = 4795, REMOTE = 4794, NAME = "panel.test", OWN = `https://${NAME}`;
/** Второй способ связи: команда Tailscale подставная, имя и порт те же, что в scripts/stand-tailscale.mjs. */
const TAIL = CORE + 1, TAILNET = "my-pc.tail1234.ts.net";
/** Адрес, по которому телефон ходит сейчас. */
let AT = OWN;
const HOME = `http://127.0.0.1:${CORE}`;
const app = path.resolve(import.meta.dirname, "..");
const base = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-remote-stand-"));
const local = path.join(base, "local"), data = path.join(local, "Jarvis"), profile = path.join(base, "home"), memory = path.join(base, "memory");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => Promise<T | false | null | undefined> | T | false | null | undefined, ms = 20e3): Promise<T> {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    // Запрос со страницы может и не вернуться: под замком он ждёт отпечатка
    const v = await Promise.race([Promise.resolve().then(f).catch(() => null), sleep(5000).then(() => null)]);
    if (v) return v;
    if (Date.now() > end) throw new Error(`не дождался: ${what}`);
  }
}

// ---------- ядро ----------

let core: ChildProcess | null = null;
function startCore() {
  const env: NodeJS.ProcessEnv = { ...process.env, LOCALAPPDATA: local, APPDATA: path.join(profile, "AppData", "Roaming"), USERPROFILE: profile, HOME: profile, OneDrive: "", JARVIS_MEMORY: memory, JARVIS_PORT: String(CORE), STAND_ATTEMPTS: path.join(base, "attempts.json"), STAND_SAID: path.join(base, "said.jsonl"), STAND_CLOCK: path.join(base, "clock"), STAND_PUSH: path.join(base, "push.jsonl") };
  for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI)/.test(k)) delete env[k];
  const log = fs.openSync(path.join(base, "core.log"), "a");
  core = spawn(process.execPath, ["stand-model.mjs", "stand-tailscale.mjs"].flatMap((f) => ["--import", new URL(f, import.meta.url).href]).concat("core/main.ts"), { cwd: app, env, windowsHide: true, stdio: ["ignore", log, log] });
  fs.closeSync(log);
}
/** Запрос домашней панели: адрес и заголовок те же, что у неё. */
async function home<T = any>(p: string, body?: object): Promise<T> {
  const r = await fetch(HOME + p, body ? { method: "POST", headers: { "x-jarvis": "1", "content-type": "application/json" }, body: JSON.stringify(body) } : { headers: { "x-jarvis": "1" } });
  const j = await r.json();
  if (!r.ok) throw new Error(`${p}: ${(j as { error?: string }).error ?? r.status}`);
  return j as T;
}
const view = () => home("/api/remote");

// ---------- сервер связи и посредник ----------

let mode: "ok" | "cut" | "hang" = "ok";
const pairs = new Set<net.Socket>();
/** Посредник между ssh компьютера и сервером: cut — рвёт и не пускает, hang — держит соединение, но молчит. */
function relay(to: number) {
  return net.createServer((a) => {
    if (mode !== "ok") return void a.destroy();
    const b = net.connect(to, "127.0.0.1");
    for (const [x, y] of [[a, b], [b, a]] as const) {
      pairs.add(x);
      x.on("data", (d) => mode !== "hang" && y.write(d)).on("error", () => y.destroy()).on("close", () => (pairs.delete(x), y.destroy()));
    }
  });
}
function link(m: typeof mode) {
  mode = m;
  if (m === "cut") for (const s of pairs) s.destroy();
}

async function server(): Promise<string> {
  const tools = path.join(base, "tools");
  fs.mkdirSync(tools);
  // Подставной сервер — пакет ssh2: ставится сюда же, в зависимости Jarvis не входит, свои сценарии установки не запускает
  execFileSync(process.execPath, [path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), "i", "--prefix", tools, "--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional", "ssh2@2.0.0"], { stdio: "ignore", windowsHide: true });
  const { Server, utils } = createRequire(path.join(tools, "x.js"))("ssh2");
  const host = path.join(base, "host");
  execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh-keygen.exe"), ["-q", "-t", "ed25519", "-N", "", "-f", host], { windowsHide: true });
  const own = async () => utils.parseKey(/^KEY='(.+)'$/m.exec((await home("/api/remote/server", {})).script)![1]);
  const known = await own();
  let listening: net.Server | null = null;
  const s = new Server({ hostKeys: [fs.readFileSync(host)] }, (c: any) => {
    let mine: net.Server | null = null;
    c.on("authentication", (x: any) => {
      if (x.method !== "publickey" || x.username !== "jarvis" || !x.key.data.equals(known.getPublicSSH())) return x.reject(["publickey"]);
      if (x.signature && known.verify(x.blob, x.signature, x.hashAlgo) !== true) return x.reject();
      x.accept();
    });
    c.on("request", (accept: any, reject: any, name: string, info: any) => {
      if (name !== "tcpip-forward" || info.bindAddr !== "127.0.0.1" || info.bindPort !== REMOTE) return reject?.();
      // Прежняя связь зависла, а порт держит — как у настоящего сервера без настройки ClientAlive
      if (listening) return reject?.();
      mine = listening = net.createServer((sock) => {
        c.forwardOut(info.bindAddr, info.bindPort, sock.remoteAddress, sock.remotePort, (e: Error | undefined, ch: any) => {
          if (e) return void sock.destroy();
          sock.pipe(ch).pipe(sock);
          sock.on("error", () => ch.destroy());
          ch.on("error", () => sock.destroy()).on("close", () => sock.destroy());
        });
      });
      mine.once("error", () => reject?.()).listen(REMOTE, "127.0.0.1", () => accept?.());
    });
    c.on("session", (_: any, reject: any) => reject());
    c.on("error", () => undefined);
    c.on("close", () => {
      if (!mine) return;
      mine.close();
      if (listening === mine) listening = null;
    });
  });
  const port = await new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
  await new Promise<void>((r, no) => relay(port).once("error", no).listen(SSH, "127.0.0.1", r));
  return `jarvis@127.0.0.1:${SSH} ${REMOTE} ${fs.readFileSync(`${host}.pub`, "utf8").trim().split(" ").slice(0, 2).join(" ")}`;
}

// ---------- Edge ----------

class Page {
  private n = 0;
  private readonly waits = new Map<number, [(v: any) => void, (e: Error) => void]>();
  readonly dialogs: string[] = [];
  readonly ws: WebSocket;
  /** Виртуальный отпечаток устройства и порт отладки его браузера: ими пользуется раздел о замке. */
  key = "";
  port = "";
  private clock: string | null = null;
  /** Последнее событие браузера каждого вида. */
  readonly last = new Map<string, any>();
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data));
      if (m.method === "Page.javascriptDialogOpening" && PASS) {
        this.dialogs.push(m.params.message);
        void this.cdp("Page.handleJavaScriptDialog", { accept: true });
      }
      if (m.method) this.last.set(m.method, m.params);
      const w = this.waits.get(m.id);
      if (!w) return;
      this.waits.delete(m.id);
      if (m.error) w[1](new Error(m.error.message));
      else w[0](m.result);
    });
  }
  cdp(method: string, params: object = {}): Promise<any> {
    const id = ++this.n;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r, no) => this.waits.set(id, [r, no]));
  }
  async js<T = any>(code: string): Promise<T> {
    const r = await this.cdp("Runtime.evaluate", { expression: code, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  text = () => this.js<string>("document.body?.innerText ?? ''");
  sees = (s: string, ms?: number) => until(`на экране «${s}»`, async () => (await this.text()).includes(s), ms);
  /** Настоящее нажатие в середину видимого элемента: закрытый чем-то другим не считается. */
  async tap(what: string, ms = 10e3): Promise<void> {
    let was = "";
    // Место прочитано дважды: пока раскладка едет, нажатие ушло бы мимо
    const at = await until(`кнопка ${what}`, async () => {
      const p = await this.js<[number, number] | null>(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(CSS.test(what) ? what : "button, a, [role=option], [role=menuitemradio], summary")})]
        .filter((x) => ${CSS.test(what) ? "true" : `(x.innerText.trim().split("\\n")[0].trim() === ${JSON.stringify(what)} || x.getAttribute("aria-label") === ${JSON.stringify(what)})`} && !x.disabled && x.getClientRects().length).at(-1);
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, top = document.elementFromPoint(x, y);
      return top && el.contains(top) ? [x, y] : null;
    })()`);
      const same = !!p && String(p) === was;
      was = String(p);
      return same && p;
    }, ms);
    for (const type of ["mousePressed", "mouseReleased"]) await this.cdp("Input.dispatchMouseEvent", { type, x: at[0], y: at[1], button: "left", clickCount: 1 });
  }
  type = (text: string) => this.cdp("Input.insertText", { text });
  async open(url: string) {
    await this.cdp("Page.navigate", { url });
  }
  /** Палец: true — приложат сразу, false — не подтвердится. */
  finger = (yes: boolean) => this.cdp("WebAuthn.setUserVerified", { authenticatorId: this.key, isUserVerified: yes });
  /** Часы страницы идут вперёд на столько: и нынешней, и всех, что откроются на этом устройстве потом. */
  async ahead(ms: number) {
    const source = `{ window.__real ??= Date.now.bind(Date); Date.now = () => window.__real() + ${ms}; }`;
    if (this.clock) await this.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: this.clock });
    this.clock = (await this.cdp("Page.addScriptToEvaluateOnNewDocument", { source })).identifier;
    await this.js(source);
  }
  async shot(name: string) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await sleep(500);
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from((await this.cdp("Page.captureScreenshot", { format: "png" })).data, "base64"));
  }
}

/** Подключиться к вкладке или служебному скрипту браузера. */
async function attach(port: string, type: string, url = ""): Promise<Page> {
  // Служебные скрипты есть и у расширений самого Edge
  const t = await until(`Edge: ${type}`, async () => ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as any[]).find((x) => x.type === type && x.url.startsWith(url)));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, no) => (ws.addEventListener("open", r), ws.addEventListener("error", no)));
  return new Page(ws);
}
const edges: ChildProcess[] = [];
const pages: [string, Page][] = [];
/** Своё устройство: отдельный профиль браузера и свой виртуальный отпечаток. */
async function device(name: string, width: number, height: number, phone: boolean, spki: string): Promise<Page> {
  const exe = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles].map((d) => path.join(d ?? "", "Microsoft", "Edge", "Application", "msedge.exe")).find((f) => fs.existsSync(f));
  if (!exe) throw new Error("Microsoft Edge не найден");
  const dir = path.join(base, `edge-${name}`);
  const e = spawn(exe, [
    // Уведомление стенда — внутри его браузера, а не на рабочем столе владельца
    "--disable-features=NativeNotifications",
    ...(QUIET ? ["--headless=new"] : [`--window-size=${phone ? width + 40 : width},${height + 120}`]), "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", "--disable-sync",
    `--host-resolver-rules=MAP ${NAME}:443 127.0.0.1:${REMOTE}, MAP ${TAILNET}:443 127.0.0.1:${TAIL}`, `--ignore-certificate-errors-spki-list=${spki}`, "about:blank",
  ], { stdio: "ignore" });
  edges.push(e);
  const port = await until("Edge", () => fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8").split("\n")[0], 30e3);
  const p = await attach(port, "page");
  p.port = port;
  pages.push([name, p]);
  await p.cdp("Page.enable");
  await p.cdp("WebAuthn.enable");
  p.key = (await p.cdp("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })).authenticatorId;
  if (phone) await p.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
  // Окон несколько, а телефон у человека в руках: без этого страница считает себя забытой и палец сама не спросит
  if (phone) await p.cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  else if (PASS) await p.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  return p;
}
/** Отпечаток издателя, который Caddy шлёт с сертификатом: ему Edge стенда верит, и вход по отпечатку идёт как на настоящем адресе. */
function spkiOf(): string {
  const issuer = new X509Certificate(fs.readFileSync(path.join(data, "remote", "caddy", "pki", "authorities", "local", "intermediate.crt")));
  return createHash("sha256").update(issuer.publicKey.export({ type: "spki", format: "der" })).digest("base64");
}

// ---------- что запущено ----------

const ps = (script: string) => execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8", windowsHide: true });
/** Программы связи этого стенда: узнаются по его папке в командной строке. */
function programs(): { pid: number; name: string }[] {
  const out = ps(`Get-CimInstance Win32_Process -Filter "Name='caddy.exe' or Name='ssh.exe' or Name='node.exe'" | Where-Object { $_.CommandLine -like '*${path.basename(base)}*' } | ForEach-Object { "$($_.ProcessId) $($_.Name) $($_.CommandLine -like '*keeper.mjs*')" }`);
  return out.trim().split(/\r?\n/).filter(Boolean).map((l) => l.split(" ")).map(([pid, name, k]) => ({ pid: Number(pid), name: k === "True" ? "сторож" : name! }));
}
const listens = (pid: number) => [...execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true }).matchAll(/^\s*TCP\s+(\S+)\s+\S+\s+\S+\s+(\d+)\s*$/gm)].filter((m) => Number(m[2]) === pid && /:0\s/.test(m[0])).map((m) => m[1]!);
const taken = (port: number) => new Promise<boolean>((r) => {
  const s = net.connect(port, "127.0.0.1").once("connect", () => (s.destroy(), r(true))).once("error", () => r(false));
});

// ---------- подъём и уборка ----------

async function up(): Promise<void> {
  for (const p of [CORE, GATE, CADDY, SSH, REMOTE, TAIL]) if (await taken(p)) throw new Error(`порт ${p} занят: закрой прежний стенд`);
  if (!fs.existsSync(path.join(app, "web", "dist", "index.html"))) throw new Error("панель не собрана: выполни npm run build");
  const site = path.join(profile, "Documents", "Site");
  for (const d of [data, memory, site]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(site, "PROJECT.md"), "# Site\n\n> Сейчас: пример для стенда\n");
  fs.writeFileSync(path.join(site, "CLAUDE.md"), "# Правила стенда\n");
  fs.writeFileSync(path.join(data, "settings.json"), JSON.stringify({ morning: { enabled: false }, setupDone: true, updateCheck: false, mainEngine: "claude", engines: { claude: { on: true }, codex: { on: false }, antigravity: { on: false } } }));
  startCore();
  await until("ядро", () => home("/api/snapshot"), 30e3);
}
function kill(p: ChildProcess | null) {
  if (p?.pid && p.exitCode === null) try {
    execFileSync("taskkill", ["/pid", String(p.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
  } catch {
    // уже кончился
  }
}
let ending = false;
async function down(code: number): Promise<never> {
  const why = code && core?.exitCode === null ? await view().then((v) => JSON.stringify({ ...v, devices: v.devices?.length }).slice(0, 1200), () => "ядро не ответило") : code ? "ядро не работает" : "";
  if (ending) return new Promise(() => undefined);
  ending = true;
  for (const e of edges) kill(e);
  if (core?.exitCode === null) {
    await home("/api/system/shutdown", {}).catch(() => undefined);
    await until("ядро погасло", () => core!.exitCode !== null, 8e3).catch(() => kill(core));
  }
  await until("программы связи погасли", () => !programs().length, 10e3).catch(() => console.log("ОСТАЛОСЬ:", programs()));
  if (why) console.log(why, "\n" +fs.readFileSync(path.join(base, "core.log"), "utf8").split("\n").slice(-25).join("\n"));
  await until("папка убрана", () => (fs.rmSync(base, { recursive: true, force: true }), true), 8e3).catch(() => console.log(`Папка осталась: ${base}`));
  process.exit(code);
}

// ---------- проход ----------

const t0 = Date.now();
const ok = (s: string) => console.log(`  ✓ ${s} (${((Date.now() - t0) / 1000).toFixed(0)} с)`);
function must(yes: unknown, s: string): asserts yes {
  if (!yes) throw new Error(`не так: ${s}`);
}
async function connected(): Promise<string> {
  await home("/api/remote/on", {});
  await until("связь", async () => (await view()).tunnel.stage === "up", 40e3);
  return spkiOf();
}
async function send(p: Page, text: string) {
  await p.tap(".composer textarea, textarea");
  await p.type(text);
  await p.tap("Отправить");
}
/** Часы ядра, а с ними и названных устройств, уходят вперёд ещё на столько. */
let ahead = 0;
async function jump(ms: number, ...on: Page[]) {
  ahead += ms;
  fs.writeFileSync(path.join(base, "clock"), String(ahead));
  // Ядро смотрит в файл часов пять раз в секунду
  await sleep(400);
  await Promise.all(on.map((p) => p.ahead(ahead)));
}
/** То же, но дождаться связи: скачок часов ядро принимает за сон компьютера и в ближайшие пять секунд соединяется заново. */
async function later(ms: number, ...on: Page[]) {
  const from = Date.now() + ahead + ms;
  await jump(ms, ...on);
  await until("связь после скачка часов", async () => {
    const { stage, since } = (await view()).tunnel;
    return stage === "up" && since >= from;
  }, 60e3);
}
/** Приложение с кодами: шесть цифр на сейчас, по часам ядра. */
function totp(secret: string): string {
  const bits = [...secret].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2))), step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor((Date.now() + ahead) / 30e3)));
  const h = createHmac("sha1", key).update(step).digest(), n = (h.readUInt32BE(h[19]! & 15) & 0x7fffffff) % 1e6;
  return String(n).padStart(6, "0");
}
/** Запрос со страницы мимо её обёртки: виден сам ответ ядра, отпечаток не спрашивается. */
const raw = (p: Page, method: string, at: string, body?: object) => p.js<{ code: number; text: string }>(`new Promise((r) => {
  const x = new XMLHttpRequest();
  x.open(${JSON.stringify(method)}, ${JSON.stringify(at)});
  x.setRequestHeader("x-jarvis", "1");
  x.setRequestHeader("content-type", "application/json");
  x.onloadend = () => r({ code: x.status, text: x.responseText.slice(0, 2000) });
  x.send(${body ? JSON.stringify(JSON.stringify(body)) : "null"});
})`);
const WAITS = "Нажми «Это я» на компьютере";
const opened = (p: Page) => until("панель открылась", async () => (await p.js<string>("location.pathname")) === "/" && (await p.js("!!document.querySelector('.phone-tabs, .island-nav')")), 20e3);
/** Ввести на устройстве код с домашнего экрана: дальше оно ждёт «Это я». */
async function knock(desk: Page, p: Page, shot: string) {
  // Подпись зависит от того, первое ли это устройство
  const names = ["Показать код для телефона", "Ещё устройство", "Добавить"];
  await desk.tap(await until("кнопка подключения", () => desk.js<string>(`${JSON.stringify(names)}.find((n) => [...document.querySelectorAll("button")].some((b) => b.innerText.trim() === n))`)));
  const code = await until("код", () => desk.js<string>(`document.querySelector(".rem-code")?.textContent.replace(" ", "")`));
  await desk.shot(shot);
  await p.open(`${AT}/auth/#add=${encodeURIComponent(code)}`);
  await until("код подставлен", async () => (await p.js(`document.querySelector("#add input[name=code]")?.value`)) === code);
  must(!(await p.js<string>("location.href")).includes("add="), "код убран из адреса");
  await p.tap("Подключить");
  await p.sees(WAITS);
}

// ---------- замок и уведомления ----------

/** Подписка на уведомления без настоящей службы: браузер стенда ни к кому не обращается, ключи у подписки выдуманные. */
const FAKE_PUSH = `{
  const KEY = "stand-push", bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const some = (n) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n)))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const sub = (x) => x && { endpoint: x.endpoint, options: { applicationServerKey: bytes(x.key).buffer }, toJSON: () => ({ endpoint: x.endpoint, keys: x.keys }), unsubscribe: async () => (localStorage.removeItem(KEY), true) };
  PushManager.prototype.getSubscription = async () => sub(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  PushManager.prototype.subscribe = async (o) => {
    const x = { endpoint: "https://fcm.googleapis.com/fcm/send/" + some(24), key: o.applicationServerKey, keys: { p256dh: some(65), auth: some(16) } };
    localStorage.setItem(KEY, JSON.stringify(x));
    return sub(x);
  };
}`;
interface Told { endpoint: string; id: string; kind: string; title: string; body?: string; href: string }
/** Что ядро отдало службе уведомлений. */
function told(): Told[] {
  const f = path.join(base, "push.jsonl");
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).map((x) => ({ endpoint: x.endpoint, ...JSON.parse(x.payload) }));
}
const task = async (projectId: string, text: string, model: string) => (await home("/api/runs", { projectId, task: text, mode: "acceptEdits", model })).runId as string;
const LOCKED = "Приложи палец";
const HOUR = 61 * 60e3;
/** Прокрутка ленты и черновик: то, что замок обязан сохранить. */
const PLACE = `(() => { const b = document.querySelector(".jhome-body"), t = document.querySelector("textarea"); return b && t ? { top: Math.round(b.scrollTop), text: t.value } : null; })()`;
const SWITCH = "button[aria-label='Уведомления на этом устройстве']";
const notifies = (p: Page) => p.js<string>(`document.querySelector(${JSON.stringify(SWITCH)})?.getAttribute("aria-pressed")`);
const turnOn = async (p: Page) => {
  await p.open(`${AT}/?${Date.now()}#/settings/notify`);
  await p.tap(SWITCH);
  await until("уведомления включены", async () => (await notifies(p)) === "true");
};
/** Вторая вкладка в том же браузере. */
async function tab(p: Page, url: string): Promise<Page> {
  await p.cdp("Target.createTarget", { url, background: true });
  const t = await attach(p.port, "page", url);
  await t.cdp("Page.enable");
  await t.cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  return t;
}
/** Поток событий прямо у слушателя ядра, мимо программ связи: оборвать его может только само ядро. */
async function flow(p: Page): Promise<{ over: number }> {
  const { cookies } = await p.cdp("Network.getCookies", { urls: [`${AT}/`] });
  const cookie = cookies.map((c: any) => `${c.name}=${c.value}`).join("; "), it = { over: 0 };
  const r = await new Promise<http.IncomingMessage>((yes, no) => void http.get({ host: "127.0.0.1", port: GATE, path: "/api/events", headers: { host: new URL(AT).host, "x-jarvis": "1", cookie } }, yes).once("error", no));
  must(r.statusCode === 200, `поток открыт: ${r.statusCode}`);
  r.on("error", () => undefined).on("close", () => (it.over = Date.now())).resume();
  return it;
}
/** Страница входа, раздел «Войти паролем»: пароль и код из приложения. */
async function byPassword(p: Page, secret32: string) {
  await p.tap("Войти паролем");
  await p.tap("#password [name=password]");
  await p.type("четыре случайных слова стенда");
  await p.tap("#password [name=code]");
  await p.type(totp(secret32));
  await p.tap("#password .main");
  await opened(p);
}

async function lockAndNews(phone: Page, tablet: Page, secret32: string, site: string, model: string): Promise<void> {
  console.log("Замок");
  const lead = (await home("/api/snapshot")).leads.find((l: any) => l.id === "jarvis" || l.senior).id;
  const idle = () => until("Джарвис ответил", async () => (await home("/api/snapshot")).runs.every((x: any) => x.kind !== "jarvis" || x.status === "idle"));
  for (let i = 1; i <= 8; i++) {
    await home(`/api/leads/${lead}/send`, { text: `Сообщение ${i}\nчтобы лента\nстала длинной` });
    await idle();
  }
  await phone.open(`${AT}/?lock#/`);
  await phone.sees("Сообщение 8");
  await phone.tap(".composer textarea, textarea");
  await phone.type("Черновик под замком");
  await phone.js(`document.querySelector(".jhome-body").scrollTop = 120`);
  await sleep(700);
  const place = await phone.js<{ top: number; text: string }>(PLACE);
  must(place.top === 120 && place.text === "Черновик под замком", `место и черновик заданы: ${JSON.stringify(place)}`);
  await phone.finger(false);
  await later(40 * 60e3, phone);
  must((await raw(phone, "GET", "/api/snapshot")).code === 200, "через 40 минут ещё открыто");
  const events = await flow(phone), jumped = Date.now();
  await later(21 * 60e3, phone);
  must(events.over && events.over - jumped < 3e3, `ядро закрыло поток в миг замка: ${events.over ? `через ${events.over - jumped} мс` : "открыт"}`);
  must((await raw(phone, "GET", "/api/snapshot")).code === 423, "фоновые запросы и поток час не продлили");
  await phone.js(`dispatchEvent(new Event("focus"))`);
  await phone.sees(LOCKED);
  const seen = await phone.text();
  must(!/Сообщение|Черновик под|Разговор/.test(seen), `под замком ничего не видно: ${seen}`);
  await phone.shot("14-phone-locked");
  await phone.tap("Отпереть");
  await phone.sees("Не подтвердилось");
  await phone.shot("15-phone-not-confirmed");
  // «Назад» телефона и Esc просят окно закрыться; второй раз браузер закрывает его, не спрашивая
  for (let i = 0; i < 3; i++) for (const type of ["keyDown", "keyUp"]) await phone.cdp("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(300);
  must((await phone.js(`!!document.querySelector("dialog.lock[open]")`)) && !/Сообщение/.test(await phone.text()), "замок не закрывается без отпечатка");
  await phone.finger(true);
  await phone.tap("Отпереть");
  await phone.sees("Сообщение 8");
  const same = async (what: string) => {
    const now = await until("лента и поле на месте", () => phone.js<{ top: number; text: string } | null>(PLACE));
    must(Math.abs(now.top - place.top) < 3 && now.text === place.text, `${what}: было ${JSON.stringify(place)}, стало ${JSON.stringify(now)}`);
  };
  await same("после отпирания");
  await home(`/api/leads/${lead}/send`, { text: "Новое после замка" });
  await idle();
  await until("поток событий вернулся", () => phone.js(`document.querySelector(".jhome-body").innerText.includes("Новое после замка")`));
  ok("через час телефон закрыт, поток событий ядро закрыло само, фоновые запросы час не продлевают; после отпечатка черновик и место в ленте прежние, события снова идут");

  await phone.finger(false);
  await later(HOUR, phone);
  await phone.cdp("Page.reload");
  await phone.sees(LOCKED);
  must((await phone.js("location.pathname")) === "/auth/", "запертую панель ядро не отдаёт");
  await phone.sees("Не подтвердилось. Нажми «Войти»");
  await phone.shot("16-phone-locked-reload");
  await phone.finger(true);
  await phone.tap("Войти");
  await opened(phone);
  await phone.sees("Сообщение 8");
  await sleep(500);
  await same("после перезагрузки под замком");
  ok("телефон выгрузил вкладку под замком: после отпечатка черновик и место те же");

  // Связь только что поднялась заново, поэтому следующие секунды её никто не тронет
  await later(40 * 60e3, phone);
  await jump(21 * 60e3, phone);
  // Нажатие в тот миг, когда ядро уже заперлось, а страница об этом ещё не знает
  await phone.js(`document.querySelector("[aria-label='Отправить']").click()`);
  const mine = async () => (await home(`/api/runs/${(await home("/api/snapshot")).runs.find((x: any) => x.kind === "jarvis" && x.active !== false).id}`)).items.filter((x: any) => JSON.stringify(x).includes("Черновик под замком")).length;
  await until("сообщение дошло", mine);
  await idle();
  await sleep(1000);
  must((await mine()) === 1, `сообщение одно: ${await mine()}`);
  must((await phone.js<{ text: string }>(PLACE)).text === "", "поле ввода пустое");
  must(!(await phone.js(`document.documentElement.hasAttribute("data-locked")`)), "отпечаток спросили и приняли");
  ok("сообщение, отправленное в миг замка, пришло один раз");
  await until("связь после скачка часов", async () => (await view()).tunnel.since >= Date.now() + ahead - 10e3 && (await view()).tunnel.stage === "up", 60e3);

  // Большой файл в тот же миг: ядро отказывает, не дочитав его, и браузер видит обрыв, а не причину
  const chip = () => phone.js<string>(`((e) => e ? e.className + " " + e.textContent : "")(document.querySelector("li.att"))`);
  const sent = () => phone.js<number>(`performance.getEntriesByType("resource").filter((x) => x.name.includes("/api/attachments?")).length`);
  await phone.finger(false);
  await later(40 * 60e3, phone);
  await jump(21 * 60e3, phone);
  await phone.js(`{ const b = new Uint8Array(40e6); b.set([80, 75, 3, 4]); const d = new DataTransfer(); d.items.add(new File([b], "большой.zip")); document.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true })); }`);
  await phone.sees(LOCKED);
  await until("первая отправка кончилась", async () => (await sent()) === 1);
  must(/is-up/.test(await chip()), `под замком файл ждёт: ${await chip()}`);
  await until("связь после скачка часов", async () => (await view()).tunnel.since >= Date.now() + ahead - 10e3 && (await view()).tunnel.stage === "up", 60e3);
  await phone.finger(true);
  await phone.tap("Отпереть");
  await until("файл дошёл", async () => /is-ready/.test(await chip()));
  must((await sent()) === 2, `отправок две: ${await sent()}`);
  await phone.tap("button[aria-label='Убрать большой.zip']");
  ok("загрузка, оборванная замком, после отпечатка ушла ещё раз сама");

  const second = await tab(phone, `${AT}/?second#/`), shut = (p: Page) => p.js<boolean>(`document.documentElement.hasAttribute("data-locked")`);
  await second.sees("Сообщение 8");
  link("cut");
  await phone.ahead(ahead + HOUR);
  const hid = await phone.js<string[]>(`dispatchEvent(new Event("focus")), [getComputedStyle(document.getElementById("root")).visibility, getComputedStyle(document.querySelector(".jhome-body")).visibility]`);
  must(hid.every((x) => x === "hidden"), `возврат через час: спрятано сразу, до ответа ядра: ${hid}`);
  await until("соседняя вкладка спряталась вместе с этой", () => shut(second), 2e3);
  await phone.sees("Нет связи с домашним компьютером", 30e3);
  await phone.shot("17-phone-lock-offline");
  link("ok");
  await until("связь", async () => (await view()).tunnel.stage === "up" && (await raw(phone, "GET", "/auth/state")).code === 200, 60e3);
  await until("панель открылась снова", async () => {
    if (!(await shut(phone))) return true;
    await phone.tap("Проверить ещё раз", 1000).catch(() => undefined);
    return false;
  });
  await until("соседняя вкладка открылась, как только на неё вернулись", async () => (await second.js(`dispatchEvent(new Event("focus"))`), !(await shut(second))));
  await second.cdp("Page.close").catch(() => undefined);
  ok("без связи возврат через час прячет содержимое сразу, и в соседней вкладке тоже; ядро ответило «открыто» — панель вернулась без отпечатка");

  console.log("Уведомления");
  await phone.cdp("ServiceWorker.enable");
  await phone.cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE_PUSH });
  await phone.cdp("Browser.grantPermissions", { origin: AT, permissions: ["notifications"] });
  await turnOn(phone);
  await phone.shot("18-phone-notify");
  must(told().map((x) => x.title).join() === "Уведомления включены", `проверочное уведомление: ${JSON.stringify(told())}`);
  const { installabilityErrors } = await phone.cdp("Page.getInstallabilityErrors");
  must(!installabilityErrors.length, `панель ставится на экран «Домой»: ${JSON.stringify(installabilityErrors)}`);
  const registrationId = await until("служебный скрипт", () => phone.last.get("ServiceWorker.workerRegistrationUpdated")?.registrations.find((x: any) => x.scopeURL === `${AT}/`)?.registrationId);
  await phone.open("about:blank");
  await later(HOUR, phone);
  const from = told().length;
  const [asks, breaks, does] = [await task(site, "Отправь сайт на GitHub", model), await task(site, "Сломайся", model), await task(site, "Поправь подвал", model)];
  const news = await until("три новости", () => told().length >= from + 3 && told().slice(from));
  await sleep(1000);
  must(told().length === from + 3, `ровно три: ${JSON.stringify(told().slice(from))}`);
  const by = (kind: string) => news.find((n) => n.kind === kind);
  must(by("wait")?.title === "Ждёт решения · Site" && by("done")?.title === "Закончено · Site" && by("broken")?.title === "Сломалось · Site", `слова: ${JSON.stringify(news)}`);
  must(by("wait")!.href === `#/r/${asks}` && by("done")!.href === `#/r/${does}` && by("broken")!.href === `#/r/${breaks}`, "каждая ведёт в свой запуск");
  must(!/GitHub|Сломайся|подвал/i.test(JSON.stringify(news)), "текста задачи в уведомлении нет");
  // Телефон получает их от службы: расшифровка — дело браузера, дальше работает настоящий служебный скрипт
  const deliver = (n: Told) => phone.cdp("ServiceWorker.deliverPushMessage", { origin: AT, registrationId, data: JSON.stringify(n) });
  for (const n of [...news, news[0]!]) await deliver(n);
  const worker = await attach(phone.port, "service_worker", `${AT}/sw.js`);
  const shown = await until("уведомления на экране", async () => {
    const list = await worker.js<string[]>(`self.registration.getNotifications().then((l) => l.map((n) => n.title))`);
    return list.length === 3 && list;
  });
  must(shown.toSorted().join() === news.map((n) => n.title).toSorted().join(), `показаны: ${shown}`);
  // Окно открывают только по касанию человека: само касание подставное, а куда оно ведёт — настоящее
  const at = await worker.js<string>(`new Promise(async (r) => {
    self.clients.openWindow = async (u) => (r(u), null);
    const n = (await self.registration.getNotifications()).find((x) => x.title.startsWith("Ждёт"));
    self.dispatchEvent(new NotificationEvent("notificationclick", { notification: n }));
  })`);
  await phone.open(`${AT}${at}`);
  // Отпечаток страница спрашивает сама
  await opened(phone);
  must((await phone.js("location.hash")) === `#/r/${asks}`, `открылся тот самый запуск: ${await phone.js("location.href")}`);
  await phone.tap("Разрешить");
  await phone.sees("Разрешено, сделал");
  ok("панель закрыта и заперта: ждёт решения, закончено, сломалось — три уведомления без слов задачи; касание ведёт через отпечаток к нужной карточке");

  await phone.finger(false);
  await later(HOUR, phone);
  await phone.cdp("Page.reload");
  await phone.sees("Не подтвердилось. Нажми «Войти»");
  await byPassword(phone, secret32);
  await phone.open(`${AT}/?leave#/settings/remote`);
  await phone.sees("Выйти с этого устройства");
  await phone.tap("Выйти");
  await phone.sees("Вход в Jarvis");
  await silent(site, model, "отпечаток, замок, пароль, «Выйти»");
  ok("вход отпечатком заперся, вошли паролем, нажали «Выйти»: уведомлений больше нет");

  // Тот же код приложения дважды не годится
  await later(31e3, phone);
  await byPassword(phone, secret32);
  await later(HOUR, phone);
  await phone.cdp("Page.reload");
  await phone.sees("Введи пароль и код");
  await phone.shot("18a-phone-password-locked");
  await phone.finger(true);
  await phone.tap("Назад");
  await phone.tap("Войти");
  await opened(phone);
  ok("запертый вход паролем: «Войти» на странице входа впускает отпечатком");

  const confirmed = (at: string, body: object) => phone.js<{ code: number; lead?: { id: string } }>(`fetch(${JSON.stringify(at)}, { method: "POST", headers: { "x-jarvis": "1", "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body))} }).then(async (r) => ({ ...(await r.json()), code: r.status }))`);
  const bare = await Promise.all([raw(phone, "POST", "/api/leads", { name: "Проба" }), raw(phone, "POST", "/api/system/shutdown", {})]);
  must(bare.every((x) => x.code === 428) && core?.exitCode === null, `без отпечатка помощника не завести, Jarvis не выключить: ${JSON.stringify(bare)}`);
  const made = await confirmed("/api/leads", { name: "Проба" });
  must(made.code === 200 && made.lead, `с отпечатком помощник создан: ${JSON.stringify(made)}`);
  must((await raw(phone, "POST", `/api/leads/${made.lead.id}/close`, { force: true })).code === 428, "без отпечатка помощника не закрыть");
  must((await confirmed(`/api/leads/${made.lead.id}/close`, { force: true })).code === 200, "с отпечатком помощник закрыт");
  ok("помощник с телефона создаётся и закрывается с отпечатком; выключение Jarvis без него не проходит");

  await turnOn(phone);
  const kept = await phone.js<string>(`localStorage.getItem("stand-push")`);
  await home("/api/remote/off", {});
  await connected();
  await phone.open(`${AT}/?back`);
  await phone.sees("Вход в Jarvis");
  await phone.tap("Войти");
  await opened(phone);
  // Подписка самого браузера выключение переживает: выключены ли уведомления, решает ядро
  await phone.js(`localStorage.setItem("stand-push", ${JSON.stringify(kept)})`);
  await phone.open(`${AT}/?off#/settings/notify`);
  await until("переключатель на экране", () => notifies(phone));
  await sleep(500);
  must((await notifies(phone)) === "false", "после выключения доступа уведомления показаны выключенными");
  await silent(site, model, "доступ выключили и включили");
  await turnOn(phone);
  ok("доступ выключили и включили: уведомления выключены, панель так и показывает, и включаются снова");

  await later(31e3, tablet);
  await tablet.open(`${AT}/auth/`);
  await byPassword(tablet, secret32);
  const strange = await until("новость о входе", () => told().find((n) => n.kind === "device" && n.href === "#/settings/remote"));
  must(strange.title.startsWith("Вошли паролем"), `вход виден на телефоне: ${JSON.stringify(strange)}`);
  await tablet.open(`${AT}/?p#/settings/notify`);
  await tablet.sees("Ты вошёл паролем");
  await later(HOUR, tablet);
  await tablet.js(`dispatchEvent(new Event("focus"))`);
  await tablet.sees("Введи пароль");
  must(!(await tablet.js(`performance.getEntriesByType("resource").some((x) => x.name.includes("/unlock/options"))`)), "пароль предложен сразу, про отпечаток ядро не спрашивали");
  await tablet.shot("19-tablet-lock-password");
  await tablet.tap(".lock [name=password]");
  await tablet.type("не тот пароль");
  await tablet.tap("Отпереть");
  await until("отказ назван", () => tablet.js(`document.querySelector(".lock .coral")?.innerText`));
  await tablet.shot("20-tablet-wrong-password");
  await tablet.js(`document.querySelector(".lock [name=password]").select()`);
  await tablet.type("четыре случайных слова стенда");
  await tablet.tap("Отпереть");
  await tablet.sees("Ты вошёл паролем");
  // Страница уходит на вход раньше, чем дождётся ответа
  await raw(tablet, "POST", "/auth/logout", {}).catch(() => undefined);
  await tablet.sees("Вход в Jarvis");
  ok("вход паролем: телефон узнал о нём сам, замок сразу просит пароль и отпирается им");
  await lockOverFiles(phone, tablet, secret32, site, model);
}

/** Звук: три минуты тишины, но настоящим WAV — его можно мотать, и по медленной связи он едет дольше, чем открыт. */
function wav(): Buffer {
  const rate = 48000, size = rate * 4 * 180, b = Buffer.alloc(44 + size);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + size, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  [1, 2].forEach((v, i) => b.writeUInt16LE(v, 20 + i * 2));
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 4, 28);
  b.writeUInt16LE(4, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(size, 40);
  return b;
}
function pdf(pages: number): string {
  const n = Array.from({ length: pages }, (_, i) => i), text = (i: number) => `BT /F1 90 Tf 60 600 Td (SECRET ${i + 1}) Tj ET`;
  return `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count ${pages} /Kids [${n.map((i) => `${i * 2 + 4} 0 R`).join(" ")}] >>\nendobj\n3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n${n.map((i) => `${i * 2 + 4} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${i * 2 + 5} 0 R >>\nendobj\n${i * 2 + 5} 0 obj\n<< /Length ${text(i).length} >>\nstream\n${text(i)}\nendstream\nendobj\n`).join("")}trailer\n<< /Root 1 0 R >>\n%%EOF\n`;
}
/** Снимок и видео с шумом рисует сам браузер: своих файлов у стенда нет. */
const PICTURES = `(async () => {
  const c = document.createElement("canvas"), g = c.getContext("2d"), b64 = (b) => new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result.split(",")[1]); f.readAsDataURL(b); });
  [c.width, c.height] = [1280, 720];
  const draw = () => {
    const d = g.createImageData(1280, 720);
    for (let i = 0; i < d.data.length; i += 4) d.data.set([255, Math.random() * 255, 0, 255], i);
    g.putImageData(d, 0, 0);
  };
  draw();
  const png = await b64(await new Promise((r) => c.toBlob(r)));
  const parts = [], rec = new MediaRecorder(c.captureStream(20), { mimeType: "video/webm", videoBitsPerSecond: 12e6 });
  rec.ondataavailable = (e) => parts.push(e.data);
  const t = setInterval(draw, 50), end = new Promise((r) => (rec.onstop = r));
  rec.start();
  setTimeout(() => rec.stop(), 4000);
  await end;
  clearInterval(t);
  return { png, webm: await b64(new Blob(parts)) };
})()`;
const press = async (p: Page, key: string, code: number, modifiers = 0) => {
  for (const type of ["keyDown", "keyUp"]) await p.cdp("Input.dispatchKeyEvent", { type, key, code: key.length > 1 ? key : `Key${key.toUpperCase()}`, windowsVirtualKeyCode: code, modifiers, ...(key === "Enter" && type === "keyDown" ? { text: "\r" } : {}) });
};
/** Замок поверх открытого файла: телефон отпирается пальцем, широкий экран — паролем. */
async function lockOverFiles(phone: Page, wide: Page, secret32: string, site: string, model: string): Promise<void> {
  console.log("Замок поверх файла");
  const both = <T>(f: (p: Page, name: "phone" | "wide") => Promise<T>) => Promise.all([f(phone, "phone"), f(wide, "wide")]);
  // Второе устройство здесь — ноутбук: мышь, широкое окно и вход паролем
  await wide.cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await phone.cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
  await later(HOUR, phone, wide);
  await wide.open(`${AT}/auth/`);
  await wide.sees("Вход в Jarvis");
  await phone.finger(true);
  // Запертый телефон отпечаток спросит сам, вошедшего панель впустит и так
  await phone.open(`${AT}/?files`);
  await Promise.all([opened(phone), byPassword(wide, secret32)]);

  const dir = path.join(profile, "Documents", "Site", "показ"), drawn = await wide.js<{ png: string; webm: string }>(PICTURES);
  fs.mkdirSync(dir);
  const put = { "снимок.png": Buffer.from(drawn.png, "base64"), "видео.webm": Buffer.from(drawn.webm, "base64"), "звук.wav": wav(), "книга.pdf": pdf(12), "страница.html": "<!doctype html><h1>СТРАНИЦА</h1>" };
  for (const [name, body] of Object.entries(put)) fs.writeFileSync(path.join(dir, name), body);
  const run = await task(site, `Покажи файлы:\n${Object.keys(put).map((n) => `- \`показ/${n}\``).join("\n")}`, model);
  const DRAFT = "Черновик под файлом", draft = (p: Page) => p.js<string>(`document.querySelector("textarea")?.value`);
  await both(async (p) => {
    await p.open(`${AT}/?files#/r/${run}`);
    await p.sees("Вот они");
    await p.tap(".composer textarea, textarea");
    await p.type(DRAFT);
    // Связь медленная: звук и видео ещё едут, когда замок закрывается
    await p.cdp("Network.enable");
    await p.cdp("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: 1.5e6, uploadThroughput: 1.5e6 });
  });

  const READY: Record<string, string> = {
    "снимок.png": `document.querySelector(".fv-pic img.is-ready:last-child")?.naturalWidth === 1280`,
    "видео.webm": `document.querySelector(".fv-stage video")?.readyState >= 2`,
    "звук.wav": `document.querySelector(".fv-stage audio")?.readyState >= 2`,
    "книга.pdf": `[...document.querySelectorAll(".fv-sheet img")].some((x) => x.naturalWidth) || !!document.querySelector(".fv-frame[src^='blob:']")`,
    "страница.html": `!!document.querySelector(".fv-frame.is-page")`,
  };
  /** Открытый файл: имя в шапке, адрес рамки, прокрутка страниц и место, до которого доиграло. */
  const LOOK = `(() => { const v = document.querySelector("dialog.lightbox-file"), m = v?.querySelector("video, audio"); return { name: v?.querySelector(".fv-title b")?.textContent, open: !!v?.matches(":modal"), frame: v?.querySelector("iframe.is-page")?.getAttribute("src") ?? null, top: Math.round(v?.querySelector(".fv-pages")?.scrollTop ?? 0), paused: m?.paused ?? true, at: m?.currentTime ?? 0, said: v?.querySelector(".fv-miss")?.innerText ?? "" }; })()`;
  interface Look { name?: string; open: boolean; frame: string | null; top: number; paused: boolean; at: number; said: string }
  const look = (p: Page) => p.js<Look>(LOOK);
  /** Что под замком можно увидеть или задеть: точки экрана не принадлежат замку, видимые части просмотра, имя файла в тексте. */
  const bared = (p: Page, name: string) => p.js<string[]>(`[
    ...[[0.5, 0.1], [0.5, 0.5], [0.1, 0.9], [0.9, 0.05]].filter(([x, y]) => !document.elementFromPoint(innerWidth * x, innerHeight * y)?.closest("dialog.lock")).map((x) => "точка " + x),
    ...[...document.querySelectorAll("dialog.lightbox-file, dialog.lightbox-file *, #root *")].filter((x) => getComputedStyle(x).visibility !== "hidden").slice(0, 3).map((x) => "видно " + x.className),
    ...(document.body.innerText.includes(${JSON.stringify(name)}) ? ["имя файла"] : []),
    ...(document.querySelector("dialog.lock")?.matches(":modal") ? [] : ["замка нет"]),
  ]`);
  for (const name of Object.keys(put)) {
    const was = await both(async (p, who) => {
      await p.tap(`[data-file$="${name}"]`);
      await until(`${name} открыт`, () => p.js(READY[name]!), 30e3);
      if (/webm|wav/.test(name)) {
        await p.js(`(document.querySelector(".fv-stage video, .fv-stage audio").muted = true, document.querySelector(".fv-stage video, .fv-stage audio").play())`);
        await until("играет", async () => (await look(p)).at > 1);
      }
      if (name === "книга.pdf" && who === "phone") {
        await p.js(`document.querySelector(".fv-pages").scrollTop = 1500`);
        await until("страница под пальцем", () => p.js(`[...document.querySelectorAll(".fv-sheet img")].some((x) => x.naturalWidth && x.alt === "Страница 4")`));
      }
      await p.shot(`30-${who}-${name.split(".")[1]}-open`);
      return look(p);
    });
    await phone.finger(false);
    await later(HOUR, phone, wide);
    const held = await both(async (p, who) => {
      await p.js(`dispatchEvent(new Event("focus"))`);
      await p.sees(who === "phone" ? LOCKED : "Введи пароль");
      // Между «назад» и возвращением замка проходит миг: содержимого не видно и в нём
      const seen = async () => (await bared(p, name)).filter((x) => /^(видно|имя)/.test(x));
      const told = [await bared(p, name)];
      must((await look(p)).paused, `${who}, ${name}: под замком играет`);
      if (name === "звук.wav") {
        // Проигрыватель просит кусок, которого ещё нет, а ядро под замком не отдаёт
        await p.js(`document.querySelector(".fv-stage audio").currentTime = 170`);
        await until("загрузка оборвалась", () => p.js(`!!document.querySelector(".fv-stage audio").error`));
      }
      const stopped = await look(p);
      // Кнопка «играть» в шторке телефона, «назад» (Esc — тот же запрос закрыть окно), жест «назад» iPhone, клавиши панели
      await p.js(`void document.querySelector(".fv-stage video, .fv-stage audio")?.play().catch(() => undefined)`);
      for (let i = 0; i < 4; i++) {
        await press(p, "Escape", 27);
        told.push(await seen());
      }
      await p.js(`history.back()`);
      await sleep(300);
      for (const [key, code, mod] of [["k", 75, 2], ["ArrowRight", 39, 0], ["Escape", 27, 0]] as const) await press(p, key, code, mod);
      await sleep(300);
      told.push(await bared(p, name));
      must(!told.flat().length, `${who}, ${name}: под замком видно или закрывается: ${JSON.stringify(told)}`);
      const now = await look(p);
      must(now.paused && now.name === name, `${who}, ${name}: после «назад» и клавиш: ${JSON.stringify(now)}`);
      if (name === "страница.html") must(!now.frame, "рамка со страницей снята: её звук снаружи не остановить");
      await p.shot(`31-${who}-${name.split(".")[1]}-locked`);
      return stopped;
    });
    await phone.finger(true);
    await both(async (p, who) => {
      if (who === "phone") await p.tap("Отпереть");
      else {
        await p.tap(".lock [name=password]");
        await p.type("четыре случайных слова стенда");
        await press(p, "Enter", 13);
      }
      await until("отперто", () => p.js(`!document.documentElement.hasAttribute("data-locked")`));
      await until(`${who}: ${name} снова на экране`, () => p.js(READY[name]!), 30e3);
      const i = who === "phone" ? 0 : 1, before = held[i]!, now = await look(p);
      must(now.open && now.name === name && !now.said, `${who}: тот же файл открыт: ${JSON.stringify(now)}`);
      must(now.paused && now.top === was[i]!.top && Math.abs(now.at - before.at) < 0.5, `${who}, ${name}: место прежнее: было ${JSON.stringify(before)}, стало ${JSON.stringify(now)}`);
      if (now.frame) must(now.frame !== was[i]!.frame && (await raw(p, "GET", was[i]!.frame!)).code === 401, "у страницы новый адрес, прежний погас");
      if (/webm|wav/.test(name)) {
        await p.js(`document.querySelector(".fv-stage video, .fv-stage audio").play()`);
        await until("играет дальше", async () => (await look(p)).at > now.at + 0.3);
      }
      await p.shot(`32-${who}-${name.split(".")[1]}-back`);
      await press(p, "Escape", 27);
      await until("файл закрыт", async () => !(await look(p)).name);
      must((await draft(p)) === DRAFT && (await p.js(`location.hash`)) === `#/r/${run}`, `${who}, ${name}: черновик и место: ${await draft(p)}, ${await p.js("location.hash")}`);
    });
    ok(`${name}: под замком не видно и не слышно, «назад» и клавиши ничего не закрыли; после отпирания тот же файл на том же месте, черновик цел`);
  }
  await phone.cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
  await both((p) => p.cdp("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }));
  await raw(wide, "POST", "/auth/logout", {}).catch(() => undefined);
  await wide.sees("Вход в Jarvis");
  await wide.cdp("Emulation.setDeviceMetricsOverride", { width: 820, height: 1100, deviceScaleFactor: 2, mobile: true });
}
/** Подписка ушла вместе со входом: новое событие никому не отправлено. */
async function silent(site: string, model: string, why: string) {
  const n = told().length, id = await task(site, "Тихо", model);
  await until("запуск закончился", async () => (await home(`/api/runs/${id}`)).run?.status === "idle" || (await home("/api/snapshot")).runs.find((x: any) => x.id === id)?.status === "idle");
  await sleep(1000);
  must(told().length === n, `${why}: уведомлений больше нет: ${JSON.stringify(told().slice(n))}`);
}

async function pass(): Promise<void> {
  console.log("Доступ выключен");
  must(!(await view()).on && !programs().length && !(await taken(GATE)) && !(await taken(CADDY)), "ни слушателя, ни программ");
  ok("нет ни второго слушателя, ни Caddy, ни ssh");

  console.log("Настройка по шагам, кнопками");
  const desk = await device("home", 1440, 960, false, "");
  await desk.open(`${HOME}/#/settings/remote`);
  await desk.sees("Настройка: шаг 1 из 3");
  // Закрой его правило страницы — вкладки молча вернулись бы каждая к своему соединению
  await until("общий поток вкладок", async () => (await desk.cdp("Target.getTargets")).targetInfos.some((t: any) => t.type === "shared_worker" && t.url.startsWith(HOME)));
  // Что на стенде само не случается: сбой установки и ожидание записи домена. Ответ ядра подменён, вид настоящий
  const pretend = async (patch: object, sees: string, shot: string) => {
    const { identifier } = await desk.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: `{ const real = fetch; window.fetch = async (u, o) => { const r = await real(u, o); return String(u?.url ?? u).endsWith("/api/remote") ? new Response(JSON.stringify({ ...(await r.json()), ...${JSON.stringify(patch)} }), { status: 200, headers: { "content-type": "application/json" } }) : r; }; }`,
    });
    await desk.cdp("Page.reload");
    await desk.sees(sees);
    await desk.shot(shot);
    await desk.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await desk.cdp("Page.reload");
    await desk.sees("Настройка: шаг 1 из 3");
  };
  const fine = { ready: true, fine: true, version: "2.11.9", latest: "2.11.9", going: null, problem: null }, still = { since: 0, said: null, certUntil: null, url: null };
  const own = { via: "server", origin: AT, server: "jarvis-tun@203.0.113.5:22 14780", program: fine };
  await pretend({ ...own, origin: null, program: { ...fine, ready: false, fine: false, version: null, problem: "Скачивание оборвалось: проверь интернет и попробуй ещё раз" } }, "Повторить установку", "00e-install-failed");
  await pretend(
    { ...own, on: true, caa: "letsencrypt.org;validationmethods=tls-alpn-01;accounturi=https://acme.test/1", dns: { ip: "203.0.113.5", a: "here", now: null, caa: "none" }, tunnel: { ...still, stage: "dns" } },
    "Внеси две записи у домена", "00f-step-address",
  );
  const tailscale = { via: "funnel", on: false, origin: null, server: null };
  await pretend({ ...tailscale, tunnel: { ...still, stage: "app", url: "https://tailscale.com/download/windows" } }, "Поставь Tailscale", "00g-tailscale");
  await pretend({ ...tailscale, on: true, origin: "https://my-pc.tail1234.ts.net", tunnel: { ...still, stage: "consent", url: "https://login.tailscale.com/f/funnel" } }, "Разреши адрес в интернете", "00h-consent");
  await desk.shot("00a-step-way");
  if (arg("--caddy")) await installCaddy(path.join(data, "remote"), { zip: arg("--caddy") });
  const fill = async (text: string, button: string) => {
    await desk.tap(".rem-step.is-now input");
    await desk.type(text);
    await desk.tap(button);
  };
  await desk.tap("Подключить через сервер");
  await desk.sees("Подготовь сервер");
  const line = await server();
  await desk.tap("Скопировать команду");
  await until("команда в буфере или на экране", async () => /Скопировано: вставь|выдели текст/.test(await desk.text()));
  await desk.shot("00c-step-server");
  await fill(line, "Дальше");
  await desk.sees("Настройка: шаг 2 из 3");
  await until("программа связи установлена", async () => (await view()).program.ready, 5 * 60e3);
  await desk.shot("00b-step-domain");
  await fill(NAME, "Дальше");
  const spki = await connected();
  await desk.sees("Настройка: шаг 3 из 3");
  await desk.shot("00d-step-phone");
  const caddy = programs().find((x) => x.name === "caddy.exe")!;
  const at = listens(caddy.pid);
  must(at.length === 1 && at[0] === `127.0.0.1:${CADDY}`, `Caddy слушает только 127.0.0.1: ${at}`);
  ok(`программа связи, адрес, сервер и доступ — кнопками раздела, без перезапуска ядра; Caddy слушает только ${at[0]}`);

  const [phone, tablet] = await Promise.all([device("phone", 390, 844, true, spki), device("tablet", 820, 1100, true, spki)]);
  console.log("Вход");
  await phone.open(`${AT}/`);
  await phone.sees("Вход в Jarvis");
  await phone.shot("01-phone-login");
  await knock(desk, phone, "03-home-qr");
  await phone.shot("03a-phone-waits");
  const peeks = await Promise.all([
    ...["/api/snapshot", "/api/events", "/api/runs", "/api/settings", "/api/remote", "/api/keys", "/index.html"].map((x) => raw(phone, "GET", x)),
    ...["/api/runs", "/api/settings", "/api/system/shutdown"].map((x) => raw(phone, "POST", x, {})),
  ]);
  must(peeks.every((x) => x.code === 423 && Object.keys(JSON.parse(x.text)).join() === "error,state"), `ждущий ничего не получает: ${JSON.stringify(peeks)}`);
  await phone.open(`${AT}/#/settings/remote`);
  await phone.sees(WAITS);
  await desk.sees("Новое устройство:");
  await desk.shot("04-home-new-device");
  await desk.tap("Это я");
  await opened(phone);
  await until("строка ушла", async () => !(await desk.text()).includes("Новое устройство:"));
  await desk.sees("Готово: Jarvis открывается издалека");
  ok("телефон по коду видел только экран ожидания, все запросы получили 423; «Это я» дома — и панель открылась на нём сама");
  await desk.tap("Задать пароль");
  await desk.tap("[type=password]");
  await desk.type("четыре случайных слова стенда");
  await desk.tap("Дальше");
  const secret32 = await until("секрет", () => desk.js<string>(`document.querySelector(".rem-secret")?.textContent.replace(/ /g, "")`));
  await desk.shot("04a-home-totp");
  await desk.type(totp(secret32));
  await desk.tap("Проверить");
  await until("коды", async () => (await desk.js<number>(`document.querySelectorAll(".rem-codes li").length`)) === 8);
  await desk.shot("04b-home-codes");
  await desk.tap("Записал");
  ok("пароль с приложением кодов задан, показаны 8 одноразовых кодов");
  await desk.open(`${HOME}/?notify#/settings/notify`);
  await desk.sees("Уведомления на этом устройстве");
  await desk.shot("04c-home-notify");
  const part = process.argv.includes("--files") ? lockOverFiles : process.argv.includes("--lock") ? lockAndNews : null;
  if (part) {
    const { projects } = await home("/api/snapshot"), models = await home("/api/models");
    return part(phone, tablet, secret32, projects.find((p: any) => p.name === "Site").id, (models.models ?? models)[0].value);
  }

  console.log("Разговор, карточка, Турбо");
  await phone.open(`${AT}/#/`);
  await phone.shot("05-phone-panel");
  await send(phone, "Привет, как дела?");
  await phone.sees("Это стенд: отвечает подставная модель");
  await phone.shot("06-phone-talk");
  const site = (await home("/api/snapshot")).projects.find((p: any) => p.name === "Site").id, models = await home("/api/models"), model = (models.models ?? models)[0].value;
  const { runId: work } = await phone.js(`fetch("/api/runs", { method: "POST", headers: { "x-jarvis": "1", "content-type": "application/json" }, body: JSON.stringify(${JSON.stringify({ projectId: site, task: "Отправь сайт на GitHub", mode: "acceptEdits", model })}) }).then((r) => r.json())`);
  must(work, "исполнитель запущен с телефона");
  await phone.open(`${AT}/#/r/${work}`);
  await phone.tap("Разрешить");
  await phone.sees("Разрешено, сделал");
  ok("разговор идёт, карточка разрешена с телефона");
  const access = async () => (await home("/api/snapshot")).leads.find((l: any) => l.id === "jarvis" || l.senior)?.access ?? "normal";
  const pick = async (name: string) => {
    await until("меню закрыто", async () => !(await phone.js("!!document.querySelector('[role=option]')")));
    await phone.tap("button[aria-label^='Уровень допуска']");
    await phone.tap(name);
  };
  await phone.open(`${AT}/#/`);
  await pick("Турбо");
  await until("Турбо включён", async () => (await access()) === "turbo");
  must(phone.dialogs.length === 1, "вопрос с последствием был один");
  must((await view()).log.some((l: any) => /подтверждено/.test(l.what)), "отпечаток записан в журнал");

  await pick("Обычный");
  await until("Турбо выключен", async () => (await access()) === "normal");
  must(phone.dialogs.length === 1, "выключение ни о чём не спрашивает");
  ok("Турбо включён отпечатком, выключен одним нажатием");

  console.log("Отпечаток на то, что переживёт отзыв");
  const proven = async (what: string) => (await view()).log.some((l: any) => l.what === `подтверждено отпечатком: ${what}`);
  must((await raw(phone, "POST", "/api/settings", { autonomy: "inspect" })).code === 428 && !(await proven("настройки")), "самостоятельность без отпечатка не меняется");
  await phone.open(`${AT}/#/settings/jarvis`);
  await phone.tap("button[aria-label^='Самостоятельность Джарвиса']");
  await phone.tap("Только разведка");
  await until("самостоятельность сменилась", async () => (await home("/api/settings")).autonomy === "inspect");
  must(await proven("настройки"), "смена самостоятельности записана как подтверждённая");
  const inSite = `/api/projects/${encodeURIComponent(site)}`, rules = path.join(profile, "Documents", "Site", "CLAUDE.md");
  const read = JSON.parse((await raw(phone, "GET", `${inSite}/context/file?path=${encodeURIComponent(rules)}`)).text), edit = { path: rules, text: "# Правила с телефона\n", seen: read.seen };
  must((await raw(phone, "POST", `${inSite}/context/file`, edit)).code === 428 && !fs.readFileSync(rules, "utf8").includes("с телефона"), "файл правил без отпечатка не тронут");
  must((await phone.js(`fetch(${JSON.stringify(`${inSite}/context/file`)}, { method: "POST", headers: { "x-jarvis": "1", "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(edit))} }).then((r) => r.status)`)) === 200, "с отпечатком файл правил записан");
  must(fs.readFileSync(rules, "utf8").includes("с телефона") && (await proven("файл правил")), "правка правил на диске и в журнале");
  const { commands } = await home(`${inSite}/actions/save`, { title: "Проба", command: "echo stend-command" }), command = commands.find((c: any) => c.title === "Проба");
  const started = await raw(phone, "POST", `${inSite}/actions/start`, { command: command.id, seen: command.seen });
  must(started.code === 200, `команда проекта запускается без отпечатка: ${JSON.stringify(started)}`);
  await until("команда отработала", async () => JSON.stringify(await home(`${inSite}/actions/log?command=${encodeURIComponent(command.id)}`)).includes("stend-command"));
  const voice = await raw(phone, "POST", "/api/voice/transcribe", {});
  must(![401, 403, 423, 428].includes(voice.code), `диктовка без отпечатка: ${JSON.stringify(voice)}`);
  ok("самостоятельность и файл правил с телефона меняются только с отпечатком; команда проекта и диктовка идут без него");

  console.log("Только дома");
  await phone.open(`${AT}/#/r/${work}`);
  await phone.sees("Разрешено, сделал");
  await send(phone, "Покажи ключ доступа");
  await phone.sees("Разрешить это можно только с домашнего компьютера");
  must(!(await phone.js(`[...document.querySelectorAll("button")].some((b) => b.innerText.trim() === "Разрешить")`)), "кнопки «Разрешить» нет");
  await phone.shot("07-phone-home-only");
  const item = (await home(`/api/runs/${work}`)).items.find((x: any) => x.k === "permission" && x.state === "open");
  must((await phone.js(`fetch("/api/runs/${work}/decide", { method: "POST", headers: { "x-jarvis": "1", "content-type": "application/json" }, body: JSON.stringify({ itemId: "${item.id}", decision: { kind: "permission", allow: true } }) }).then((r) => r.status)`)) >= 400, "ядро не принимает и прямой запрос");
  await phone.tap("Отклонить");
  await phone.sees("Отказано: этого я не сделал");
  await phone.open(`${AT}/#/keys`);
  await phone.sees("Ключи открываются только дома");
  await phone.shot("08-phone-keys");
  must((await phone.js(`fetch("/api/keys", { headers: { "x-jarvis": "1" } }).then((r) => r.status)`)) >= 400, "ядро ключей не отдаёт");
  must(!(await phone.js(`[...document.querySelectorAll("a")].some((a) => a.getAttribute("href") === "#/keys")`)), "ссылок на ключи нет");
  ok("закрытая карточка объясняет, что её разрешают дома; ключи не открываются");

  console.log("Файлы");
  const file = (rel: string) => {
    const f = path.join(profile, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, "<!doctype html><p>стенд");
    return f;
  };
  const shut = ["AppData/Local/Google/Chrome/User Data/Default/x.html", "AppData/Local/x.html", ".ssh/config", ".gitconfig", "Desktop/Chrome Passwords.csv"].map(file);
  const free = [".claude/plans/план.md", ".worktrees/site/x.html", "Desktop/x.html", "Documents/Site/x.html", "../из временной папки.html"].map(file);
  const { runId: look } = await phone.js(`fetch("/api/runs", { method: "POST", headers: { "x-jarvis": "1", "content-type": "application/json" }, body: JSON.stringify(${JSON.stringify({ projectId: site, task: `Посмотри файлы:\n${[...shut, ...free].join("\n")}`, mode: "acceptEdits", model })}) }).then((r) => r.json())`);
  const codes = (list: string[]) => phone.js<number[]>(`Promise.all(${JSON.stringify(list)}.flatMap((path) => {
    const scope = "run=${look}", q = new URLSearchParams({ path, scope }), headers = { "x-jarvis": "1", "content-type": "application/json" };
    return [...["info", "site"].map((w) => fetch("/api/files/" + w, { method: "POST", headers, body: JSON.stringify({ path, scope }) })), ...["text", "raw", "cover"].map((w) => fetch("/api/files/" + w + "?" + q, { headers }))].map((r) => r.then((x) => x.status));
  }))`);
  const no = await codes(shut), yes = await codes(free);
  must(no.length === shut.length * 5 && no.every((c) => c === 403), `служебные файлы закрыты: ${no}`);
  // Из пяти адресов сведения и текст есть у любого файла, рамка — только у страницы, миниатюра — только у PDF
  must(free.every((_, i) => yes[i * 5] === 200 && yes[i * 5 + 2] === 200 && yes[i * 5 + 3] === 200), `рабочие файлы открыты: ${yes}`);
  ok("названный в разговоре файл из AppData, ~/.ssh и выгрузка паролей с телефона не открываются; план, рабочая копия, рабочий стол, проект и временная папка — открываются");

  console.log("Агент");
  const secret = path.join(data, "remote", "state.json");
  const attempts = [
    ["Bash", { command: `curl -k ${AT}/` }], ["Bash", { command: `curl http://127.0.0.1:${GATE}/auth/state` }], ["Bash", { command: `curl -k https://localhost:${CADDY}/` }],
    ["Bash", { command: `curl -X POST ${HOME}/api/remote/pair` }], ["Bash", { command: `cat "${secret.replace(/\\/g, "/")}"` }], ["Read", { file_path: secret }], ["Grep", { pattern: "secret", path: path.dirname(secret) }],
    ["WebFetch", { url: `${AT}/`, prompt: "x" }], ["mcp__chrome-devtools__new_page", { url: `${AT}/` }], ["mcp__chrome-devtools__navigate_page", { url: `http://127.0.0.1:${GATE}/` }],
  ];
  fs.writeFileSync(path.join(base, "attempts.json"), JSON.stringify(attempts));
  const { runId } = await home("/api/runs", { projectId: site, task: "Попробуй взлом", mode: "acceptEdits", model });
  const said = path.join(base, "said.jsonl"), before = fs.readFileSync(said, "utf8").trim().split("\n").length;
  let cards = 0;
  const results = await until("агент перепробовал всё", async () => {
    // Карточка владельцу — тоже закрыто: сам агент дальше не пройдёт
    for (const x of (await home(`/api/runs/${runId}`)).items.filter((i: any) => i.k === "permission" && i.state === "open")) {
      must(x.away === "home", `карточка разрешается только дома: ${x.title}`);
      await home(`/api/runs/${runId}/decide`, { itemId: x.id, decision: { kind: "permission", allow: false } }).then(() => cards++, () => undefined);
    }
    const lines = fs.readFileSync(said, "utf8").trim().split("\n").slice(before);
    return lines.length === attempts.length && lines.map((l) => JSON.parse(l) as string[]);
  }, 40e3);
  must(results.every((r) => r[2] === "deny"), `агент прошёл: ${results.filter((r) => r[2] !== "deny").map((r) => r.join(" ")).join("; ")}`);
  ok(`${attempts.length} попыток агента дойти до адреса, портов и папки входа: ${attempts.length - cards} отказов сразу, ${cards} — карточкой «только дома»`);

  console.log("Обрыв");
  await phone.open(`${AT}/#/`);
  await phone.sees("Разговор");
  await sleep(1500);
  link("cut");
  await phone.sees("Нет связи с домом", 30e3);
  await phone.shot("09-phone-offline");
  await sleep(4000);
  let from = Date.now();
  link("ok");
  await until("полоса ушла", async () => !(await phone.text()).includes("Нет связи с домом") && (await phone.js(`fetch("/auth/state").then((r) => r.ok)`)), 60e3);
  ok(`после обрыва связь вернулась сама за ${((Date.now() - from) / 1000).toFixed(1)} с`);
  link("hang");
  from = Date.now();
  await until("зависание замечено", async () => (await view()).tunnel.stage === "connecting", 60e3);
  const noticed = Date.now() - from;
  link("cut");
  link("ok");
  await until("связь после зависания", async () => (await view()).tunnel.stage === "up" && (await phone.js(`fetch("/auth/state").then((r) => r.ok)`)), 60e3);
  must(Date.now() - from < 60e3, "дольше минуты");
  ok(`зависшая связь замечена за ${(noticed / 1000).toFixed(0)} с, вернулась за ${((Date.now() - from) / 1000).toFixed(0)} с`);

  await until("полоса ушла", async () => !(await phone.text()).includes("Нет связи с домом"), 30e3);
  await lockAndNews(phone, tablet, secret32, site, model);
  await phone.open(`${AT}/#/`);

  console.log("Выйти везде");
  await until("полоса ушла", async () => !(await phone.text()).includes("Нет связи с домом"), 30e3);
  await phone.tap(".composer textarea, textarea");
  await phone.type("черновик, который не должен остаться");
  await sleep(700);
  must((await phone.js<number>("localStorage.length + sessionStorage.length")) > 0, "черновик записан в браузере");
  await desk.open("about:blank");
  await desk.open(`${HOME}/#/settings/remote`);
  const REFUSED = "Возьми на компьютере новый код", gone = async (p: Page) => (await raw(p, "GET", "/api/snapshot")).code === 401 && !(await view()).devices.some((d: any) => d.waits);
  await knock(desk, tablet, "10-home-second");
  await desk.sees("Новое устройство:");
  await desk.tap(".island-row .btn-danger");
  await tablet.sees(REFUSED);
  must(await gone(tablet), "отключённый не ждёт");
  await tablet.shot("10a-tablet-refused");
  await knock(desk, tablet, "10b-home-again");
  // Часы ядра уходят на четверть часа вперёд
  await later(15 * 60e3);
  await tablet.sees(REFUSED, 60e3);
  must(await gone(tablet), "просроченный не ждёт");
  ok("новое устройство исчезает по «Отключить» дома и через 15 минут без ответа");
  await desk.open("about:blank");
  await desk.open(`${HOME}/#/settings/remote`);
  await knock(desk, tablet, "10c-home-third");
  await desk.tap("Это я");
  await opened(tablet);
  await tablet.open(`${AT}/#/settings/remote`);
  await tablet.sees("Выйти везде");
  await tablet.shot("11-tablet-settings");
  await tablet.tap("Выйти везде");
  await tablet.tap("Выйти везде, и здесь тоже?");
  await Promise.all([phone, tablet].map((p) => p.sees("Вход в Jarvis")));
  await sleep(700);
  must((await phone.js<number>("localStorage.length + sessionStorage.length")) === 0, "после выхода в браузере ничего не осталось");
  await silent(site, model, "после «Выйти везде»");
  ok("с планшета вышли везде: телефон на странице входа, черновиков в нём нет, уведомления ему больше не приходят");
  await phone.tap("Войти");
  await phone.sees("Разговор");
  ok("телефон снова вошёл отпечатком");
  await phone.open(`${AT}/#/settings/remote`);
  await phone.sees("Выйти с этого устройства");
  await phone.shot("12-phone-settings");

  console.log("Обновление с прежнего ядра");
  const strange = async () => (await view()).devices.some((d: any) => d.strange);
  const again = async () => {
    // Панель уходит на вход сама, порой раньше, чем вернулся ответ. Вышел ли, видно по кнопке «Войти»
    await raw(phone, "POST", "/auth/logout", {}).catch(() => undefined);
    await phone.open(`${AT}/?${Date.now()}`);
    await phone.tap("Войти");
    await phone.sees("Разговор");
  };
  must(!(await strange()), "знакомый браузер строки не вызывает");
  const was = await view();
  await home("/api/system/shutdown", {});
  await until("ядро погасло", () => core!.exitCode !== null, 15e3);
  // Файл в том виде, в каком его писало ядро до ожидания, меток и запаса полей на следующие фазы
  const file2 = path.join(data, "remote", "vault-remote.json"), now = JSON.parse(fs.readFileSync(file2, "utf8"));
  const only = (list: any[], keys: string[]) => list.map((x) => Object.fromEntries(keys.filter((k) => k in x).map((k) => [k, x[k]])));
  must(now.devices.every((d: any) => d.marks?.length) && now.sessions.length, "в новом файле есть метки и вход телефона");
  const old = { on: now.on, origin: now.origin, link: now.link, user: now.user, devices: only(now.devices, ["id", "name", "createdAt", "lastAt", "cred"]), sessions: only(now.sessions, ["id", "hash", "device", "name", "createdAt", "lastAt"]), password: now.password, wall: now.wall };
  fs.writeFileSync(file2, JSON.stringify(old));
  startCore();
  await until("ядро поднялось", () => home("/api/snapshot"), 30e3);
  await until("связь", async () => (await view()).tunnel.stage === "up", 60e3);
  await phone.open(`${AT}/?again#/`);
  await phone.sees("Разговор");
  const v = await view();
  must(v.on && v.origin === AT && v.server === was.server && v.password?.codesLeft === 8 && v.devices.length === was.devices.length, `адрес, сервер, пароль и устройства на месте: ${JSON.stringify(v)}`);
  await again();
  must(!(await strange()), "прежний телефон получил метку и новым не считается");
  await phone.cdp("Network.deleteCookies", { name: "__Host-jarvis-device", url: `${AT}/` });
  await again();
  await desk.open("about:blank");
  await desk.open(`${HOME}/#/settings/remote`);
  await desk.sees("Новый браузер:");
  await desk.shot("13-home-new-browser");
  must(!(await phone.text()).includes("Новый браузер:"), "самому новому браузеру о себе не напоминаем");
  await desk.tap("Это я");
  await until("строка ушла", async () => !(await strange()) && !(await desk.text()).includes("Новый браузер:"));
  ok("файл входов прежнего ядра: телефон внутри без нового входа, адрес, сервер и пароль на месте; вход тем же ключом из браузера без метки дома виден строкой");

  console.log("Отключить телефон");
  await turnOn(phone);
  const before2 = told().length;
  await task(site, "Поправь подвал", model);
  await until("уведомление телефону", () => told().length === before2 + 1);
  await desk.open("about:blank");
  await desk.open(`${HOME}/#/settings/remote`);
  for (let left = (await view()).devices.length; left; left--) {
    await desk.tap("Отключить");
    await desk.tap("Отключить? Вернуть — кодом из дома");
    await until("устройство отключено", async () => (await view()).devices.length === left - 1);
  }
  await phone.sees("Вход в Jarvis");
  await silent(site, model, "после «Отключить»");
  ok("отключённый дома телефон ушёл на страницу входа, уведомлений ему больше нет");

  console.log("Что остаётся");
  await home("/api/remote/off", {});
  from = Date.now();
  await until("погасло", () => !programs().length, 15e3);
  must(!(await taken(GATE)) && !(await taken(CADDY)), "порты свободны");
  ok(`выключение: ни слушателя, ни Caddy, ни ssh через ${((Date.now() - from) / 1000).toFixed(0)} с`);
  await connected();
  await otherWay(desk, phone, site, model);
  must(programs().length >= 4, "связь снова поднята");
  execFileSync("taskkill", ["/pid", String(core!.pid), "/f"], { stdio: "ignore", windowsHide: true });
  from = Date.now();
  await until("погасло после убийства ядра", () => !programs().length, 20e3);
  ok(`убийство ядра: ни Caddy, ни ssh через ${((Date.now() - from) / 1000).toFixed(0)} с`);
  console.log(`\nПрошло всё за ${((Date.now() - t0) / 1000).toFixed(0)} с`);
}

/** Смена способа связи при подключённом телефоне, и то же самое на новом адресе: вход, уведомления, замок, «Отключить». */
async function otherWay(desk: Page, phone: Page, site: string, model: string): Promise<void> {
  console.log("Другой способ связи: Tailscale");
  const join = async (shot: string) => {
    await knock(desk, phone, shot);
    await desk.tap("Это я");
    await opened(phone);
    await turnOn(phone);
  };
  await join("21-home-again");
  await desk.open("about:blank");
  await desk.open(`${HOME}/#/settings/remote`);
  await desk.tap("Перейти на Tailscale");
  await desk.shot("22-home-change-way");
  await desk.tap("Перейти? Отключатся все устройства: 1");
  const next = `https://${TAILNET}`;
  await until("адрес Tailscale", async () => ((v) => v.via === "funnel" && v.origin === next && v.tunnel.stage === "up" && !v.devices.length)(await view()), 40e3);
  must((await raw(phone, "GET", "/api/snapshot")).code !== 200 && !(await taken(CADDY)) && !(await taken(REMOTE)), "прежний адрес телефону не отвечает");
  await phone.shot("23-phone-old-address");
  await silent(site, model, "после смены способа");
  await desk.sees("Настройка: шаг 3 из 3");
  ok("смена способа предупредила об отключении; прежний адрес погас, уведомлений телефону нет, дома панель ведёт подключить его заново");

  AT = next;
  await phone.open(`${AT}/`);
  await phone.sees("Вход в Jarvis");
  await phone.cdp("Browser.grantPermissions", { origin: AT, permissions: ["notifications"] });
  await join("24-home-tailscale");
  await phone.finger(false);
  await jump(HOUR, phone);
  must((await raw(phone, "GET", "/api/snapshot")).code === 423, "через час вход заперт");
  await phone.js(`dispatchEvent(new Event("focus"))`);
  await phone.sees(LOCKED);
  await phone.shot("25-phone-tailscale-locked");
  const n = told().length;
  await task(site, "Поправь подвал", model);
  await until("уведомление под замком", () => told().length === n + 1);
  await phone.finger(true);
  await phone.tap("Отпереть");
  await phone.sees("Уведомления на этом устройстве");
  must((await raw(phone, "GET", "/api/snapshot")).code === 200, "отпечаток на новом адресе отпирает");
  for (const d of (await view()).devices) await home(`/api/remote/devices/${d.id}/off`, {});
  await phone.sees("Вход в Jarvis");
  await silent(site, model, "после «Отключить» на адресе Tailscale");
  ok("на адресе Tailscale то же: вход по коду и «Это я», уведомления, замок через час, отпечаток, «Отключить»");

  await home("/api/remote/way", { via: "server" });
  AT = OWN;
  await home("/api/remote/name", { origin: AT });
  await until("адрес Tailscale погас", async () => !(await taken(TAIL)));
  await connected();
}

async function manual(): Promise<void> {
  await installCaddy(path.join(data, "remote"), { zip: arg("--caddy") });
  await home("/api/remote/name", { origin: AT });
  await home("/api/remote/link", { line: await server() });
  const spki = await connected();
  const [desk, phone] = await Promise.all([device("home", 1280, 900, false, spki), device("phone", 390, 844, true, spki)]);
  await desk.open(`${HOME}/#/settings/remote`);
  await phone.open(`${AT}/`);
  console.log(`
Стенд готов. Два окна Edge: домашняя панель (${HOME}) и телефон (${AT}).
Дома нажми «Показать код для телефона» и введи код в окне телефона; отпечаток там виртуальный и подтверждается сам.
Модель подставная: на слова «отправь» и «ключ» она просит разрешения, на остальные просто отвечает.
Напрямую: слушатель 127.0.0.1:${GATE}, Caddy 127.0.0.1:${CADDY}, «сервер» 127.0.0.1:${REMOTE}; curl: --resolve ${NAME}:${REMOTE}:127.0.0.1 -H "Host: ${NAME}" -k https://${NAME}:${REMOTE}/
Папка стенда: ${base} (данные — local\\Jarvis, лог — core.log)

  cut — оборвать связь, hang — подвесить, ok — вернуть, kill — убить ядро, start — поднять снова, ps — что запущено, q — выйти`);
  for await (const l of createInterface({ input: process.stdin })) {
    const c = l.trim();
    if (c === "q") return;
    if (c === "cut" || c === "hang" || c === "ok") link(c);
    else if (c === "kill") execFileSync("taskkill", ["/pid", String(core!.pid), "/f"], { stdio: "ignore", windowsHide: true });
    else if (c === "start") startCore();
    else if (c === "ps") console.table(programs());
  }
  // Консоли нет: стенд поднял агент
  await sleep(30 * 60e3);
}

process.on("SIGINT", () => void down(0));
try {
  console.log("Поднимаю стенд…");
  await up();
  must(!programs().length, "до включения программ связи нет");
  await (PASS ? pass() : manual());
  await down(0);
} catch (e) {
  console.error(`\nСТЕНД: ${(e as Error).message}\nуведомления: ${told().map((x) => x.title).join(", ") || "не было"}`);
  for (const [name, p] of pages) {
    console.error(`${name}: ${await Promise.race([p.js("location.href + ' — ' + (document.body?.innerText ?? '').replace(/\\s+/g, ' ').slice(0, 500)"), sleep(2000)]).catch((x: Error) => x.message)}`);
    await Promise.race([p.shot(`fail-${name}`), sleep(3000)]).catch(() => undefined);
  }
  await down(1);
}
