// Ключи владельца: запись в .env, шифрование и восстановление, выдача только карточкой, маскировка всего, что уходит из ядра,
// и вложения (в них тоже бывают ключи). Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { Attachments } from "../attachments.ts";
import { Control } from "../control.ts";
import { badValue, getVar, gitProblem, removeVar, setVar } from "../envfile.ts";
import { server } from "../http.ts";
import { PORT } from "../paths.ts";
import { redact, setVaultSecrets } from "../redact.ts";
import { attachmentRoutes } from "../routes/attachments.ts";
import { Hub } from "../sse.ts";
import { Vault, claimLock, dpapi, keysApi } from "../vault.ts";
import { askRoutes, emptyServices, endTurn, fakeSettings, init, jarvisTools, makeControl, multiSdk, ok, reply, say, tick } from "./kit.ts";

const SECRET = "sk-test-FAKE-0000-aaaa-bbbb-cccc-9Zq1";
const SECRET2 = "sk-test-FAKE-1111-dddd-eeee-ffff-7Wx2";
const flip = async (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
const fake = { protect: flip, unprotect: flip };
const git = (dir: string, ...args: string[]) => spawnSync("git", ["-C", dir, ...args], { windowsHide: true, encoding: "utf8" });

export async function keys() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-keys-"));
  try {
    envFiles(root);
    await vault(root);
    await masking(root);
    await attachments(root);
  } finally {
    setVaultSecrets([]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function envFiles(root: string) {
  ok(".env: пустой файл, без перевода строки в конце, BOM, CRLF, похожие имена, комментарий и дубли — чужие строки целы, значение читается обратно", () => {
    assert.equal(setVar("", "API_KEY", "abc"), "API_KEY=abc\n");
    assert.equal(setVar("A=1", "B", "x"), "A=1\nB=x\n");
    assert.equal(setVar("\uFEFFA=1\r\nB=2\r\n", "B", "new"), "\uFEFFA=1\r\nB=new\r\n");
    assert.equal(removeVar("\uFEFFA=1\r\nB=2\r\n", "A").text, "\uFEFFB=2\r\n");
    const t = "NAME_X=1\nX_NAME=2\n# NAME=old\nexport NAME=3\n";
    assert.equal(setVar(t, "NAME", "v"), "NAME_X=1\nX_NAME=2\n# NAME=old\nNAME=v\n");
    assert.equal(removeVar(t, "NAME").text, "NAME_X=1\nX_NAME=2\n# NAME=old\n");
    assert.equal(setVar("NAME=a\nX=1\nNAME=b\n", "NAME", "v"), "NAME=v\nX=1\n");
    for (const v of ["a#b", "a b", "$HOME/x", 'q"x', "back\\slash", "sk-ant-abc_123", "x=y==", "a #b"]) assert.equal(getVar(setVar("", "K", v), "K"), v, v);
    assert.ok(badValue("a\nb") && badValue("it's") && badValue(""));
  });
  const mk = (name: string, ignore?: string) => {
    const d = path.join(root, name);
    fs.mkdirSync(d);
    git(d, "init", "-q");
    if (ignore) fs.writeFileSync(path.join(d, ".gitignore"), ignore);
    return d;
  };
  const noGit = path.join(root, "nogit"), broken = path.join(root, "broken");
  fs.mkdirSync(noGit);
  fs.mkdirSync(path.join(broken, ".git"), { recursive: true }); // .git есть, а git его не понимает
  const tracked = mk("tracked");
  fs.writeFileSync(path.join(tracked, ".env"), "A=1\n");
  git(tracked, "add", ".env");
  fs.writeFileSync(path.join(tracked, ".gitignore"), ".env\n");
  ok("git: без репозитория и с закрытым .gitignore ключ писать можно; не закрыт, уже отслеживается или git не ответил — отказ", () => {
    assert.deepEqual([gitProblem(noGit, ".env"), gitProblem(mk("ignored", ".env*\n"), ".env")], [null, null]);
    assert.match(gitProblem(mk("open"), ".env") ?? "", /не закрыт \.gitignore/);
    assert.match(gitProblem(tracked, ".env") ?? "", /уже отслеживается/);
    assert.match(gitProblem(broken, ".env") ?? "", /git не ответил/);
  });
}

async function vault(root: string) {
  // DPAPI: один настоящий вызов на выдуманных байтах, дальше — подмена
  const probe = Buffer.from("jarvis-dpapi-probe-0123456789abcdef");
  const wrapped = await dpapi.protect(probe);
  const back = await dpapi.unprotect(wrapped);
  ok("DPAPI CurrentUser: завернул и развернул обратно через powershell.exe", () => assert.ok(!wrapped.equals(probe) && back.equals(probe)));

  const file = path.join(root, "data", "vault.json");
  const alpha = path.join(root, "ignored"), beta = path.join(root, "open");
  const projs = [["Alpha", alpha], ["Beta", beta]].map(([id, dir]) => ({ id: `doc:${id}`, name: id, path: dir, kind: "documents" })) as any[];
  const v = new Vault(file, fake);
  await v.open();
  const answers: string[] = [];
  const call = async (p: string, b: Record<string, unknown> = {}, method = "POST"): Promise<any> => {
    const r = await keysApi({ vault: v, projects: () => projs, exportDir: root }, method, `/api/keys${p}`, b).catch((e: any) => ({ error: e.message, code: e.code }));
    answers.push(JSON.stringify(r));
    return r;
  };
  const added = await call("", { name: "OPENAI_API_KEY", service: "OpenAI", label: "личный", value: SECRET });
  await call("", {}, "GET");
  const exported = await call("/export", { password: "correct horse battery" });
  const blob = fs.readFileSync(exported.path, "utf8");
  const onDisk = fs.readFileSync(file, "utf8");
  await call(`/${added.key.id}/value`, { value: SECRET2, updateGrants: false });
  setVaultSecrets([]);
  const again = new Vault(file, fake);
  await again.open();
  const reopened = (await again.list(true))[0]!.tail;
  const masked = redact(`итог: ${SECRET2} и прежний ${SECRET} конец`);
  ok("хранилище: на диске и в копии шифротекст; после перезапуска значение прежнее, оно и заменённое маскируются; ответы значений не несут", () => {
    assert.ok(![onDisk, blob, ...answers].some((t) => t.includes(SECRET) || t.includes(SECRET2)));
    assert.equal(reopened, SECRET2.slice(-4));
    assert.equal(masked, "итог: [ключ] и прежний [ключ] конец");
  });

  // Запись не проходит: на месте файла хранилища — папка
  const full = new Vault(path.join(root, "full", "vault.json"), fake);
  await full.open();
  fs.mkdirSync(full.file, { recursive: true });
  const refused = await full.add({ name: "FULL_KEY", value: SECRET }).then(() => null, (e: Error) => e);
  const seen = (await full.list(true)).length;
  fs.rmdirSync(full.file);
  ok("хранилище не записалось: владелец видит отказ, и ключа в списке нет", () => {
    assert.ok(refused);
    assert.equal(seen, 0);
  });

  // Чужая учётная запись Windows и второе ядро
  const locked = new Vault(path.join(root, "other", "vault.json"), { protect: flip, unprotect: async () => Promise.reject(new Error("other user")) });
  fs.mkdirSync(path.dirname(locked.file));
  fs.copyFileSync(file, locked.file);
  await locked.open();
  const state = locked.state;
  const wrong = await locked.importFrom(blob, "wrong password!!").catch((e: Error) => e.message);
  const restored = await locked.importFrom(blob, "correct horse battery");
  const aside = fs.readdirSync(path.dirname(locked.file)).find((f) => f.startsWith("vault.broken-"));
  ok("хранилище не открылось: ключи восстанавливаются из копии по паролю, прежний файл отложен рядом, а не стёрт", () => {
    assert.equal(state, "locked");
    assert.match(String(wrong), /Пароль не подходит/);
    assert.deepEqual([restored, locked.state], [{ added: 1, skipped: 0 }, "ready"]);
    assert.ok(aside && fs.readFileSync(path.join(path.dirname(locked.file), aside), "utf8") === fs.readFileSync(file, "utf8"));
  });
  const lock = path.join(root, "vault.lock");
  fs.writeFileSync(lock, String(process.ppid));
  const busy = claimLock(lock);
  fs.writeFileSync(lock, "2147483640");
  const stale = claimLock(lock);
  const second = new Vault(file, fake);
  second.block("Хранилище ключей уже открыто другим ядром Jarvis (процесс 1).");
  await second.open();
  const refusal = await second.add({ name: "SECOND_KEY", value: SECRET }).catch((e: Error) => e.message);
  ok("второе ядро хранилище не открывает и не пишет; признак умершего ядра перехватывается", () => {
    assert.deepEqual([busy, stale], [{ ok: false, pid: process.ppid }, { ok: true }]);
    assert.match(String(refusal), /уже открыто другим ядром/);
  });

  // Выдача: чужая строка — только с подтверждением, незакрытый от git файл — никогда
  const env = path.join(alpha, ".env.local");
  const foreign = "\uFEFFOTHER=1\r\nOPENAI_API_KEY=foreign-value\r\n";
  fs.writeFileSync(env, foreign);
  const grant = { keyId: added.key.id, projectId: "doc:Alpha" };
  const unconfirmed = await call("/grants", grant);
  const untouched = fs.readFileSync(env, "utf8");
  const exposed = await call("/grants", { ...grant, projectId: "doc:Beta" });
  ok("выдача: чужая строка .env без подтверждения не меняется, в файл под git ключ не пишется", () => {
    assert.deepEqual([unconfirmed.code, untouched], [409, foreign]);
    assert.deepEqual([exposed.code, fs.existsSync(path.join(beta, ".env"))], [409, false]);
  });

  const { sessions, q } = multiSdk();
  const c = new Control({ emit: () => undefined, projects: () => projs, ...emptyServices, settings: () => fakeSettings(), vault: v, query: q, persist: false, reportGapMs: 0 });
  const j = c.sendJarvis("Дай доступ к OpenAI проекту Alpha");
  await tick();
  const js = sessions[0]!;
  init(js, "j-keys");
  const tools = jarvisTools(js);
  const text = async (tool: string) => (await tools[tool].handler({ key: "OPENAI_API_KEY", project: "Alpha" }, {})).content[0].text as string;
  const click = async (tool: string, allow: boolean) => {
    const wait = js.options.canUseTool(`mcp__jarvis__${tool}`, { key: "OPENAI_API_KEY", project: "Alpha" }, { signal: new AbortController().signal });
    await tick();
    const card = j.items.findLast((x) => x.k === "permission")!;
    // «До конца запуска» на ключи не действует никогда
    if (allow) assert.throws(() => c.decide(j.id, card.id, { kind: "permission", allow: true, forRun: true }), /нельзя разрешить до конца запуска/);
    c.decide(j.id, card.id, { kind: "permission", allow });
    return (await wait).behavior as string;
  };
  const sneak = await text("grant_key");
  const denied = [await click("grant_key", false), await text("grant_key"), fs.readFileSync(env, "utf8")];
  const allowed = [await click("grant_key", true), await text("grant_key"), await text("grant_key")];
  const written = getVar(fs.readFileSync(env, "utf8"), "OPENAI_API_KEY");
  await click("revoke_key", true);
  await text("revoke_key");
  const revoked = fs.readFileSync(env, "utf8");
  ok("Джарвис: ключ выдаётся и отзывается только кликом владельца, клик — на один раз, отказ файл не трогает, значения в ответах нет", () => {
    assert.match(sneak, /только через карточку/);
    assert.equal(denied[0], "deny");
    assert.match(denied[1]!, /только через карточку/);
    assert.equal(denied[2], foreign);
    assert.equal(allowed[0], "allow");
    assert.match(allowed[1]!, /выдан проекту Alpha/);
    assert.match(allowed[2]!, /только через карточку/);
    assert.ok(!allowed[1]!.includes(SECRET2));
    assert.deepEqual([written, revoked], [SECRET2, "\uFEFFOTHER=1\r\n"]);
  });
  c.morningPass("Сделай обход", () => undefined);
  await tick();
  const morning = sessions.at(-1)!;
  const atNight: string[] = [];
  for (const t of ["grant_key", "revoke_key"]) atNight.push((await morning.options.canUseTool(`mcp__jarvis__${t}`, { key: "OPENAI_API_KEY", project: "Alpha" }, { signal: new AbortController().signal })).behavior);
  await endTurn(morning);
  ok("утренний обход: выдача и отзыв ключа — отказ, а не карточка", () => assert.deepEqual(atNight, ["deny", "deny"]));
  for (const r of c.runs.values()) r.stop();
}

/** Все выходы ядра настоящие: ответ HTTP-сервера, кадр живой ленты, файл журнала запуска. */
async function masking(root: string) {
  setVaultSecrets(["lastActivity", "123456789012", SECRET]);
  const body = { lastActivity: `нашёл ${SECRET} и снова ${SECRET}`, n: 123456789012, list: [{ text: SECRET }] };
  const web = http.createServer((req, res) => void server([{ method: "GET", path: "/api/runs", need: "open", run: () => body } as any], root)(req, res));
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  const answer = await new Promise<string>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: (web.address() as AddressInfo).port, path: "/api/runs", headers: { host: `127.0.0.1:${PORT}` } }, (res) => {
      let t = "";
      res.on("data", (d) => (t += d)).on("end", () => resolve(t));
    }).on("error", reject);
  });
  web.close();

  let feed = "";
  const hub = new Hub();
  const res = Object.assign(new Writable({ write: (c, _e, cb) => ((feed += c), cb()) }), { writeHead: () => undefined });
  hub.attach(Object.assign(new Readable({ read() {} }), { headers: {} }) as any, res as any);
  hub.send("runs", body);
  hub.send("run-item", body, true);

  const { c, sdk } = makeControl();
  const run = c.startWorker({ projectId: "doc:demo", task: `Проверь ключ ${SECRET}`, model: "claude-haiku-5-5", mode: "default" });
  await tick();
  sdk.ctl.push({ type: "system", subtype: "init", session_id: "s-mask", apiKeySource: "none" });
  sdk.ctl.push({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: `Ключ ${SECRET} рабочий` }] } });
  await tick();
  const runsDir = path.join(root, "runs");
  run.save(runsDir);
  const journal = fs.readFileSync(path.join(runsDir, `${run.id}.json`), "utf8");
  run.stop();
  ok("значение ключа не выходит из ядра: ответ панели, обе дорожки живой ленты и журнал запуска на диске — под маской, имена полей и числа целы", () => {
    assert.deepEqual(JSON.parse(answer), { lastActivity: "нашёл [ключ] и снова [ключ]", n: 123456789012, list: [{ text: "[ключ]" }] });
    assert.equal(feed.match(/"list":\[\{"text":"\[ключ\]"\}\]/g)?.length, 2, feed);
    assert.ok(journal.includes("Ключ [ключ] рабочий") && journal.includes("Проверь ключ [ключ]"));
    assert.ok(![answer, feed, journal].some((t) => t.includes(SECRET)));
  });
  setVaultSecrets([]);
}

async function attachments(root: string) {
  setVaultSecrets([SECRET]);
  const store = new Attachments(path.join(root, "store"));
  const up = (text: string, name: string) => store.receive(Readable.from([Buffer.from(text)]), name);
  const env = await up(`# конфиг\nOPENAI=${SECRET}\n`, "config.txt");
  const page = await up("<!doctype html><script>fetch('/api/keys')</script>", "page.html");
  const { sessions, q } = multiSdk();
  const proj = path.join(root, "ignored");
  const c = new Control({ emit: () => undefined, projects: () => [{ id: "doc:Alpha", name: "Alpha", path: proj }] as any, ...emptyServices, settings: () => fakeSettings(), attachments: store, query: q, persist: false, reportGapMs: 0 });
  const j = c.sendJarvis("Посмотри конфиг", [env.id]);
  await tick();
  init(sessions[0]!, "j-att");
  reply(sessions[0]!, say("Посмотрел."));
  await endTurn(sessions[0]!);
  ok("вложение: файл владельца доходит до модели, значение ключа в нём закрыто и на диске, и в сообщении", () => {
    const sent = JSON.stringify(sessions[0]!.contents[0]);
    assert.match(sent, /Посмотри конфиг/);
    assert.match(sent, /OPENAI=\[ключ\]/);
    assert.ok(!sent.includes(SECRET) && !fs.readFileSync(path.join(root, "store", env.id), "utf8").includes(SECRET));
  });
  const raw = await Promise.all([env, page].map((m) => askRoutes(attachmentRoutes(store, { get: async () => null }), "GET", `/api/attachments/${m.id}/raw`, { "x-jarvis": "1" })));
  ok("вложение по прямому адресу: скачиванием, в песочнице и без угадывания типа — страница из него не получается", () => {
    for (const r of raw) {
      assert.deepEqual([r.code, r.headers["content-type"], r.headers["x-content-type-options"], r.headers["content-security-policy"]], [200, "text/plain; charset=utf-8", "nosniff", "sandbox; default-src 'none'"]);
      assert.match(r.headers["content-disposition"]!, /^attachment;/);
    }
  });
  const first = store.copyToProject(env.id, proj, "r1");
  fs.writeFileSync(path.join(proj, first), "правка владельца");
  const next = store.copyToProject(env.id, proj, "r1");
  ok("копия вложения в проект: одноимённый файл не затирается, git её не видит, выйти из папки запуска нельзя", () => {
    assert.deepEqual([first, next], [".jarvis-inbox/r1/config.txt", ".jarvis-inbox/r1/config (2).txt"]);
    assert.equal(fs.readFileSync(path.join(proj, first), "utf8"), "правка владельца");
    assert.ok(!git(proj, "status", "--porcelain").stdout.includes("jarvis-inbox"));
    assert.throws(() => store.copyToProject(env.id, proj, "..\\.."), /Недопустимый идентификатор запуска/);
  });
  const zip = await store.receive(Readable.from([Buffer.from("PK\x03\x04один")]), "архив.zip");
  const zips = [store.copyToProject(zip.id, proj, "r2"), store.copyToProject(zip.id, proj, "r2")];
  store.markSent([zip.id], "r2");
  // Размер тот же, содержимое другое
  fs.writeFileSync(path.join(proj, zips[0]!), "PK\x03\x04два!");
  store.sweep({ sentMs: 0 });
  ok("«Очистить вложения»: копия в проекте, которую изменили, остаётся; нетронутая уходит вместе с вложением", () => {
    assert.deepEqual([first, next, ...zips].map((f) => fs.existsSync(path.join(proj, f))), [true, false, true, false]);
    assert.equal(fs.readFileSync(path.join(proj, first), "utf8"), "правка владельца");
    assert.ok(!fs.existsSync(path.join(root, "store", env.id)));
  });
  j.stop();
}
