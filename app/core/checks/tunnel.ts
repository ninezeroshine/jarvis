// Связь с интернетом: настоящий сторож (core/remote/keeper.mjs) и подменённые ssh, Caddy и Tailscale — короткие программы на
// Node, которые пишут свой номер и ждут. Ответы DNS и сертификаты выдуманы: наружу проверка не ходит. Настоящие программы,
// сервер и сертификат — в живом стенде (scripts/remote-stand.ts).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { PORT } from "../paths.ts";
import type { Records } from "../remote/dns.ts";
import { Funnel, funnelSays, tailState, type Outside } from "../remote/funnel.ts";
import { Remote } from "../remote/index.ts";
import type { Seen } from "../remote/link.ts";
import { COOKIE } from "../remote/login.ts";
import { outsideHost, setOutside } from "../remote/outside.ts";
import { caddyConfig, certTrouble, dnsView, parseLink, serverSetup, sshArgs, sshTrouble, Tunnel } from "../remote/tunnel.ts";
import { ok, until } from "./kit.ts";

const KEY = `ssh-ed25519 ${"A".repeat(68)}`;
const CA_DIR = "acme-v02.api.letsencrypt.org-directory", ACCOUNT = "https://acme-v02.api.letsencrypt.org/acme/acct/1234567";
const CAA = `letsencrypt.org;validationmethods=tls-alpn-01;accounturi=${ACCOUNT}`;
const DAY = 86400e3;

const lives = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const wait = (what: () => boolean) => until(what, 15e3);
const put = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));

/** Программа пишет номер и аргументы в <файл>, говорит строки из <файл>.say и живёт, пока не погасят или не скажут «exit». */
const FAKE = `import fs from "node:fs";
const [f, ...args] = process.argv.slice(2);
if (args.includes("status")) { process.stdout.write(fs.readFileSync(f + ".status", "utf8")); process.exit(0); }
fs.appendFileSync(f, process.pid + " " + args.join(" ") + "\\n");
if (f.endsWith("ssh")) console.error("debug1: remote forward success for: listen 1");
setInterval(() => {
  if (!fs.existsSync(f + ".say")) return;
  const s = fs.readFileSync(f + ".say", "utf8");
  fs.rmSync(f + ".say");
  console.log(s);
  if (s.endsWith("exit")) process.exit(1);
}, 30);`;

export async function tunnel() {
  const link = parseLink(`jarvis-tun@Relay.example:2222  14780 ${KEY} root@relay`);
  ok("связь: строка сервера разбирается целиком, чужое в ней и вход от имени root — отказ; ssh берёт только свой ключ и ключ сервера, проброс — с 127.0.0.1 на 127.0.0.1", () => {
    assert.deepEqual(link, { user: "jarvis-tun", host: "relay.example", port: 2222, remotePort: 14780, key: KEY });
    for (const bad of ["", null, `-oProxyCommand=calc@x 14780 ${KEY}`, `a@-x 14780 ${KEY}`, `a@x 80 ${KEY}`, "a@x 14780", `a@x:99999 14780 ${KEY}`, `a@x 14780 ssh-rsa ${"A".repeat(68)}`, `a@x 14780 ssh-ed25519 ${"A".repeat(68)}\nb`.replace("A\nb", '"\nb'), `root@x 14780 ${KEY}`, `Root@x 14780 ${KEY}`])
      assert.throws(() => parseLink(bad), /Строка связи не та/, String(bad));
    const args = sshArgs(link, "k", "h", 4783);
    for (const o of ["StrictHostKeyChecking=yes", "ExitOnForwardFailure=yes", "BatchMode=yes", "IdentitiesOnly=yes", 'UserKnownHostsFile="h"']) assert.ok(args.includes(o), o);
    assert.equal(args[args.indexOf("-R") + 1], "127.0.0.1:14780:127.0.0.1:4783");
    assert.equal(args[args.indexOf("-F") + 1], "none");
  });
  ok("команда для сервера: в строке для вставки одна латиница, внутри — тот же скрипт с открытым ключом этого компьютера", () => {
    const { script, paste } = serverSetup(`${KEY} jarvis\n`);
    assert.ok(script.includes(`KEY='${KEY}'`) && !script.includes("@KEY@") && !script.includes("\r"));
    assert.ok(!/[^\x20-\x7e\n]/.test(paste) && paste.split("\n").slice(1).every((l) => l.length < 200));
    assert.equal(gunzipSync(Buffer.from(paste.split("\n").slice(1, -2).join(""), "base64")).toString(), script);
  });
  ok("Caddy: слушает только 127.0.0.1, без перенаправлений, проверки по HTTP и своего управления; корень в Windows не ставит", () => {
    for (const ownCert of [true, false]) {
      const c = caddyConfig({ name: "panel.example", port: 4783, to: 4782, dir: "d", ownCert });
      assert.deepEqual(c.apps.http.servers.panel.listen, ["127.0.0.1:4783"]);
      assert.equal(c.apps.http.servers.panel.automatic_https.disable_redirects, true);
      assert.equal(c.admin.disabled, true);
      assert.equal(c.apps.pki.certificate_authorities.local.install_trust, false);
      const text = JSON.stringify(c);
      assert.equal(text.includes("letsencrypt"), !ownCert);
      if (!ownCert) assert.match(text, /"http":\{"disabled":true\}/);
      // Без test_ca повтор ушёл бы в пробный центр, а его аккаунт запись CAA не пускает
      const [issuer] = c.apps.tls.automation.policies[0]!.issuers as { ca?: string; test_ca?: string }[];
      if (!ownCert) assert.deepEqual([issuer!.ca, issuer!.test_ca], Array(2).fill("https://acme-v02.api.letsencrypt.org/directory"));
      // flush_interval: -1 держал бы запрос к ядру и после ухода телефона
      assert.ok(!text.includes("text/*") && !text.includes("event-stream") && !text.includes("flush_interval"));
    }
    assert.equal(sshTrouble("debug1: Connection refused"), null);
    assert.match(sshTrouble("Host key verification failed.")!, /Ключ сервера не тот/);
  });
  ok("записи домена: ведёт сюда, нет, не туда; CAA — своя, нет, есть чужая; «узнать не вышло» — не то же, что «записи нет»", () => {
    const at = (r: Records, ips = ["203.0.113.5"]) => dnsView(r, ips, CAA);
    assert.deepEqual(at({ a: ["203.0.113.5"], caa: [CAA.replaceAll(";", "; ")] }), { a: "here", now: null, caa: "ok" });
    assert.deepEqual(at({ a: [], caa: [] }), { a: "none", now: null, caa: "none" });
    assert.deepEqual(at({ a: ["198.51.100.7"], caa: [CAA, "letsencrypt.org"] }), { a: "elsewhere", now: "198.51.100.7", caa: "extra" });
    assert.deepEqual(at({ a: null, caa: null }), { a: "unknown", now: null, caa: "unknown" });
    // Адрес сервера внутренний: сверить имя не с чем
    assert.equal(at({ a: ["198.51.100.7"], caa: null }, ["10.0.0.5"]).a, "here");
    assert.equal(dnsView({ a: [], caa: [] }, [], null).caa, null);
    assert.equal(certTrouble("HTTP 403 urn:ietf:params:acme:error:caa - CAA record for panel.example prevents issuance")?.kind, "caa");
    assert.equal(certTrouble('{"level":"warn","msg":"stapling OCSP"}'), null);
  });
  ok("Tailscale: имя и вход — из status --json, незнакомый ответ — не падение; согласие, занятый порт и отказ узнаются по строкам команды", () => {
    const at = (s: unknown) => tailState(JSON.stringify(s));
    assert.deepEqual(at({ BackendState: "Running", Self: { DNSName: "My-PC.tail1234.ts.net." } }), { ready: true, name: "my-pc.tail1234.ts.net" });
    const of = (s: unknown) => { const t = at(s); return t.ready ? null : [t.stage, t.url]; };
    assert.deepEqual(of({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/1" }), ["login", "https://login.tailscale.com/a/1"]);
    assert.deepEqual(of({ BackendState: "NeedsLogin", AuthURL: "javascript:alert(1)" }), ["login", null]);
    assert.deepEqual(of({ BackendState: "Stopped" }), ["connecting", null]);
    assert.equal(of({ BackendState: "Running", Self: { DNSName: "" } })?.[0], "connecting");
    for (const s of ["", "null", "[]", "{", '{"BackendState":7}', '{"BackendState":"Running","Self":null}']) assert.equal(tailState(s).ready, false, s);
    assert.deepEqual(funnelSays("Available on the internet:"), { kind: "open" });
    assert.deepEqual(funnelSays("         https://login.tailscale.com/f/funnel?node=n1"), { kind: "consent", url: "https://login.tailscale.com/f/funnel?node=n1" });
    assert.deepEqual(funnelSays("error: Funnel not available; HTTPS must be enabled. See https://tailscale.com/s/https."), { kind: "consent", url: "https://tailscale.com/s/https" });
    for (const s of ["error: listener already exists for port 443", 'error: updating config: foreground listener already exists for port 443', 'want to serve "tcp", but port 443 is already serving "https"']) assert.deepEqual(funnelSays(s), { kind: "busy" }, s);
    assert.equal(funnelSays("error: Access denied: serve config denied")?.kind, "why");
    for (const s of ["", "https://my-pc.tail1234.ts.net/", "|-- proxy http://127.0.0.1:9", "Press Ctrl+C to exit.", "Funnel is not enabled on your tailnet."]) assert.equal(funnelSays(s), null, s);
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-tunnel-")), fake = path.join(root, "fake.mjs");
  fs.writeFileSync(fake, FAKE);
  const at = (name: string) => path.join(root, name), program = (name: string) => [process.execPath, fake, at(name)];
  const programs = (name: string) => ({ ssh: program(`${name}-ssh`), caddy: program(`${name}-caddy`) });
  const runs = (f: string) => (fs.existsSync(at(f)) ? fs.readFileSync(at(f), "utf8").trim().split("\n") : []);
  const pids = (f: string) => runs(f).map((l) => parseInt(l, 10));
  const alive = (f: string) => pids(f).filter(lives).length;
  const say = (f: string, text: string) => fs.writeFileSync(at(`${f}.say`), text);
  const good = (until: number): Seen => ({ until, wrong: null });
  const hasCert = (dir: string, name: string) => put(path.join(dir, "caddy", "certificates", CA_DIR, name, `${name}.crt`), "выдуманный");
  const account = (dir: string) => put(path.join(dir, "caddy", "acme", CA_DIR, "users", "default", "default.json"), JSON.stringify({ status: "valid", location: ACCOUNT }));
  const stops: (() => void)[] = [];
  let core: ReturnType<typeof spawn> | null = null;
  const orphan = (code: string) => (core = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore", windowsHide: true }));
  const module = (file: string) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "../remote", file)).href);

  try {
    await domain();
    await broken();
    await kept();
    await funnel();
  } finally {
    for (const s of stops) s();
    (core as ReturnType<typeof spawn> | null)?.kill("SIGKILL");
    for (const f of fs.readdirSync(root)) if (/-(?:ssh|caddy|ts)$/.test(f)) for (const p of pids(f)) if (lives(p)) process.kill(p);
    setOutside(null);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  /** Новый домен от ключа до сертификата, на подменённых часах. told — что панель перечитала бы по каждому сигналу. */
  async function domain() {
    const dir = at("c"), told: (string | null)[] = [], name = "panel.example";
    let clock = Date.UTC(2026, 11, 28), gives: Seen | null = null, dns: Records = { a: [], caa: [] };
    const c: Tunnel = new Tunnel({
      dir, caddyPort: 1, changed: () => void told.push(c.problem), ownCert: false, programs: programs("c"), retry: [50], tickMs: 30,
      // Каждый осмотр — четверть минуты: паузы между вопросами о домене проходят сами
      now: () => (clock += 15e3), certSeen: async () => gives, records: async (n) => (n === name ? dns : { a: ["203.0.113.5"], caa: [] }),
    });
    stops.push(() => c.stop());
    const seen = (re: RegExp) => told.some((x) => x !== null && re.test(x)), stage = (s: string) => wait(() => c.view().stage === s);
    c.start(name, 2, link);
    const noKey = [c.view().stage, pids("c-ssh").length, c.problem];
    put(path.join(dir, "tunnel_ed25519"), "выдуманный ключ");
    // Аккаунт заводит сама Caddy: запущена ради него и погашена, пока имя не ведёт на сервер
    await wait(() => pids("c-caddy").length === 1);
    const early = [c.caa, alive("c-caddy")];
    account(dir);
    await wait(() => alive("c-caddy") === 0);
    await stage("dns");
    clock += 60 * 60e3;
    await wait(() => c.domain?.a === "none");
    const waiting = [c.caa, c.domain, c.problem, pids("c-caddy").length];
    dns = { a: ["198.51.100.7"], caa: [] };
    await wait(() => c.domain?.a === "elsewhere");
    const wrongWay = [c.view().stage, /198\.51\.100\.7/.test(c.view().said ?? ""), pids("c-caddy").length];
    // Запись A появилась раньше CAA, и чужая строка CAA не пускает
    dns = { a: ["203.0.113.5"], caa: ["other.example"] };
    await wait(() => pids("c-caddy").length === 2);
    say("c-caddy", JSON.stringify({ level: "error", error: "HTTP 403 urn:ietf:params:acme:error:caa - CAA record prevents issuance" }));
    await wait(() => /Запись CAA/.test(c.view().said ?? ""));
    const refused = [c.view().stage, c.domain?.caa];
    await wait(() => seen(/не выпускается/));
    dns = { a: ["203.0.113.5"], caa: [CAA] };
    await wait(() => pids("c-caddy").length === 3);
    const again = [c.domain?.caa, alive("c-caddy")];
    // Сертификат есть, но не тот
    gives = { until: clock + 90 * DAY, wrong: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" };
    await wait(() => /не поверит/.test(c.view().said ?? ""));
    const untrusted = [c.view().stage, c.view().certUntil];
    gives = good(clock + 90 * DAY);
    await stage("up");
    const up = [c.view().stage, c.view().said, c.problem];
    dns = { a: null, caa: null };
    clock += 81 * DAY;
    await wait(() => seen(/кончается/));
    await wait(() => c.domain?.a === "unknown");
    const ending = [seen(/кончается/), c.view().stage, c.domain?.caa];
    clock += 10 * DAY;
    await stage("cert");
    const over = [c.view().stage, /не выпускается/.test(c.problem ?? "")];
    gives = good(clock + 90 * DAY);
    await stage("up");
    const renewed = [c.view().stage, c.problem];
    // Caddy живёт, но сертификата больше не отдаёт
    gives = null;
    clock += DAY;
    await stage("cert");
    ok("новый домен: без ключа ssh не запускается; номер аккаунта для CAA появляется до записей; пока имя не ведёт на сервер, сертификат не просят, и это не авария; поправленная запись CAA — выпуск сразу", () => {
      assert.deepEqual(noKey, ["key", 0, null]);
      assert.deepEqual(early, [null, 1]);
      assert.deepEqual(waiting, [CAA, { ip: "203.0.113.5", a: "none", now: null, caa: "none" }, null, 1]);
      assert.deepEqual(wrongWay, ["dns", true, 1]);
      assert.deepEqual(refused, ["cert", "extra"]);
      assert.deepEqual(again, ["ok", 1]);
    });
    ok("сертификат: «работает» — только при верных цепочке, имени и сроке; кончается через 10 дней, кончился или пропал — панель узнаёт сама; запись домена не прочиталась — не авария", () => {
      assert.deepEqual(untrusted, ["cert", null]);
      assert.deepEqual(up, ["up", null, null]);
      assert.deepEqual(ending, [true, "up", "unknown"]);
      assert.deepEqual(over, ["cert", true]);
      assert.deepEqual(renewed, ["up", null]);
      assert.equal(c.view().stage, "cert");
    });
    c.stop();
  }

  /** Обрыв, выключение, убийство ядра и чужая программа на месте Caddy. */
  async function broken() {
    let changes = 0;
    const heard: string[] = [];
    fs.writeFileSync(at("tunnel_ed25519"), "выдуманный ключ");
    const t = new Tunnel({ dir: root, caddyPort: 1, changed: () => (changes++, void heard.push(t.view().said ?? "")), ownCert: true, programs: programs("a"), retry: [50] });
    stops.push(() => t.stop());
    const off = t.view().stage;
    t.start("panel.example", 2, null);
    const noServer = t.view().stage;
    t.start("panel.example", 2, link);
    await wait(() => pids("a-caddy").length === 1);
    process.kill(pids("a-ssh")[0]!);
    await wait(() => pids("a-ssh").length === 2 && t.view().stage !== "connecting");
    const back = { caddy: alive("a-caddy"), stage: t.view().stage };
    heard.length = 0;
    put(at("a-ssh.say"), "@ WARNING: UNPROTECTED PRIVATE KEY FILE! @\nu@relay: Permission denied (publickey).\nexit");
    await wait(() => pids("a-ssh").length === 3);
    t.stop();
    await wait(() => !alive("a-ssh") && !alive("a-caddy"));
    const ended = [alive("a-ssh"), alive("a-caddy"), t.view().stage];

    // Ядро убили: такой же Tunnel в отдельном процессе, снятом без предупреждения
    const doomed = orphan(`const { Tunnel } = await import(${module("tunnel.ts")}); new Tunnel({ dir: ${JSON.stringify(root)}, caddyPort: 1, changed() {}, ownCert: true, programs: ${JSON.stringify(programs("b"))} }).start("panel.example", 2, ${JSON.stringify(link)}); setInterval(() => {}, 1e3);`);
    await wait(() => pids("b-caddy").length === 1);
    const before = [alive("b-ssh"), alive("b-caddy")];
    doomed.kill("SIGKILL");
    await wait(() => !alive("b-ssh") && !alive("b-caddy"));

    put(path.join(root, "e", "bin", "caddy.exe"), "не Caddy");
    const e = new Tunnel({ dir: at("e"), caddyPort: 1, changed: () => undefined, ownCert: true });
    stops.push(() => e.stop());
    e.start("panel.example", 2, link);
    ok("связь: без сервера программ нет; после обрыва ssh возвращается сам, Caddy не трогается; выключение и убийство ядра гасят обе программы; чужую программу на месте Caddy ядро не запускает", () => {
      assert.deepEqual([off, noServer], ["off", "server"]);
      assert.deepEqual(back, { caddy: 1, stage: "cert" });
      assert.deepEqual(ended, [0, 0, "off"]);
      assert.deepEqual([...before, alive("b-ssh"), alive("b-caddy")], [1, 1, 0, 0]);
      assert.ok(changes > 3);
      assert.match(heard.join(), /Файл ключа открыт/);
      assert.doesNotMatch(heard.join(), /Сервер не принял ключ/);
      assert.equal(e.view().stage, "caddy");
      assert.match(e.problem ?? "", /не та, что ставил Jarvis/);
    });
    e.stop();
  }

  /** Настройки, сделанные до выбора способа: файл прежнего ядра, сертификат в хранилище Caddy. */
  async function kept() {
    const data = at("owner"), dir = path.join(data, "remote"), name = "home.panel.example";
    put(path.join(dir, "tunnel_ed25519"), "выдуманный ключ");
    account(dir);
    hasCert(dir, name);
    // Строка связи прежняя, какой новую уже не приняли бы: она не перепроверяется
    const t = Date.now(), token = "7".padStart(43, "0"), sha = (s: string) => createHash("sha256").update(s).digest("hex"), mark = sha("8".padStart(43, "0"));
    const old = {
      on: true, origin: `https://${name}`, link: { user: "root", host: "relay.example", port: 22, remotePort: 9443, key: KEY }, user: "AAAA",
      devices: [{ id: "d1", name: "Телефон", createdAt: t, lastAt: t, cred: { id: "AA", publicKey: "AA", counter: 0, transports: [] }, marks: [mark], push: [{ mark, endpoint: "https://fcm.googleapis.com/fcm/send/a", p256dh: "AA", auth: "AA", kinds: ["wait"] }] }],
      sessions: [{ id: "s1", hash: sha(token), device: "d1", name: "Телефон", createdAt: t, lastAt: t, mark }], password: null, wall: { fails: 0, until: 0, rounds: 0 },
    };
    put(path.join(dir, "vault-remote.json"), JSON.stringify(old));
    const r = new Remote({
      data, webDist: root, holder: () => null, changed: () => undefined, gatePort: 0,
      // DNS молчит: ждать его прежняя связь не должна
      tunnel: { programs: programs("o"), ownCert: false, tickMs: 30, certSeen: async () => good(Date.now() + 60 * DAY), records: () => new Promise(() => undefined) },
      funnel: { program: () => program("o-ts"), tickMs: 30, outside: async () => good(Date.now() + 60 * DAY) },
    });
    stops.push(() => r.close());
    await r.open([]);
    await wait(() => r.view(null).tunnel.stage === "up");
    /** Каким слушатель видит подключённый телефон, когда тот пришёл по этому адресу. */
    const phone = (host: string, port = r.view(null).port!) => new Promise<string>((done) => {
      http.get({ host: "127.0.0.1", port, path: "/auth/state", agent: false, headers: { host, cookie: `${COOKIE}=${token}` } }, (res) => {
        let text = "";
        res.on("data", (d) => void (text += d)).on("end", () => done(`${res.statusCode} ${JSON.parse(text).state ?? ""}`.trim()));
      }).on("error", () => done("не отвечает"));
    });
    const file = () => fs.readFileSync(path.join(dir, "vault-remote.json"), "utf8");
    const v = r.view(null), ssh = runs("o-ssh"), stored = JSON.parse(file()), inside = await phone(name);
    ok("связь, настроенная до выбора способа: поднимается при старте ядра сама, той же строкой и без ожидания DNS; файл не переписан, телефон внутри", () => {
      assert.deepEqual([v.via, v.on, v.origin, v.server, v.tunnel.stage, v.problem, v.caa], ["server", true, `https://${name}`, "root@relay.example:22 9443", "up", null, CAA]);
      assert.equal(inside, "200 in");
      assert.equal(ssh.length, 1);
      assert.match(ssh[0]!, /-R 127\.0\.0\.1:9443:127\.0\.0\.1:\d+ root@relay\.example$/);
      assert.deepEqual(stored, old);
      // Издалека ни сервера, ни записей домена не видно
      const away = r.view("s1");
      assert.deepEqual([away.server, away.caa, away.dns], [null, null, null]);
    });

    const next = "my-pc.tail1234.ts.net", port = r.view(null).port!;
    fs.writeFileSync(at("o-ts.status"), JSON.stringify({ BackendState: "Running", Self: { DNSName: `${next}.` } }));
    const refused = await r.choose("funnel", false, false).then(() => "", (e: Error) => e.message), stays = [await phone(name), r.view(null).tunnel.stage];
    await r.choose("funnel", false, true);
    const old2 = [await phone(name, port), alive("o-ssh"), alive("o-caddy")];
    await wait(() => runs("o-ts").length === 1);
    say("o-ts", "Available on the internet:");
    await wait(() => r.view(null).tunnel.stage === "up");
    const now = [r.view(null).origin, r.view(null).devices.length, await phone(next), await phone(name)], left = file();
    ok("смена способа при подключённом телефоне: без согласия — отказ со словами «подключить заново», и всё работает; с согласием прежний адрес погас, ни входа, ни устройства, ни подписки на уведомления не осталось, на новом адресе прежний вход не годится", () => {
      assert.match(refused, /подключить заново/);
      assert.deepEqual(stays, ["200 in", "up"]);
      assert.equal(old2[0], "не отвечает");
      assert.deepEqual(now, [`https://${next}`, 0, "200 out", "401"]);
      assert.ok(!/googleapis|"d1"|"s1"/.test(left), left);
    });
    r.close();
    await wait(() => !alive("o-ssh") && !alive("o-caddy") && !alive("o-ts"));
  }

  /** Tailscale от выбора способа до адреса и обратно. */
  async function funnel() {
    const name = "my-pc.tail1234.ts.net", data = at("t"), status = (s: object) => fs.writeFileSync(at("t-ts.status"), JSON.stringify(s));
    let there = false, gives: Outside = null;
    // Скачка Caddy, которая сама не кончится: open — сколько их держат открытыми
    const caddy = { asked: 0, open: 0 };
    const github = http.createServer((_, res) => {
      caddy.asked++;
      caddy.open++;
      res.on("close", () => caddy.open--).writeHead(200, { "content-length": "1000" }).write("PK");
    }).listen(0, "127.0.0.1");
    stops.push(() => (github.closeAllConnections(), github.close()));
    await wait(() => github.listening);
    const r = new Remote({
      data, webDist: root, holder: () => null, changed: () => undefined, gatePort: 0,
      tunnel: { programs: programs("t"), ownCert: true }, caddy: { url: `http://127.0.0.1:${(github.address() as AddressInfo).port}/caddy.zip`, sha512: "" },
      funnel: { program: () => (there ? program("t-ts") : null), tickMs: 30, outside: async () => gives },
    });
    stops.push(() => r.close());
    await r.open([]);
    const stage = (s: string) => wait(() => r.view(null).tunnel.stage === s), port = () => r.view(null).port;
    const fresh = r.view(null).via, going = () => r.view(null).program.going !== null;
    // Передумали дважды: Tailscale программа не нужна, а возврат к серверу качает её заново
    await r.choose("server", false, false);
    await wait(() => caddy.open === 1);
    const loading = [going()];
    await r.choose("funnel", false, false);
    loading.push(going());
    await wait(() => caddy.open === 0);
    await r.choose("server", false, false);
    await wait(() => caddy.asked === 2);
    loading.push(going());
    await r.choose("funnel", false, false);
    await wait(() => caddy.open === 0);
    ok("смена способа связи останавливает начатую скачку Caddy, а возврат к своему серверу начинает её заново", () => assert.deepEqual([...loading, going(), caddy], [true, false, true, false, { asked: 2, open: 0 }]));
    await stage("app");
    const noApp = [r.view(null).via, r.view(null).origin, r.problem];
    status({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/1" });
    there = true;
    await stage("login");
    const login = r.view(null).tunnel.url;
    status({ BackendState: "Running", Self: { DNSName: `${name}.` } });
    await wait(() => runs("t-ts").length === 1);
    const opened = [r.view(null).on, r.view(null).origin, outsideHost()], args = runs("t-ts")[0]!, gate = port();
    say("t-ts", "Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=n1\n");
    await stage("consent");
    const consent = r.view(null).tunnel.url;
    say("t-ts", `Success.\nAvailable on the internet:\n\nhttps://${name}/\n|-- proxy http://127.0.0.1:${gate}\n`);
    await stage("cert");
    gives = good(Date.now() + 60 * DAY);
    await stage("up");
    const up = [r.problem, alive("t-ts")];
    ok("Tailscale: выбрал способ — дальше ядро само: ждёт программу и вход, берёт имя, включает доступ и ведёт адрес на слушатель входа, а не на домашний порт; «работает» — когда адрес открылся из интернета", () => {
      assert.equal(fresh, null);
      assert.deepEqual(noApp, ["funnel", null, null]);
      assert.equal(login, "https://login.tailscale.com/a/1");
      assert.deepEqual(opened, [true, `https://${name}`, name]);
      assert.match(args, new RegExp(`^\\d+ funnel --https=443 http://127\\.0\\.0\\.1:${gate}$`));
      assert.notEqual(gate, PORT);
      assert.equal(consent, "https://login.tailscale.com/f/funnel?node=n1");
      assert.deepEqual(up, [null, 1]);
      assert.throws(() => new Funnel({ changed: () => undefined, program: () => null }).start(name, PORT), /домашний порт/);
    });

    r.off();
    await wait(() => !alive("t-ts"));
    const off = [alive("t-ts"), r.view(null).tunnel.stage];
    await r.on();
    await wait(() => runs("t-ts").length === 2);
    say("t-ts", "error: listener already exists for port 443\nexit");
    await stage("busy");
    // Команда кончилась — ядро пробует снова, а причина остаётся на экране
    await wait(() => runs("t-ts").length === 3);
    const busy = r.view(null).tunnel.stage;
    say("t-ts", "Available on the internet:");
    await stage("up");
    status({ BackendState: "Running", Self: { DNSName: "new-pc.tail1234.ts.net." } });
    await stage("name");
    await wait(() => !alive("t-ts"));
    const renamed = [alive("t-ts"), /new-pc/.test(r.problem ?? "")];
    await r.choose("funnel", true, false);
    await wait(() => runs("t-ts").length === 4);
    const moved = r.view(null).origin;

    // Ядро убили: та же команда в отдельном процессе, снятом без предупреждения
    fs.copyFileSync(at("t-ts.status"), at("k-ts.status"));
    const doomed = orphan(`const { Funnel } = await import(${module("funnel.ts")}); new Funnel({ changed() {}, program: () => ${JSON.stringify(program("k-ts"))}, tickMs: 30 }).start("new-pc.tail1234.ts.net", 2); setInterval(() => {}, 1e3);`);
    await wait(() => alive("k-ts") === 1);
    const before = alive("k-ts");
    doomed.kill("SIGKILL");
    await wait(() => !alive("k-ts"));

    r.link(`jarvis-tun@relay.example 14780 ${KEY}`);
    await r.choose("server", false, false);
    await wait(() => !alive("t-ts"));
    const v = r.view(null);
    ok("Tailscale: выключатель, смена способа и убийство ядра гасят адрес; занятый порт 443 — причина и новая попытка, а не чужая настройка; имя компьютера сменилось — адрес не открыт, пока владелец не возьмёт новое", () => {
      assert.deepEqual(off, [0, "off"]);
      assert.equal(busy, "busy");
      assert.deepEqual(renamed, [0, true]);
      assert.equal(moved, "https://new-pc.tail1234.ts.net");
      assert.deepEqual([before, alive("k-ts")], [1, 0]);
      assert.deepEqual([alive("t-ts"), v.via, v.on, v.origin, v.server, outsideHost()], [0, "server", false, null, "jarvis-tun@relay.example:22 14780", null]);
    });
    r.close();
  }
}
