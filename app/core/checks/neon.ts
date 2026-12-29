// Консультант Neon и черновики правок: проект уходит без секретов, черновик не затирает работу владельца и не пишет наружу.
// Процесс agy подменён, модель не зовётся. Какой риск держит каждая проверка — docs/checks-risks.md.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONSULT, type Consultant, type ConsultRequest, Consultants } from "../consult.ts";
import { neon as neonOf } from "../consultants/neon/index.ts";
import { buildDraft, type DraftFile, Drafts, newDraftId } from "../drafts.ts";
import { cliEnv } from "../env.ts";
import { setPlaces } from "../folders.ts";
import { paths } from "../paths.ts";
import { setVaultSecrets } from "../redact.ts";
import { snapshot } from "../snapshot.ts";
import { code, ok } from "./kit.ts";

export async function neon() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-neon-"));
  const docs = path.join(root, "Documents"), shop = path.join(docs, "Shop"), away = path.join(root, "Elsewhere"), copies = path.join(root, "copies");
  const SECRET = "neon-test-FAKE-0000-vault-aaaa-9Zq1";
  const put = (rel: string, text = "x\n") => {
    fs.mkdirSync(path.dirname(path.join(shop, rel)), { recursive: true });
    fs.writeFileSync(path.join(shop, rel), text);
  };
  const read = (rel: string) => fs.readFileSync(path.join(shop, rel), "utf8");
  const has = (rel: string) => fs.existsSync(path.join(shop, rel));
  const tree = (dir: string) => (fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).replaceAll("\\", "/"))).sort();
  setPlaces({ projectRoots: [docs] });
  setVaultSecrets([SECRET]);
  try {
    // ---------- что уходит консультанту ----------
    const secrets = [".env", "sub/.env.production", "keys/server.pem", "sub/id_rsa", "credentials.json"];
    for (const f of ["README.md", "src/app.ts"]) put(f);
    for (const f of secrets) put(f, `FAKE=${SECRET}`);
    put("node_modules/x/index.js");
    fs.mkdirSync(away);
    fs.writeFileSync(path.join(away, "outside-secret.txt"), "x");
    fs.symlinkSync(away, path.join(shop, "link"), "junction");
    const denyOf = async () => {
      let deny: string[] = [];
      let sent = "";
      let env: Record<string, string> = {};
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin, { recursive: true });
      for (const name of ["agy", "agy.cmd"]) fs.writeFileSync(path.join(bin, name), "");
      const spawn = (_line: string, opts: any) => {
        const child: any = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter() });
        env = opts.env;
        deny = JSON.parse(fs.readFileSync(path.join(opts.cwd, "deny.json"), "utf8")).permissions.deny;
        child.stdin = {
          on: () => undefined,
          end: (s: string) => {
            sent = s;
            setTimeout(() => {
              const id = "cc83f562-1d61-4622-a19d-17576cf3a316";
              child.stdout.emit("data", Buffer.from(`${JSON.stringify({ event: "init", conversation_id: id })}\n${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Прочитал.", conversation_id: id, duration_seconds: 1, num_turns: 1 } })}\n`));
              child.emit("close", 0);
            }, 1);
          },
        };
        return child;
      };
      const program = neonOf({ spawn: spawn as any, killTree: () => undefined, dataDir: () => path.join(root, "agy-data"), env: () => cliEnv({ PATH: bin, PATHEXT: ".EXE;.CMD", USERPROFILE: root, GEMINI_API_KEY: "g", JARVIS_PORT: "1" }) });
      const r = await program.ask({ question: "Вопрос про очередь задач?", context: "", effort: "high", timeoutMs: 360e3, project: { name: "Shop", dir: shop } });
      return { deny, sent, env, r };
    };
    const n = await denyOf();
    ok("Neon читает проект без секретов: каждый файл ключей, папка-ссылка наружу и данные Jarvis закрыты, запись и команды тоже", () => {
      assert.ok(n.r.ok);
      for (const f of [...secrets, "node_modules", "link"]) assert.ok(n.deny.includes(`read_file(${path.join(shop, f)})`), f);
      for (const p of [paths.data, paths.claudeDir]) assert.ok(n.deny.includes(`read_file(${path.resolve(p)})`), p);
      for (const rule of ["command(*)", "write_file(*)", "mcp(*)"]) assert.ok(n.deny.includes(rule), rule);
      assert.ok(n.sent.includes("src/app.ts") && !n.sent.includes("server.pem") && !n.sent.includes(SECRET));
      assert.ok(!Object.keys(n.env).some((k) => /^(JARVIS_|GEMINI_)/.test(k)));
    });

    const seen: { r: ConsultRequest; files: string[] }[] = [];
    const echo: Consultant = {
      id: "echo", title: "Эхо", about: "подмена", sendsTo: "Нигде", readsProject: true, efforts: { levels: [{ id: "low", title: "Low", timeoutMs: 1000 }], default: "low" },
      available: async () => ({ ok: true }),
      ask: async (r) => (seen.push({ r, files: r.project ? tree(r.project.dir) : [] }), { ok: true, text: `Ответ с ${SECRET}`, seconds: 1 }),
    };
    put("leak.txt", `токен ${SECRET}\n`);
    let on = false;
    const cs = new Consultants({ list: [echo], prefs: () => ({ echo: { on } }), vaultProblem: () => null, file: path.join(root, "consultants.json"), copies, onChange: () => undefined, now: () => new Date(2026, 10, 22, 12) });
    const refused = await cs.ask("echo", "Какой вариант очереди выбрать?");
    const calls = seen.length;
    on = true;
    const good = await cs.ask("echo", `Вопрос про ${SECRET}, какой вариант?`, `лог ${SECRET}`, { project: { name: "Shop", dir: shop } });
    const foreign = await cs.ask("echo", "Какой вариант очереди выбрать?", "", { project: { name: "Elsewhere", dir: away } });
    ok("консультант выключен — вопрос не уходит; включён — получает копию проекта без секретов и ссылок наружу, ключ закрыт в вопросе и в ответе", () => {
      assert.deepEqual([refused.result.ok, calls], [false, 0]);
      assert.deepEqual(seen[0]!.files, ["README.md", "src/app.ts"]);
      assert.ok(!JSON.stringify([seen[0]!.r, good]).includes(SECRET) && seen[0]!.r.question.includes("[ключ]"));
      assert.deepEqual([foreign.result.ok, seen.length], [false, 1]);
      assert.ok(!fs.existsSync(copies) || !tree(copies).length);
    });

    // ---------- кому и когда вопрос не уходит ----------
    const talks: string[] = [], dropped: string[] = [];
    const [prefs, conversation]: [Record<string, any>, string] = [{ echo: { on: true, dailyCap: 2 }, twin: { on: true } }, "conv-aaaa-0001"];
    let locked: string | null = null;
    let day = Date.parse("2026-12-20T10:00:00Z");
    const talker = (id: string): Consultant => ({
      ...echo, id, title: id, conversations: { forget: (c) => void dropped.push(c) }, draft: async () => assert.fail("черновик не разрешали"),
      ask: async (q) => (talks.push(`${id} ${q.conversation ?? "новый"}`), { ok: true, text: "ответ", seconds: 1, conversation: q.conversation ?? conversation }),
    });
    const make = () => new Consultants({ list: [talker("echo"), talker("twin")], prefs: () => prefs, vaultProblem: () => locked, file: path.join(root, "talks.json"), copies, onChange: () => undefined, now: () => new Date(day) });
    const Q = "Какой вариант очереди выбрать?";
    let desk = make();
    const answer = async (id: string, o: Record<string, unknown> = {}, q = Q) => {
      const x = await desk.ask(id, q, "", o as any);
      return x.result.ok ? "ответ" : x.result.code;
    };
    const no: Record<string, unknown> = { "утренний обход": await answer("echo", { morning: true }), "с проектом в обходе": await answer("echo", { morning: true, project: { name: "Shop", dir: shop } }) };
    locked = "Хранилище закрыто";
    no["ключи нечем закрыть"] = await answer("echo");
    locked = null;
    no["слишком длинный"] = await answer("echo", {}, "я".repeat(CONSULT.question + 1));
    no["папка выше проекта"] = await answer("echo", { project: { name: "Docs", dir: docs } });
    no["черновики не включены"] = (desk.draft("echo", "Поправь корзину целиком", "", { project: { name: "Shop", dir: shop } } as any) as any).refused?.result.code;
    const quiet = talks.length;
    const first = [await answer("echo"), await answer("echo", { conversation })];
    const foreignTalk = [await answer("twin", { conversation }), await answer("twin", { conversation: "someone-0001" }), await answer("twin", { conversation: "../../x" })];
    desk = make(); // ядро перезапустилось: потолок за день помнит файл
    no["потолок владельца за день"] = await answer("echo");
    ok("вопрос консультанту не уходит в обходе, без маскировки, сверх потолка владельца, с папкой шире проекта; чужой разговор продолжить нельзя", () => {
      assert.deepEqual(no, { "утренний обход": "morning", "с проектом в обходе": "morning", "ключи нечем закрыть": "vault", "слишком длинный": "too-long", "папка выше проекта": "project", "черновики не включены": "off", "потолок владельца за день": "daily-cap" });
      assert.equal(quiet, 0);
      assert.deepEqual(first, ["ответ", "ответ"]);
      assert.deepEqual(foreignTalk, ["conversation", "conversation", "conversation"]);
      assert.deepEqual(talks, ["echo новый", "echo conv-aaaa-0001"]);
    });

    const early = [...dropped];
    day += CONSULT.conversationTtlMs + 60e3;
    desk.sweep();
    ok("старый разговор с консультантом убирается через сутки, и только тот, который создал сам Jarvis", () => assert.deepEqual([early, dropped], [[], [conversation]]));

    // Проект под git: секрет может быть уже закоммичен, а ссылка наружу видна git как обычная папка
    const repo = path.join(docs, "Repo");
    const git = (...a: string[]) => spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { windowsHide: true, encoding: "utf8" }).stdout;
    for (const [f, text] of Object.entries({ "a.txt": "a\n", ".env": "K=1\n", "keys/id_rsa": "x\n", ".agents/hooks.json": "{}", ".gitignore": "скрыто.txt\n", "скрыто.txt": "x\n" })) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), text);
    }
    git("init", "-q");
    git("add", "-f", "a.txt", ".env", "keys/id_rsa", ".agents/hooks.json", ".gitignore");
    git("commit", "-qm", "x");
    fs.writeFileSync(path.join(repo, "a.txt"), "правка\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "new\n");
    fs.symlinkSync(away, path.join(repo, "linked"), "junction");
    const status = git("status", "--porcelain");
    const copy = path.join(copies, "Repo");
    const shot = await snapshot(repo, copy, cliEnv());
    const blind = await snapshot(repo, path.join(copies, "Blind"), { PATH: path.join(root, "пусто") });
    ok("копия проекта под git: рабочее состояние без закоммиченных секретов, папок хуков и чужой папки за ссылкой; репозиторий не изменён; git молчит — отказ, а не обход в обход правил", () => {
      assert.ok(!("problem" in shot));
      assert.deepEqual(tree(copy).sort(), [".gitignore", "a.txt", "new.txt"]);
      assert.equal(fs.readFileSync(path.join(copy, "a.txt"), "utf8"), "правка\n");
      assert.equal(git("status", "--porcelain"), status);
      assert.ok("problem" in blind && !fs.existsSync(path.join(copies, "Blind")));
    });
    fs.rmdirSync(path.join(repo, "linked"));
    fs.rmdirSync(path.join(shop, "link"));

    // ---------- черновик правок ----------
    put("src/greet.js", "Hello\n");
    put("src/cart.js", "sum\r\nend\r\n");
    put("old.txt", "старое\n");
    const built = buildDraft(shop, [
      { path: "src/greet.js", action: "replace", find: "Hello", replace: "Привет" },
      { path: "src/cart.js", action: "replace", find: "sum\nend", replace: "total\nend" },
      { path: "docs/NOTE.md", action: "create", content: "Проба\n" },
      { path: "old.txt", action: "delete" },
    ]) as { files: DraftFile[] };
    const store = new Drafts(path.join(root, "drafts"));
    const draft = () => store.create({ id: newDraftId(), consultant: "pen", title: "Перо", projectId: "doc:shop", project: "Shop", dir: shop, task: "Т", summary: "С", files: built.files } as any).id;
    const problem = (id: string, act: "apply" | "revert") => {
      const r = store.write(id, act);
      return "problem" in r ? r.problem : "";
    };
    const state = () => [read("src/greet.js"), read("src/cart.js"), has("old.txt"), has("docs/NOTE.md")];
    const before = state();
    const id = draft();
    const applied = [problem(id, "apply"), ...state()];
    put("src/greet.js", "Привет\n// моё\n");
    const late = [problem(id, "revert"), read("src/greet.js")];
    put("src/greet.js", "Привет\n");
    const reverted = [problem(id, "revert"), ...state()];
    ok("черновик по клику ложится целиком, откат возвращает проект как был; доработанное владельцем откат не затирает", () => {
      assert.deepEqual(applied, ["", "Привет\n", "total\r\nend\r\n", false, true]);
      assert.match(late[0]!, /изменён после применения/);
      assert.equal(late[1], "Привет\n// моё\n");
      assert.deepEqual(reverted, ["", ...before]);
    });
    const [twice, dropped2] = [draft(), draft()];
    store.write(twice, "apply");
    store.decline(dropped2);
    const wrong = [() => store.write(twice, "apply"), () => store.decline(twice), () => store.write(dropped2, "apply"), () => store.write(dropped2, "revert")].map((f) => code(f));
    store.write(twice, "revert");
    ok("черновик не применяется дважды, отклонённый не ложится и не откатывается", () => assert.deepEqual([wrong, state()], [[409, 409, 409, 409], before]));
    put("src/cart.js", "sum\r\nend\r\n// моё\r\n");
    const changed = problem(draft(), "apply");
    const kept = state();
    put("src/cart.js", "sum\r\nend\r\n");
    fs.rmSync(path.join(shop, "docs"), { recursive: true, force: true });
    fs.symlinkSync(away, path.join(shop, "docs"), "junction");
    const viaLink = problem(draft(), "apply");
    ok("владелец поправил файл после снимка или на пути папка-ссылка наружу — черновик не пишет ничего", () => {
      assert.match(changed, /^src\/cart\.js изменён после снимка$/);
      assert.deepEqual(kept, ["Hello\n", "sum\r\nend\r\n// моё\r\n", true, false]);
      assert.match(viaLink, /ссылка или соединение/);
      assert.deepEqual([read("src/greet.js"), fs.readdirSync(away)], ["Hello\n", ["outside-secret.txt"]]);
      for (const p of ["../x.txt", "C:/x.txt", ".git/config", ".env", ".agents/hooks.json"]) assert.ok("problem" in buildDraft(shop, [{ path: p, action: "create", content: "x" }]), p);
    });
  } finally {
    setVaultSecrets([]);
    setPlaces({});
    fs.rmSync(root, { recursive: true, force: true });
  }
}
