// Ключ после выдачи и чужие файлы: замена и удаление ключа, строки .env, которые трогать нельзя, маскировка писем, жалоб
// исполнителя и вложений, доступ к вложению из другого разговора. Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Attachments, LIMITS } from "../attachments.ts";
import { Control } from "../control.ts";
import { getVar } from "../envfile.ts";
import { maskVault, setVaultSecrets } from "../redact.ts";
import { Vault } from "../vault.ts";
import { code, emptyServices, endTurn, type FakeSession, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, snap, tick, until } from "./kit.ts";

const [A, B, C] = ["sk-test-FAKE-aaaa-0001-Zq1", "sk-test-FAKE-bbbb-0002-Wx2", "sk-test-FAKE-cccc-0003-Ty3"] as const;
const flip = async (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
const box = { protect: flip, unprotect: flip };
const refusal = (p: Promise<unknown>) => p.then(() => "принято", (e: Error) => e.message);

export async function secrets() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-secrets-"));
  try {
    await life(root);
    await leaks(root);
    await files(root);
  } finally {
    setVaultSecrets([]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Ключ заменили или удалили: файлы проектов следуют за ним, а чужое в них цело. */
async function life(root: string) {
  const v = new Vault(path.join(root, "data", "box.json"), box);
  await v.open();
  const key = await v.add({ name: "API_KEY", service: "ElevenLabs", value: A });
  const project = (name: string, text?: string | Buffer) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    if (text !== undefined) fs.writeFileSync(path.join(dir, ".env"), text);
    return { id: `doc:${name}`, name, path: dir, kind: "documents" } as any;
  };
  const env = (p: { path: string }) => fs.readFileSync(path.join(p.path, ".env"), "utf8");
  const [own, edited, shut] = [project("own", "OTHER=1\n"), project("edited"), project("shut")];
  for (const p of [own, edited, shut]) await v.grant(key.id, p, { file: ".env" });
  fs.writeFileSync(path.join(edited.path, ".env"), "API_KEY=моё-вписано-руками\n");
  fs.chmodSync(path.join(shut.path, ".env"), 0o444);
  const replaced = await v.replace(key.id, B, true);
  const after = [getVar(env(own), "API_KEY"), env(edited), getVar(env(shut), "API_KEY")];
  const masked = maskVault(`${A} ${B}`);
  fs.chmodSync(path.join(shut.path, ".env"), 0o666);
  const said = (r: { project: string; result: string }[], name: string) => r.find((x) => x.project === name)!.result;
  ok("ключ заменён: строка в проекте обновлена, вписанное владельцем руками цело, незаписанный файл назван; старое значение остаётся под маской", () => {
    assert.deepEqual(after, [B, "API_KEY=моё-вписано-руками\n", A]);
    assert.equal(said(replaced, "own"), "обновлён");
    assert.match(said(replaced, "edited"), /изменена вручную/);
    assert.match(said(replaced, "shut"), /не записан/);
    assert.equal(masked, "[ключ] [ключ]");
  });
  const removed = await v.remove(key.id);
  ok("ключ удалён: его строки убраны из проектов, соседние и вписанные руками целы", () => {
    assert.equal(env(own), "OTHER=1\n");
    assert.equal(env(edited), "API_KEY=моё-вписано-руками\n");
    assert.match(said(removed.results, "edited"), /изменена вручную/);
  });

  const odd: Record<string, Buffer> = {
    "UTF-16": Buffer.from("\uFEFFOTHER=1\r\n", "utf16le"),
    "cp1251": Buffer.from([0x23, 0xef, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a]),
    "значение на несколько строк": Buffer.from('API_KEY="-----BEGIN\nтело\n-----END"\n'),
  };
  const next = await v.add({ name: "API_KEY", service: "ElevenLabs", value: B });
  const got: [string, string, boolean][] = [];
  for (const [what, bytes] of Object.entries(odd)) {
    const p = project(`odd-${got.length}`, bytes);
    const why = await refusal(v.grant(next.id, p, { file: ".env", replaceForeign: true }));
    got.push([what, why, fs.readFileSync(path.join(p.path, ".env")).equals(bytes)]);
  }
  ok(".env, который ядро прочитать верно не может, не переписывается: отказ, файл байт в байт прежний", () => {
    for (const [what, why, same] of got) {
      assert.notEqual(why, "принято", what);
      assert.ok(same, what);
    }
  });

  await v.setMeta(next.id, { expiresAt: "2026-12-31" });
  await v.add({ name: "ELEVEN_KEY", service: "ElevenLabs", value: C, expiresAt: "2026-12-01" });
  const find = () => v.secretFor((k) => k.service === "ElevenLabs", new Date("2026-12-27T12:00:00")) as { state: string; name?: string };
  const fresh = find();
  await v.remove(next.id);
  const old = find();
  ok("ядро само берёт только непросроченный ключ; просроченный называет, а не отправляет", () => {
    assert.deepEqual([fresh.state, fresh.name, old.state], ["ok", "API_KEY", "expired"]);
    assert.ok(!JSON.stringify(old).includes(C));
  });
}

/** Стенд двух ведущих и исполнителя: у каждого свои инструменты. */
async function desk(root: string, store: Attachments) {
  const proj = path.join(root, `proj-${fs.readdirSync(root).length}`);
  const agentDir = path.join(proj, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "TASKS.md"), "# Задачи\n\n## Сейчас\n\n## Жду\n\n## Потом\n");
  const { sessions, q } = multiSdk();
  const c = new Control({
    emit: () => undefined, projects: () => [{ id: "doc:p", name: "P", path: proj, kind: "documents", status: "active" }] as any[], ...emptyServices, settings: () => fakeSettings(),
    attachments: store, query: q, persist: false, reportGapMs: 0, agentDir, leadsFile: path.join(proj, "leads.json"), outboxFile: path.join(proj, "box.json"),
  });
  const session = async (words: string): Promise<FakeSession> => {
    const find = () => sessions.find((s) => JSON.stringify(s.contents).includes(words));
    await until(() => !!find());
    init(find()!, `s-${sessions.length}`);
    await tick();
    return find()!;
  };
  const use = async (s: FakeSession, tool: string, a: Record<string, unknown>) => (await jarvisTools(s)[tool].handler(a, {})) as { content: { text?: string }[]; isError?: boolean };
  return { c, proj, agentDir, session, use };
}

/** Модель повторила ключ своими словами: письмо и жалоба исполнителя. */
async function leaks(root: string) {
  setVaultSecrets([A, `${A}-длиннее-на-хвост`]);
  const nested = maskVault(`${A}-длиннее-на-хвост и ${A} и снова ${A}`);
  ok("маскировка: ключ, начинающийся с другого ключа, закрывается целиком, и все его повторы тоже", () => assert.equal(nested, "[ключ] и [ключ] и снова [ключ]"));
  setVaultSecrets([A]);
  const t = await desk(root, new Attachments(path.join(root, "store-leaks")));
  t.c.sendJarvis("Начнём");
  const js = await t.session("Начнём");
  const fri = t.c.createLead({ name: "Пятница", model: "claude-sonnet-5-5", projectIds: ["doc:p"] });
  const sent = await t.use(js, "tell", { to: "Пятница", text: `Ключ проекта: ${A}` });
  const w = t.c.startWorker({ projectId: "doc:p", task: "Собери форму", model: "claude-opus-5-5", mode: "default", role: "work", parentRunId: t.c.jarvis().id } as any);
  const ws = await t.session("Собери форму");
  await ws.options.mcpServers.owner.instance._registeredTools.report_problem.handler({ what: `Ключ ${A} не подходит к сервису`, tried: `повтор с ${A}`, blocks: true }, {});
  await tick();
  const letters = JSON.stringify(snap(t.c.leads.byId(fri.id)!.current()!));
  const waiting = fs.readFileSync(path.join(t.agentDir, "TASKS.md"), "utf8");
  ok("ключ не уходит письмом другому ведущему, жалобой исполнителя в ленту и строкой в «От тебя»", () => {
    assert.ok(!sent.isError);
    assert.match(letters, /Ключ проекта: \[ключ\]/);
    assert.match(waiting, /Ключ .*ключ.* не подходит/);
    for (const text of [letters, waiting, JSON.stringify(w.items)]) assert.ok(!text.includes(A));
  });
  for (const r of t.c.runs.values()) r.stop();
  await tick();
}

/** Вложения: кому видны, что с ключом внутри, что уборка вправе удалить. */
async function files(root: string) {
  setVaultSecrets([]);
  const store = new Attachments(path.join(root, "store"));
  const up = (text: string, name: string) => store.receive(Readable.from([Buffer.from(text)]), name);
  // Файл принят раньше, чем ключ попал в хранилище: на диске значение открыто
  const early = await up(`OPENAI=${A}\n`, "early.txt");
  const big = await up(`${"строка\n".repeat(60_000)}OPENAI=${A}\n`, "big.txt");
  const foreign = await up("Договор другого разговора", "deal.txt");
  setVaultSecrets([A]);
  const t = await desk(root, store);
  t.c.sendJarvis("Посмотри файлы", [early.id, big.id]);
  const js = await t.session("Посмотри файлы");
  const fri = t.c.createLead({ name: "Пятница", model: "claude-sonnet-5-5", projectIds: ["doc:p"] });
  t.c.sendLead(fri.id, "Вот договор", [foreign.id]);
  const other = await t.session("Вот договор");
  const pages = store.textPage(big.id).pages;
  const seen = [JSON.stringify(js.contents), JSON.stringify(await t.use(js, "attachment", { id: big.id, page: pages }))];
  const report = store.saveText("отчёт.md", `Итог: ${A}`);
  ok("ключ добавили позже файла: модели он закрыт и в сообщении, и на странице вложения; отчёт, который сохраняет ядро, — сразу под маской", () => {
    for (const text of seen) assert.ok(text.includes("OPENAI=[ключ]"));
    assert.ok(![...seen, fs.readFileSync(path.join(root, "store", report.id), "utf8")].some((x) => x.includes(A)));
  });

  const stranger = await t.use(js, "attachment", { id: foreign.id });
  const mine = await t.use(other, "attachment", { id: foreign.id });
  const n = t.c.runs.size;
  const handed = await t.use(js, "dispatch_worker", { project: "P", role: "work", task: "Разбери договор целиком", attachments: [foreign.id] });
  ok("вложение видно только разговору, куда его приложили: чужой ведущий его не откроет и исполнителю не передаст", () => {
    assert.ok(!JSON.stringify(stranger).includes("Договор"));
    assert.match(JSON.stringify(mine), /Договор другого разговора/);
    assert.match(handed.content[0]!.text ?? "", /^Не отправил: Вложение не найдено/);
    assert.equal(t.c.runs.size, n);
  });

  const patch = store.saveText("правки.patch", "--- a\n+++ b\n", { draft: "d1" });
  t.c.jarvis().attachmentIds.add(patch.id);
  for (const by of ["files", "attachments"]) await t.use(js, "dispatch_worker", { project: "P", role: "work", task: `Примени патч черновика в проекте (${by})`, [by]: [patch.id] });
  ok("правки консультанта исполнитель получает только по клику владельца, даже когда Джарвис запускает исполнителей сам", () => {
    assert.equal(t.c.runs.size, n);
    assert.deepEqual(t.c.jarvis().items.filter((x) => x.k === "proposal").map((x) => (x as any).state), ["open", "open"]);
  });

  const draft = await up("ещё не отправлено", "draft.txt");
  const day = 86400e3;
  const has = (m: { id: string }) => fs.existsSync(path.join(root, "store", m.id));
  const kept = [store.sweep(), has(draft), has(early)];
  const erase = code(() => store.remove(early.id));
  fs.writeFileSync(path.join(root, "store", "чужой.txt"), "не вложение");
  store.sweep({ now: Date.now() + LIMITS.unsentMs + day });
  const later = [has(draft), has(early)];
  store.sweep({ now: Date.now() + LIMITS.sentMs + day });
  ok("уборка вложений: свежее цело, через сутки уходит только неотправленное, отправленное живёт свой срок и крестиком не стирается, чужой файл в папке не тронут", () => {
    assert.deepEqual(kept, [0, true, true]);
    assert.equal(erase, 409);
    assert.deepEqual(later, [false, true]);
    assert.equal(has(early), false);
    assert.ok(fs.existsSync(path.join(root, "store", "чужой.txt")));
  });
  reply(js, say("Готово."));
  await endTurn(js);
  for (const r of t.c.runs.values()) r.stop();
  await tick();
}
