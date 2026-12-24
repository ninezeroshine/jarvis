// Хранилище ключей и .env, вложения и картинки, голосовой ввод.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { HistoryIndex } from "../history.ts";
import { maskDeep, maskVault, redact, setVaultSecrets } from "../redact.ts";
import { daysToExpiry, daysUntil } from "../../web/src/lib/days.ts";
import { badValue, getVar, gitProblem, multilineVar, removeVar, setVar } from "../envfile.ts";
import { Vault, claimLock, daysLeft, dpapi, expiryText, keysApi, releaseLock } from "../vault.ts";
import { spawnSync } from "node:child_process";
import { Control, messageText } from "../control.ts";
import { Attachments, LIMITS, decodeText, imageSize, pdfFacts, safeName, sniff, validId } from "../attachments.ts";
import { VOICE } from "../voice.ts";
import { attachmentRoutes, voiceRoutes } from "../routes/attachments.ts";
import { insertAt } from "../../web/src/lib/insert.ts";
import { readPage } from "../transcript.ts";
import { Readable } from "node:stream";
import { turnTrouble } from "../runner.ts";
import { tidyMemory } from "../memory.ts";
import { writePage } from "../pages.ts";
import { inspectPolicy, jarvisPolicy, ownerGateReason } from "../policy.ts";
import { paths } from "../paths.ts";
import path from "node:path";
import { askRoutes, endTurn, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, snap, tick } from "./kit.ts";

export async function security() {
  // ---------- Архив заметок: значение хранилища ключей не уходит в файлы, которые пишет ядро ----------
  {
    const mem = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-mem-vault-"));
    const KEY = "sk-notes-archive-0123456789";
    const AUTO = "# P\n\n<!-- jarvis:auto — этот блок пересобирает app/core/pages.ts; правки внутри пропадут -->\n<!-- /jarvis:auto -->\n\n";
    fs.mkdirSync(path.join(mem, "projects"));
    const long = Array.from({ length: 8 }, (_, i) => `- 2026-11-1${i} [вывод] ${"пересказ ".repeat(60)}${i === 0 ? KEY : ""}`).join("\n");
    fs.writeFileSync(path.join(mem, "projects", "p.md"), `${AUTO}## Заметки Джарвиса\n\n- 2026-11-20 [вывод] Ключ ${KEY} попал в заметку.\n${long}\n`);
    fs.writeFileSync(path.join(mem, "TASKS.md"), `## Сделано\n\n- [x] **Ключ ${KEY} сменить** — 2026-10-01\n`);
    const broken = path.join(mem, "projects", "broken.md");
    fs.writeFileSync(broken, `# B\n\nСтраница без меток, ключ ${KEY}\n`);
    const warn = console.warn;
    console.warn = () => undefined;
    setVaultSecrets([KEY]);
    try {
      tidyMemory(mem);
      writePage(broken, "B", "<!-- jarvis:auto — этот блок пересобирает app/core/pages.ts; правки внутри пропадут -->\n<!-- /jarvis:auto -->", path.join(mem, "archive"));
    } finally {
      setVaultSecrets([]);
      console.warn = warn;
    }
    ok("уборка памяти и сборщик: копия перед переносом в слои, ушедшее из хроники, убранные задачи и копия испорченной страницы пишутся в agent/ с закрытыми значениями хранилища", () => {
      const before = fs.readFileSync(path.join(mem, "archive", "notes", "before-layers.md"), "utf8");
      const gone = fs.readFileSync(path.join(mem, "archive", "notes", "p.md"), "utf8");
      const done = fs.readdirSync(path.join(mem, "archive")).filter((f) => f.startsWith("tasks-done-")).map((f) => fs.readFileSync(path.join(mem, "archive", f), "utf8")).join("");
      const pages = fs.readdirSync(path.join(mem, "archive", "pages")).map((f) => fs.readFileSync(path.join(mem, "archive", "pages", f), "utf8")).join("");
      for (const s of [before, gone, done, pages]) assert.ok(!s.includes(KEY) && s.includes("[ключ]"), s.slice(0, 80));
      assert.ok(before.includes("Ключ [ключ] попал в заметку"));
    });
    fs.rmSync(mem, { recursive: true, force: true });
  }

  // ---------- Хранилище ключей: .env по строке, git, шифрование, маршруты, инструменты Джарвиса ----------
  {
    ok(".env: пустой файл, файл без перевода строки в конце, BOM и CRLF сохраняются", () => {
      assert.equal(setVar("", "API_KEY", "abc"), "API_KEY=abc\n");
      assert.equal(setVar("A=1", "B", "x"), "A=1\nB=x\n");
      assert.equal(setVar("﻿A=1\r\nB=2\r\n", "B", "new"), "﻿A=1\r\nB=new\r\n");
      assert.equal(setVar("﻿A=1\r\n", "C", "z"), "﻿A=1\r\nC=z\r\n");
      assert.equal(removeVar("﻿A=1\r\nB=2\r\n", "A").text, "﻿B=2\r\n");
    });
    ok(".env: похожие имена, комментарий и export не путаются; дубли сводятся в одну строку", () => {
      const t = "NAME_X=1\nX_NAME=2\n# NAME=old\nexport NAME=3\n";
      assert.equal(getVar(t, "NAME"), "3");
      assert.equal(setVar(t, "NAME", "v"), "NAME_X=1\nX_NAME=2\n# NAME=old\nNAME=v\n");
      assert.equal(removeVar(t, "NAME").text, "NAME_X=1\nX_NAME=2\n# NAME=old\n");
      assert.equal(setVar("NAME=a\nX=1\nNAME=b\n", "NAME", "v"), "NAME=v\nX=1\n");
      assert.equal(getVar("NAME= value # comment\n", "NAME"), "value");
      assert.equal(getVar("A=1\n", "NAME"), null);
    });
    ok(".env: записанное читается обратно тем же значением (#, пробел, $, кавычка, обратный слэш)", () => {
      for (const v of ["a#b", "a b", "$HOME/x", 'q"x', "back\\slash", "sk-ant-abc_123", "x=y==", "a #b"]) assert.equal(getVar(setVar("", "K", v), "K"), v, v);
      assert.ok(badValue("a\nb") && badValue("it's") && badValue(""));
      assert.equal(badValue("ok-value"), null);
    });

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-vault-"));
    const git = (dir: string, ...args: string[]) => spawnSync("git", ["-C", dir, ...args], { windowsHide: true, encoding: "utf8" });
    const mk = (name: string) => {
      const d = path.join(root, name);
      fs.mkdirSync(d, { recursive: true });
      return d;
    };
    const noGit = mk("nogit");
    const ignored = mk("ignored");
    git(ignored, "init", "-q");
    fs.writeFileSync(path.join(ignored, ".gitignore"), ".env*\n");
    const open_ = mk("open");
    git(open_, "init", "-q");
    const tracked = mk("tracked");
    git(tracked, "init", "-q");
    fs.writeFileSync(path.join(tracked, ".env"), "A=1\n");
    git(tracked, "add", ".env");
    fs.writeFileSync(path.join(tracked, ".gitignore"), ".env\n");
    const broken = mk("broken");
    fs.mkdirSync(path.join(broken, ".git")); // .git есть, а git его не понимает
    ok("git: сбой git при наличии .git — отказ, а не «без git»", () => assert.match(gitProblem(broken, ".env") ?? "", /git не ответил/));
    ok("git: без репозитория можно, закрытый .gitignore — можно, не закрытый и уже в git — отказ", () => {
      assert.equal(gitProblem(noGit, ".env"), null);
      assert.equal(gitProblem(ignored, ".env"), null);
      assert.match(gitProblem(open_, ".env") ?? "", /не закрыт \.gitignore/);
      assert.match(gitProblem(tracked, ".env") ?? "", /уже отслеживается/);
    });

    // DPAPI: один настоящий вызов на выдуманных байтах, дальше — подмена
    const probe = Buffer.from("jarvis-dpapi-probe-0123456789abcdef");
    const wrapped = await dpapi.protect(probe);
    const back = await dpapi.unprotect(wrapped);
    ok("DPAPI CurrentUser: завернул и развернул обратно через powershell.exe", () => {
      assert.ok(!wrapped.equals(probe));
      assert.ok(back.equals(probe));
    });
    const fake = { protect: async (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)), unprotect: async (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)) };

    const SECRET = "sk-test-FAKE-0000-aaaa-bbbb-cccc-9Zq1";
    const SECRET2 = "sk-test-FAKE-1111-dddd-eeee-ffff-7Wx2";
    const vfile = path.join(root, "data", "vault.json");
    const v = new Vault(vfile, fake);
    await v.open();
    ok("без файла хранилище пустое и файл не создаётся", () => assert.deepEqual([v.state, fs.existsSync(vfile)], ["empty", false]));
    const proj = (id: string, dir: string) => ({ id: `doc:${id}`, name: id, path: dir, kind: "documents" }) as any;
    const projs = [proj("Alpha", ignored), proj("Beta", open_), proj("Gamma", noGit)];
    const outDir = mk("downloads");
    const api = (method: string, p: string, b: Record<string, unknown> = {}) => keysApi({ vault: v, projects: () => projs, exportDir: outDir }, method, p, b);
    const answers: string[] = [];
    const call = async (method: string, p: string, b: Record<string, unknown> = {}) => {
      try {
        const r = await api(method, p, b);
        answers.push(JSON.stringify(r));
        return r as any;
      } catch (e) {
        answers.push(JSON.stringify({ error: (e as Error).message, code: (e as any).code }));
        return { error: (e as Error).message, code: (e as any).code };
      }
    };

    const added = await call("POST", "/api/keys", { name: "OPENAI_API_KEY", service: "OpenAI", label: "личный", value: SECRET });
    const badQuote = await call("POST", "/api/keys", { name: "X_KEY", value: "it's-secret-value" });
    const badShort = await call("POST", "/api/keys", { name: "X_KEY", value: "status" });
    const badDollar = await call("POST", "/api/keys", { name: "X_KEY", value: "abc$HOME-xyz-123456" });
    const list1 = await call("GET", "/api/keys");
    const noTail = await v.list(false);
    ok("добавление: на диске шифротекст, в ответах нет значения, хвост из 4 символов — только панели", () => {
      assert.equal(added.key.name, "OPENAI_API_KEY");
      assert.equal(added.key.tail, SECRET.slice(-4));
      assert.ok(!fs.readFileSync(vfile, "utf8").includes(SECRET));
      assert.equal(list1.keys.length, 1);
      assert.equal(noTail[0]!.tail, undefined);
      assert.match(badQuote.error, /одинарной кавычкой/);
      assert.ok(!badQuote.error.includes("it's-secret"));
    });
    ok("значение короче 12 символов и значение со знаком $ — отказ с объяснением", () => {
      assert.match(badShort.error, /короче 12 символов/);
      assert.match(badDollar.error, /знаком \$/);
      assert.ok(!badDollar.error.includes("HOME-xyz"));
    });
    ok("redact маскирует точное значение ключа из хранилища", () => assert.equal(redact(`итог: ${SECRET} конец`), "итог: [ключ] конец"));
    // Значение, совпадающее с именем поля, и длинное число: маскируются только строковые значения, JSON цел
    setVaultSecrets(["lastActivity", "123456789012", SECRET]);
    const masked = JSON.parse(JSON.stringify(maskDeep({ lastActivity: "lastActivity и ещё", n: 123456789012, list: [`x ${SECRET}`], at: new Date(0) })));
    ok("маскировка ответов ядра: имена полей и числа целы, строковые значения замаскированы, Date сериализуется как раньше", () =>
      assert.deepEqual(masked, { lastActivity: "[ключ] и ещё", n: 123456789012, list: ["x [ключ]"], at: "1970-01-01T00:00:00.000Z" }));
    {
      // Запись не проходит: на месте файла хранилища — папка
      const file = path.join(root, "data-full", "vault.json");
      const full = new Vault(file, fake);
      await full.open();
      const block = () => fs.mkdirSync(file, { recursive: true });
      const free = () => fs.rmdirSync(file);
      block();
      const refused = await full.add({ name: "FULL_KEY", value: SECRET }).then(() => null, (e: Error) => e);
      const afterRefusal = [full.state, (await full.list(true)).length];
      free();
      await full.add({ name: "FULL_KEY", value: SECRET });
      const once = (await full.list(true)).map((k) => k.name);
      const envDir = mk("full-env");
      fs.writeFileSync(path.join(envDir, ".gitignore"), ".env\n");
      const kept = `${file}.kept`;
      fs.renameSync(file, kept);
      block();
      await full.setMeta("FULL_KEY", { name: "OTHER_NAME" }).catch(() => undefined);
      await full.replace("FULL_KEY", SECRET2, true).catch(() => undefined);
      await full.remove("FULL_KEY").catch(() => undefined);
      free();
      fs.renameSync(kept, file);
      const left = (await full.list(true)).map((k) => [k.name, k.tail]);
      ok("хранилище не записалось — память как на диске: повтор добавления не заводит второй ключ, имя, значение и сам ключ прежние", () => {
        assert.ok(refused);
        assert.deepEqual(afterRefusal, ["empty", 0]);
        assert.deepEqual(once, ["FULL_KEY"]);
        assert.deepEqual(left, [["FULL_KEY", SECRET.slice(-4)]]);
      });
      setVaultSecrets([SECRET]);
    }
    const reopened = new Vault(vfile, fake);
    await reopened.open();
    const reopenedList = await reopened.list(true);
    ok("шифрование туда-обратно: новое ядро открывает файл тем же мастер-ключом", () => {
      assert.equal(reopened.state, "ready");
      assert.equal(reopenedList[0]!.tail, SECRET.slice(-4));
    });

    // Выдача: .env.local приоритетнее .env; чужая строка — только с подтверждением
    const local = path.join(ignored, ".env.local");
    fs.writeFileSync(local, "﻿OTHER=1\r\nOPENAI_API_KEY=foreign-value\r\n");
    const pv = await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Alpha", preview: true });
    const noConfirm = await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Alpha" });
    const unchanged = fs.readFileSync(local, "utf8");
    const granted = await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Alpha", replaceForeign: true });
    const afterGrant = await v.list(true);
    ok("выдача: .env.local по умолчанию, чужая переменная без подтверждения не перезаписывается, BOM и CRLF целы", () => {
      assert.deepEqual([pv.plan.file, pv.plan.existing, pv.plan.problem], [".env.local", "foreign", null]);
      assert.equal(noConfirm.code, 409);
      assert.equal(unchanged, "﻿OTHER=1\r\nOPENAI_API_KEY=foreign-value\r\n");
      assert.equal(granted.result, "существующая строка заменена");
      assert.equal(fs.readFileSync(local, "utf8"), `﻿OTHER=1\r\nOPENAI_API_KEY=${SECRET}\r\n`);
      assert.equal(afterGrant[0]!.grants[0]!.status, "ok");
    });
    const exposed = await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Beta" });
    const outsider = await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Nope" });
    ok("выдача: файл не закрыт от git — отказ с причиной; проект не из списка ядра — 404", () => {
      assert.equal(exposed.code, 409);
      assert.match(exposed.error, /не закрыт \.gitignore/);
      assert.ok(!fs.existsSync(path.join(open_, ".env")));
      assert.equal(outsider.code, 404);
    });

    // Ручная правка: статус «изменён», отзыв строку не трогает
    fs.writeFileSync(local, "﻿OTHER=1\r\nOPENAI_API_KEY=hand-edited\r\n");
    const st = (await v.list(true))[0]!.grants[0]!.status;
    const rv = await call("POST", "/api/keys/grants/revoke", { keyId: added.key.id, projectId: "doc:Alpha" });
    ok("строка, изменённая вручную: статус «изменён», отзыв её не трогает и говорит об этом", () => {
      assert.equal(st, "changed");
      assert.match(rv.results[0].result, /изменена вручную/);
      assert.match(fs.readFileSync(local, "utf8"), /hand-edited/);
    });

    // Статусы выдачи: строка пропала, файла нет, файл больше не закрыт от git
    fs.writeFileSync(local, "OTHER=1\n");
    await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Alpha" });
    fs.writeFileSync(local, "OTHER=1\n");
    const stMissing = (await v.list(true))[0]!.grants[0]!.status;
    fs.rmSync(local);
    const stNoFile = (await v.list(true))[0]!.grants[0]!.status;
    fs.writeFileSync(local, `OPENAI_API_KEY=${SECRET}\n`);
    fs.writeFileSync(path.join(ignored, ".gitignore"), "node_modules\n");
    const stExposed = (await v.list(true))[0]!.grants[0]!;
    fs.writeFileSync(path.join(ignored, ".gitignore"), ".env*\n");
    ok("статусы выдачи: строка пропала, файла нет, файл больше не закрыт от git — с причиной", () => {
      assert.deepEqual([stMissing, stNoFile, stExposed.status], ["missing", "no-file", "exposed"]);
      assert.match(stExposed.problem ?? "", /не закрыт \.gitignore/);
    });
    await call("POST", "/api/keys/grants/revoke", { keyId: added.key.id, projectId: "doc:Alpha" });

    // Замена значения во всех выдачах
    fs.writeFileSync(local, "﻿OTHER=1\r\n");
    await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Alpha" });
    await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Gamma" });
    const rep = await call("POST", `/api/keys/${added.key.id}/value`, { value: SECRET2, updateGrants: true });
    ok("замена значения: обе выдачи обновлены, старое значение больше не маскируется, новое — да", () => {
      assert.deepEqual(rep.results.map((r: any) => r.result), ["обновлён", "обновлён"]);
      assert.equal(getVar(fs.readFileSync(local, "utf8"), "OPENAI_API_KEY"), SECRET2);
      assert.equal(getVar(fs.readFileSync(path.join(noGit, ".env"), "utf8"), "OPENAI_API_KEY"), SECRET2);
      assert.equal(redact(SECRET2), "[ключ]");
    });

    // Один .env не записать («только чтение»): остальные проекты и само хранилище обрабатываются, значение не теряется
    {
      const dirs = ["ro1", "ro2", "ro3"].map(mk);
      const three = dirs.map((d, i) => proj(`Ro${i + 1}`, d));
      const rv = new Vault(path.join(root, "data-ro", "vault.json"), fake);
      await rv.open();
      const A = "sk-test-FAKE-ro00-aaaa-bbbb-0001";
      const B = "sk-test-FAKE-ro00-aaaa-bbbb-0002";
      const k = await rv.add({ name: "RO_KEY", value: A });
      for (const p of three) await rv.grant(k.id, p);
      const files = dirs.map((d) => path.join(d, ".env"));
      const vals = () => files.map((f) => getVar(fs.readFileSync(f, "utf8"), "RO_KEY"));
      fs.chmodSync(files[1]!, 0o444);
      try {
        const res = (await rv.replace(k.id, B, true)).map((r) => r.result);
        const after = [vals(), (await rv.list(false))[0]!.grants.map((g) => g.status)];
        const back = await rv.revoke(k.id, "doc:Ro2");
        const kept = rv.grantsOf(k.id, "doc:Ro2").length;
        const gone = (await rv.remove(k.id)).results.map((r) => r.result);
        const none = (await rv.list(false)).length;
        ok("незаписываемый .env: замена и удаление ключа доходят до конца, у такого файла сказано, что он не тронут", () => {
          assert.equal(res[0], "обновлён");
          assert.match(res[1]!, /файл не записан \((?:EPERM|EACCES)\) — не трогал/);
          assert.equal(res[2], "обновлён");
          assert.deepEqual(after, [[B, A, B], ["ok", "old", "ok"]]);
          assert.match(back[0]!.result, /строка с ключом осталась/);
          assert.equal(kept, 1); // отзыв можно повторить
          assert.deepEqual([gone[0], gone[2], none], ["строка убрана", "строка убрана", 0]);
          assert.match(gone[1]!, /не записан/);
          assert.deepEqual(vals(), [null, A, null]);
        });
        const again = await rv.add({ name: "RO_KEY", value: A });
        const refused = (await rv.grant(again.id, three[1]!).then(() => null, (e: any) => e)) as any;
        const same = refused === null; // то же значение уже в файле — писать нечего
        fs.chmodSync(files[1]!, 0o666);
        const multi = `A=1\nRO_KEY="-----BEGIN X-----\nline1\n-----END X-----"\nZ=2\n`;
        fs.writeFileSync(files[0]!, multi);
        const plan = rv.plan(again.id, three[0]!);
        const denied = (await rv.grant(again.id, three[0]!, { replaceForeign: true }).catch((e: any) => e)) as any;
        ok("многострочное значение в .env: выдача отказывает до записи и просит заменить вручную; однострочное в кавычках — нет", () => {
          assert.equal(same, true);
          assert.match(plan.problem ?? "", /многострочное — замени его вручную/);
          assert.equal(denied.code, 409);
          assert.equal(fs.readFileSync(files[0]!, "utf8"), multi);
          for (const [t, want] of [['K="a\nb"', true], ["K='a\nb'", true], ['K="a\\"\nb"', true], ['K="a b" # c', false], ["K='a'", false], ["K=a\"b", false], ["K=", false], ['OTHER="a\nb"\nK=1', false]] as [string, boolean][])
            assert.equal(multilineVar(t, "K"), want, t);
        });
        await rv.remove(again.id);
      } finally {
        fs.chmodSync(files[1]!, 0o666);
        await v.open(); // вернуть маскировку основного хранилища
      }
    }

    // Резервная копия: файл на диск, наружу только путь; восстановление в новое хранилище
    const shortPw = await call("POST", "/api/keys/export", { password: "short" });
    const exp = await call("POST", "/api/keys/export", { password: "correct horse battery" });
    // Замена без обновления проектов: в файлах прежнее значение — оно своё, переживает перезапуск ядра
    const keep = await call("POST", `/api/keys/${added.key.id}/value`, { value: SECRET, updateGrants: false, expiresAt: "2030-01-31" });
    setVaultSecrets([]);
    const afterRestart = new Vault(vfile, fake);
    await afterRestart.open();
    const oldStatus = (await afterRestart.list(true))[0]!.grants.map((g) => g.status);
    const maskedOld = maskVault(SECRET2);
    await v.open(); // вернуть маскировку живого хранилища (open перечитывает файл)
    const revOld = await call("POST", "/api/keys/grants/revoke", { keyId: added.key.id, projectId: "doc:Gamma" });
    const SECRET3 = "sk-test-FAKE-2222-gggg-hhhh-iiii-5Rt8";
    const rep3 = await call("POST", `/api/keys/${added.key.id}/value`, { value: SECRET3, updateGrants: true });
    ok("прежнее значение: хранится зашифрованным и после перезапуска маскируется, видно как «старое значение», отзыв и замена считают его своим", () => {
      assert.match(keep.results[0].result, /осталось прежнее значение/);
      assert.deepEqual(oldStatus, ["old", "old"]);
      assert.equal(maskedOld, "[ключ]");
      assert.ok(!fs.readFileSync(vfile, "utf8").includes(SECRET2));
      assert.match(revOld.results[0].result, /строка с прежним значением убрана/);
      assert.equal(getVar(fs.readFileSync(path.join(noGit, ".env"), "utf8"), "OPENAI_API_KEY"), null);
      assert.deepEqual(rep3.results.map((r: any) => r.result), ["обновлён"]);
      assert.equal(getVar(fs.readFileSync(local, "utf8"), "OPENAI_API_KEY"), SECRET3);
    });
    // Ручная правка поверх прежнего значения по-прежнему чужая
    fs.writeFileSync(local, "OPENAI_API_KEY=hand-edited-again-0001\n");
    const revHand = await call("POST", "/api/keys/grants/revoke", { keyId: added.key.id, projectId: "doc:Alpha" });
    ok("строку, реально изменённую руками, отзыв не трогает и называет", () => {
      assert.match(revHand.results[0].result, /изменена вручную/);
      assert.match(fs.readFileSync(local, "utf8"), /hand-edited-again/);
    });
    // Файл не в UTF-8: отказ, файл не тронут
    fs.writeFileSync(local, Buffer.from("﻿OTHER=1\r\n", "utf16le"));
    const utf16 = fs.readFileSync(local);
    const badEnc = await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Alpha" });
    ok(".env в UTF-16: выдача отказывает с понятной причиной и не портит файл", () => {
      assert.equal(badEnc.code, 409);
      assert.match(badEnc.error, /не в кодировке UTF-8/);
      assert.ok(fs.readFileSync(local).equals(utf16));
    });
    // cp1251: «КЛЮЧ=1» в однобайтовой кодировке — не UTF-8, отказ
    fs.writeFileSync(local, Buffer.from([0xca, 0xcb, 0xde, 0xd7, 0x3d, 0x31, 0x0a]));
    const cp1251 = fs.readFileSync(local);
    const badCp = await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Alpha" });
    ok(".env в cp1251: выдача отказывает с понятной причиной и не портит файл", () => {
      assert.match(badCp.error, /не в кодировке UTF-8/);
      assert.ok(fs.readFileSync(local).equals(cp1251));
    });
    fs.writeFileSync(local, "OTHER=1\n");
    // Один экземпляр: живой чужой процесс держит хранилище, мёртвый признак перехватывается
    const lockFile = path.join(root, "data", "vault.lock");
    fs.writeFileSync(lockFile, String(process.ppid));
    const busy = claimLock(lockFile);
    fs.writeFileSync(lockFile, "2147483640");
    const stale = claimLock(lockFile);
    const lockOwner = fs.readFileSync(lockFile, "utf8");
    releaseLock(lockFile);
    const second = new Vault(vfile, fake);
    second.block("Хранилище ключей уже открыто другим ядром Jarvis (процесс 1).");
    await second.open();
    const secondGet = (await keysApi({ vault: second, projects: () => projs, exportDir: outDir }, "GET", "/api/keys", {}).catch((e: any) => e)) as any;
    const secondImport = await second.importFrom("{}", "x").catch((e: Error) => e.message);
    ok("второе ядро: признак живого процесса — хранилище не открывается, маршруты и импорт отказывают, файл первого цел; мёртвый признак перехватывается", () => {
      assert.deepEqual(busy, { ok: false, pid: process.ppid });
      assert.deepEqual(stale, { ok: true });
      assert.equal(lockOwner, String(process.pid));
      assert.ok(!fs.existsSync(lockFile));
      assert.equal(second.state, "locked");
      assert.deepEqual([secondGet.code, /другим ядром/.test(secondGet.message)], [409, true]);
      assert.match(String(secondImport), /другим ядром/);
      assert.ok(fs.existsSync(vfile));
    });
    // Срок действия: дата открыто, правка без значения, мусор — отказ, срочные наверху
    const meta = await call("POST", `/api/keys/${added.key.id}/meta`, { expiresAt: "2030-02-28" });
    const metaBad = await call("POST", `/api/keys/${added.key.id}/meta`, { expiresAt: "2030-02-30" });
    const metaVal = await call("POST", `/api/keys/${added.key.id}/meta`, { expiresAt: null, value: "sk-test-FAKE-should-not-apply-1" });
    const after = await v.list(true);
    ok("срок: правится отдельным маршрутом без значения, несуществующая дата — отказ, null — без срока; дата лежит открыто", () => {
      assert.deepEqual(meta, { name: "OPENAI_API_KEY", service: "OpenAI", label: "личный", expiresAt: "2030-02-28" });
      assert.match(metaBad.error, /ГГГГ-ММ-ДД/);
      assert.equal(metaVal.expiresAt, null);
      assert.equal(after[0]!.tail, SECRET3.slice(-4));
      assert.equal(after[0]!.expiresAt, null);
    });
    // Правка метаданных: имя, сервис, метка одной формой; выдачи держатся за id, имя в .env проекта не меняется
    await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Gamma" });
    const badName = await call("POST", `/api/keys/${added.key.id}/meta`, { name: "1 bad name", label: "не применится" });
    const renamed = await call("POST", `/api/keys/${added.key.id}/meta`, { name: "OPENAI_MAIN", service: "OpenAI Platform", label: "основной" });
    const afterRename = (await v.list(true))[0]!;
    ok("«Изменить»: плохое имя — отказ без частичных правок; переименование сохраняет выдачи и строку в .env", () => {
      assert.match(badName.error, /латиница/);
      assert.deepEqual(renamed, { name: "OPENAI_MAIN", service: "OpenAI Platform", label: "основной", expiresAt: null });
      assert.deepEqual([afterRename.name, afterRename.tail, afterRename.grants.map((g) => `${g.project}:${g.varName}:${g.status}`)], ["OPENAI_MAIN", SECRET3.slice(-4), ["Gamma:OPENAI_API_KEY:ok"]]);
      assert.equal(getVar(fs.readFileSync(path.join(noGit, ".env"), "utf8"), "OPENAI_API_KEY"), SECRET3);
    });
    await call("POST", `/api/keys/${added.key.id}/meta`, { name: "OPENAI_API_KEY", service: "OpenAI", label: "личный" });
    await call("POST", "/api/keys/grants/revoke", { keyId: added.key.id, projectId: "doc:Gamma" });
    const v2 = new Vault(path.join(root, "data2", "vault.json"), fake);
    await v2.open();
    const blob = fs.readFileSync(exp.path, "utf8");
    const wrongPw = await v2.importFrom(blob, "wrong password!!").catch((e: Error) => e.message);
    const imp = await v2.importFrom(blob, "correct horse battery");
    const v2list = await v2.list(true);
    ok("резервная копия: короткий пароль — отказ, в ответе только путь, копия зашифрована, восстановление по паролю", () => {
      assert.match(shortPw.error, /от 12 символов/);
      assert.deepEqual(Object.keys(exp), ["path"]);
      assert.ok(exp.path.startsWith(outDir));
      assert.ok(!blob.includes(SECRET2));
      assert.match(String(wrongPw), /Пароль не подходит/);
      assert.deepEqual(imp, { added: 1, skipped: 0 });
      assert.equal(v2list[0]!.tail, SECRET2.slice(-4));
      assert.equal(v2list[0]!.grants.length, 2);
    });
    const lockedFile = path.join(root, "data3", "vault.json");
    fs.mkdirSync(path.dirname(lockedFile), { recursive: true });
    fs.copyFileSync(vfile, lockedFile);
    const v3 = new Vault(lockedFile, { protect: fake.protect, unprotect: async () => Promise.reject(new Error("other user")) });
    await v3.open();
    const lockedState = v3.state;
    const lockedList = await v3.list(true);
    const lockedAdd = await v3.add({ name: "NEW_KEY", value: "new-fake-value-123" }).catch((e: Error) => e.message);
    const restored = await v3.importFrom(blob, "correct horse battery");
    ok("чужая учётная запись: хранилище «не открывается», имена видны, восстановление откладывает старый файл", () => {
      assert.equal(lockedState, "locked");
      assert.match(String(lockedAdd), /не развернула мастер-ключ/);
      assert.equal(v3.state, "ready");
      assert.equal(lockedList[0]!.name, "OPENAI_API_KEY");
      assert.ok(lockedList[0]!.grants.every((g) => g.status === "unknown"));
      assert.deepEqual(restored, { added: 1, skipped: 0 });
      assert.ok(fs.readdirSync(path.dirname(lockedFile)).some((f) => f.startsWith("vault.broken-")));
    });

    // Джарвис: список без значений, выдача и отзыв — только карточкой, в обходе — отказ
    const keyNotices: { title: string; detail?: string }[] = [];
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined,
      projects: () => projs,
      liveState: () => ({}),
      searchSessions: () => "",
      buildPages: async () => "",
      onRateLimit: () => undefined,
      settings: () => fakeSettings(),
      onNotice: (n) => void keyNotices.push(n),
      vault: v,
      query: q,
      persist: false, reportGapMs: 0,
    });
    const opts = () => ({ signal: new AbortController().signal });
    const lastCard = (r: { items: any[] }) => r.items.findLast((x) => x.k === "permission") as any;
    const j = c.sendJarvis("Дай доступ к OpenAI проекту Alpha");
    await tick();
    const js = sessions[0]!;
    init(js, "j-keys");
    const tools = jarvisTools(js);
    const listText = (await tools.keys.handler({}, {})).content[0].text as string;
    fs.writeFileSync(local, "﻿OTHER=1\r\nOPENAI_API_KEY=someone-else\r\n");
    const before = fs.readFileSync(local, "utf8");
    const sneak = (await tools.grant_key.handler({ key: "OPENAI_API_KEY", project: "Alpha" }, {})).content[0].text as string;
    const toBeta = await js.options.canUseTool("mcp__jarvis__grant_key", { key: "OPENAI_API_KEY", project: "Beta" }, opts());
    const pending1 = js.options.canUseTool("mcp__jarvis__grant_key", { key: "OPENAI_API_KEY", project: "Alpha" }, opts());
    await tick();
    const card1 = lastCard(j);
    // «до конца запуска» на карточку выдачи ключа не действует: клик отклонён, карточка открыта, файл не тронут
    assert.throws(() => c.decide(j.id, card1.id, { kind: "permission", allow: true, forRun: true }), /нельзя разрешить до конца запуска/);
    assert.equal(lastCard(j).state, "open");
    c.decide(j.id, card1.id, { kind: "permission", allow: false });
    const denied = await pending1;
    const afterDeny = (await tools.grant_key.handler({ key: "OPENAI_API_KEY", project: "Alpha" }, {})).content[0].text as string;
    ok("Джарвис: список без значений и хвоста; без карточки выдачи нет; незакрытый файл — отказ с причиной; «Отклонить» файл не трогает", () => {
      assert.match(listText, /OPENAI_API_KEY · OpenAI · личный/);
      assert.ok(!listText.includes(SECRET3) && !listText.includes(SECRET3.slice(-4)));
      assert.match(listText, /срок: без срока/);
      assert.match(sneak, /только через карточку/);
      assert.equal(toBeta.behavior, "deny");
      assert.match(toBeta.message, /не закрыт \.gitignore/);
      assert.equal(keyNotices.at(-1)?.title, "Ключ OPENAI_API_KEY не выдан проекту Beta");
      assert.equal(card1.title, "Выдать ключ OPENAI_API_KEY проекту Alpha");
      assert.match(card1.detail, /Заменю существующую переменную OPENAI_API_KEY — она записана не Jarvis\./);
      assert.ok(!card1.detail.includes("[скрыто]") && !card1.detail.includes("[ключ]"));
      assert.equal(denied.behavior, "deny");
      assert.match(afterDeny, /только через карточку/);
      assert.equal(fs.readFileSync(local, "utf8"), before);
    });
    const pending2 = js.options.canUseTool("mcp__jarvis__grant_key", { key: "OPENAI_API_KEY", project: "Alpha" }, opts());
    await tick();
    c.decide(j.id, lastCard(j).id, { kind: "permission", allow: true });
    const allowed = await pending2;
    const done = (await tools.grant_key.handler({ key: "OPENAI_API_KEY", project: "Alpha" }, {})).content[0].text as string;
    const twice = (await tools.grant_key.handler({ key: "OPENAI_API_KEY", project: "Alpha" }, {})).content[0].text as string;
    ok("Джарвис: после «Разрешить» ядро пишет строку само; разрешение одноразовое; результат без значения", () => {
      assert.equal(allowed.behavior, "allow");
      assert.match(done, /выдан проекту Alpha: \.env\.local, переменная OPENAI_API_KEY — существующая строка заменена/);
      assert.equal(getVar(fs.readFileSync(local, "utf8"), "OPENAI_API_KEY"), SECRET3);
      assert.match(twice, /только через карточку/);
      assert.ok(![listText, done, twice, card1.detail].some((t) => t.includes(SECRET3)));
    });
    const pending3 = js.options.canUseTool("mcp__jarvis__revoke_key", { key: "OPENAI_API_KEY", project: "Alpha" }, opts());
    await tick();
    const card3 = lastCard(j);
    c.decide(j.id, card3.id, { kind: "permission", allow: true });
    await pending3;
    const revoked = (await tools.revoke_key.handler({ key: "OPENAI_API_KEY", project: "Alpha" }, {})).content[0].text as string;
    ok("Джарвис: отзыв — карточкой, строка убрана, чужие строки файла на месте", () => {
      assert.equal(card3.title, "Отозвать ключ OPENAI_API_KEY у проекта Alpha");
      assert.match(revoked, /\.env\.local — строка убрана/);
      assert.equal(fs.readFileSync(local, "utf8"), "﻿OTHER=1\r\n");
    });
    c.morningPass("Сделай обход", () => undefined);
    await tick();
    const ms = sessions.at(-1)!;
    const mGrant = await ms.options.canUseTool("mcp__jarvis__grant_key", { key: "OPENAI_API_KEY", project: "Alpha" }, opts());
    const mRevoke = await ms.options.canUseTool("mcp__jarvis__revoke_key", { key: "OPENAI_API_KEY", project: "Gamma" }, opts());
    await endTurn(ms);
    ok("утренний обход: выдача и отзыв ключа — отказ, а не карточка", () => assert.deepEqual([mGrant.behavior, mRevoke.behavior], ["deny", "deny"]));

    // Срок действия: счёт дней по местной дате, срочные ключи наверху, Джарвис и живое состояние видят дату
    const today = new Date(2026, 10, 21, 23, 30);
    ok("срок: сегодня 0, завтра 1, вчера −1, ровно 14 дней, без срока null, мусор — отказ с понятной ошибкой", () => {
      assert.deepEqual(
        [daysLeft("2026-11-21", today), daysLeft("2026-11-22", today), daysLeft("2026-11-20", today), daysLeft("2026-12-05", today), daysLeft(null, today), daysLeft("2027-03-31", today)],
        [0, 1, -1, 14, null, 130],
      );
      for (const bad of ["2026-13-01", "2026-02-30", "21.11.2026", "завтра"]) assert.throws(() => daysLeft(bad, today), /ГГГГ-ММ-ДД/);
      assert.equal(expiryText("2026-12-05", today), "до 2026-12-05, осталось 14 дн. — истекает скоро");
      assert.equal(expiryText("2026-11-20", today), "истёк 2026-11-20 (1 дн. назад)");
      assert.equal(expiryText(null, today), "без срока");
    });
    ok("панель: поле «дней» и календарь задают одну дату — 90 дней ↔ дата, пусто — без срока, 0, −1 и 1.5 — ошибка", () => {
      assert.deepEqual(daysToExpiry("90", today), { value: "2027-02-19" });
      assert.equal(daysUntil("2027-02-19", today), 90);
      assert.deepEqual(daysToExpiry("", today), { value: "" });
      for (const bad of ["0", "-1", "1.5", "abc"]) assert.ok("error" in daysToExpiry(bad, today), bad);
    });
    const soon = new Date();
    soon.setDate(soon.getDate() + 3);
    const soonDay = `${soon.getFullYear()}-${String(soon.getMonth() + 1).padStart(2, "0")}-${String(soon.getDate()).padStart(2, "0")}`;
    await call("POST", "/api/keys", { name: "ANOTHER_KEY", value: "sk-test-FAKE-3333-another-0001" });
    await call("POST", `/api/keys/${added.key.id}/meta`, { expiresAt: soonDay });
    const sorted = (await v.list(true)).map((k) => k.name);
    const toolText = (await tools.keys.handler({}, {})).content[0].text as string;
    ok("срочный ключ наверху списка; инструмент keys отдаёт дату и дни; живое состояние — только имя и дату", () => {
      assert.deepEqual(sorted, ["OPENAI_API_KEY", "ANOTHER_KEY"]);
      assert.match(toolText, new RegExp(`OPENAI_API_KEY .*срок: до ${soonDay}, осталось 3 дн\\. — истекает скоро`));
      assert.match(toolText, /ANOTHER_KEY .*срок: без срока/);
      assert.deepEqual(v.expiring(), [{ name: "OPENAI_API_KEY", expiresAt: soonDay, daysLeft: 3 }]);
    });

    await call("POST", "/api/keys/grants", { keyId: added.key.id, projectId: "doc:Gamma" });
    const del = await call("POST", `/api/keys/${added.key.id}/delete`);
    const afterDel = await v.list(true);
    ok("удаление: строки убраны из всех проектов, напоминание отозвать у сервиса, прежние значения стёрты", () => {
      assert.deepEqual(del.results.map((r: any) => `${r.project}: ${r.result}`), ["Gamma: строка убрана"]);
      assert.equal(getVar(fs.readFileSync(path.join(noGit, ".env"), "utf8"), "OPENAI_API_KEY"), null);
      assert.match(del.reminder, /в кабинете OpenAI/);
      assert.deepEqual(afterDel.map((k) => k.name), ["ANOTHER_KEY"]);
      assert.equal(maskVault(SECRET2), SECRET2); // прежнее значение удалённого ключа больше не в маскировке хранилища
    });
    ok("ни один ответ маршрутов /api/keys не содержит значения ключа", () => {
      for (const a of answers) assert.ok(![SECRET, SECRET2, SECRET3].some((x) => a.includes(x)), a.slice(0, 80));
    });

    for (const r of c.runs.values()) r.stop();
    setVaultSecrets([]);
    fs.rmSync(root, { recursive: true, force: true });
  }

  // ---------- Вложения: класс по содержимому, приём потоком, блоки для модели, отдача, копия в проект, уборка ----------
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-att-"));
    const storeDir = path.join(root, "store");
    const store = new Attachments(storeDir);
    const be32 = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(n);
      return b;
    };
    const le16 = (n: number) => Buffer.from([n & 255, n >> 8]);
    // Заголовков достаточно: ядро читает только сигнатуру и размер, пиксели не декодирует
    const png = (w: number, h: number, pad = 64) => Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), be32(13), Buffer.from("IHDR"), be32(w), be32(h), Buffer.from([8, 2, 0, 0, 0]), Buffer.alloc(pad)]);
    const jpeg = (w: number, h: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3]), Buffer.alloc(32)]);
    const gif = (w: number, h: number) => Buffer.concat([Buffer.from("GIF89a"), le16(w), le16(h), Buffer.alloc(16)]);
    const webp = (w: number, h: number) => Buffer.concat([Buffer.from("RIFF"), be32(0), Buffer.from("WEBPVP8X"), be32(0), be32(0), Buffer.from([(w - 1) & 255, (w - 1) >> 8, 0, (h - 1) & 255, (h - 1) >> 8, 0])]);
    const pdf = (pages: number, extra = "") => Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Pages /Count ${pages} >> endobj\n${"2 0 obj << /Type /Page /Parent 1 0 R >> endobj\n".repeat(pages)}${extra}%%EOF\n`, "latin1");
    const up = (buf: Buffer, name: string) => store.receive(Readable.from(buf.length ? [buf] : []), name);
    const refuse = async (buf: Buffer, name: string) => {
      try {
        await up(buf, name);
      } catch (e) {
        return { code: (e as { code?: number }).code, message: (e as Error).message };
      }
      return { code: 200, message: "принят" };
    };
    const onDisk = () => fs.readdirSync(storeDir).sort();

    ok("вложения: сигнатуры — PNG, JPEG, GIF, WebP, PDF, zip, исполняемый, HEIC, TIFF; без сигнатуры — null", () => {
      assert.deepEqual(sniff(png(10, 10)), { kind: "image", mime: "image/png" });
      assert.deepEqual(sniff(jpeg(10, 10)), { kind: "image", mime: "image/jpeg" });
      assert.deepEqual(sniff(gif(10, 10)), { kind: "image", mime: "image/gif" });
      assert.deepEqual(sniff(webp(10, 10)), { kind: "image", mime: "image/webp" });
      assert.deepEqual(sniff(pdf(1)), { kind: "pdf" });
      assert.deepEqual(sniff(Buffer.from("PK\x03\x04rest", "latin1")), { kind: "file", mime: "application/zip" });
      assert.match((sniff(Buffer.concat([Buffer.from("MZ"), Buffer.alloc(70)])) as { reject: string }).reject, /исполняемый/);
      assert.match((sniff(Buffer.from("\0\0\0\x18ftypheic\0\0\0\0", "latin1")) as { reject: string }).reject, /HEIC: сохрани как JPEG/);
      assert.match((sniff(Buffer.from("II*\0....", "latin1")) as { reject: string }).reject, /TIFF/);
      assert.equal(sniff(Buffer.from("MZ — заметки про формат")), null); // текст, который начинается с тех же букв
      assert.equal(sniff(Buffer.from("просто текст")), null);
    });
    ok("вложения: размер изображения читается из заголовка каждого формата, обрезанный файл — null", () => {
      assert.deepEqual(imageSize(png(1920, 1080), "image/png"), { width: 1920, height: 1080 });
      assert.deepEqual(imageSize(jpeg(4000, 3000), "image/jpeg"), { width: 4000, height: 3000 });
      assert.deepEqual(imageSize(gif(320, 200), "image/gif"), { width: 320, height: 200 });
      assert.deepEqual(imageSize(webp(2576, 1449), "image/webp"), { width: 2576, height: 1449 });
      assert.equal(imageSize(Buffer.from("\x89PNG\r\n\x1a\nмусор вместо заголовка", "latin1"), "image/png"), null);
      assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0xff]), "image/jpeg"), null);
    });
    ok("вложения: текст — UTF-8, UTF-16 с BOM, windows-1251 для текстовых расширений; двоичный мусор — не текст", () => {
      assert.deepEqual(decodeText(Buffer.from("привет, мир"), "txt"), { text: "привет, мир", encoding: "UTF-8" });
      assert.deepEqual(decodeText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("с BOM")]), ""), { text: "с BOM", encoding: "UTF-8" });
      assert.deepEqual(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("лог PowerShell", "utf16le")]), "log"), { text: "лог PowerShell", encoding: "UTF-16 LE" });
      const be = Buffer.from("лог", "utf16le");
      be.swap16();
      assert.deepEqual(decodeText(Buffer.concat([Buffer.from([0xfe, 0xff]), be]), "log"), { text: "лог", encoding: "UTF-16 BE" });
      const cp1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x3b, 0x31]); // «Привет;1» из русского Excel
      assert.deepEqual(decodeText(cp1251, "csv"), { text: "Привет;1", encoding: "windows-1251" });
      assert.equal(decodeText(cp1251, "bin"), null);
      assert.equal(decodeText(Buffer.from([1, 2, 3, 0, 255, 254, 0, 9]), "txt"), null);
    });
    ok("вложения: PDF — счёт страниц и признак пароля", () => {
      assert.deepEqual(pdfFacts(pdf(3)), { pages: 3, encrypted: false });
      assert.deepEqual(pdfFacts(pdf(1, "trailer << /Encrypt 9 0 R >>\n")), { pages: 1, encrypted: true });
    });
    ok("вложения: безопасное имя — без пути, запрещённых знаков, зарезервированных имён и хвостовых точек, до 120 знаков", () => {
      assert.equal(safeName("..\\..\\x"), "x");
      assert.equal(safeName("C:/Users/me/secret/отчёт.pdf"), "отчёт.pdf");
      assert.equal(safeName("CON"), "_CON");
      assert.equal(safeName("nul.txt"), "_nul.txt");
      assert.equal(safeName("a:b"), "ab");
      assert.equal(safeName("таб\tи\u0000ноль\n.txt"), "таб иноль .txt");
      assert.equal(safeName("хвост. . "), "хвост");
      assert.equal(safeName(".."), "file");
      assert.equal(safeName(""), "file");
      const long = safeName(`${"я".repeat(300)}.png`);
      assert.equal(long.length, 120);
      assert.ok(long.endsWith(".png"));
    });
    ok("вложения: id — только 16 шестнадцатеричных знаков", () => {
      assert.ok(validId("0123456789abcdef"));
      for (const bad of ["../vault.json", "%2e%2e", "0123456789ABCDEF", "0123456789abcde", "0123456789abcdef0", "", null, 42]) assert.equal(validId(bad), false, String(bad));
    });

    const shot = await up(png(1920, 1080), "C:\\Users\\me\\Desktop\\Снимок экрана.png");
    const photo = await up(jpeg(2576, 1932), "photo.jpg");
    // У положительной пробы есть каталог и дерево страниц, чтобы её открывал и настоящий PDFium.
    const doc = await up(Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] >> endobj\n" +
      [3, 4, 5].map(i => `${i} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n`).join("") +
      "trailer << /Root 1 0 R /Size 6 >>\n%%EOF\n"), "ТЗ.pdf");
    const SECRET = "sk-test-FAKE-attach-7777-0001";
    setVaultSecrets([SECRET]);
    const envText = await up(Buffer.from(`# конфиг\nOPENAI=${SECRET}\nMODE=dev\n`), "config.txt");
    const csv = await up(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x3b, 0x31, 0x0d, 0x0a]), "выгрузка.csv");
    const svg = await up(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), "logo.svg");
    const html = await up(Buffer.from("<!doctype html><script>fetch('/api/keys')</script>"), "page.html");
    const zip = await up(Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), Buffer.alloc(200)]), "макет.docx");
    ok("вложения: приём — класс по содержимому, имя без пути, размеры и страницы в описании, на диске id без расширения", () => {
      assert.deepEqual([shot.kind, shot.mime, shot.width, shot.height, shot.name], ["image", "image/png", 1920, 1080, "Снимок экрана.png"]);
      assert.deepEqual([photo.kind, photo.width, photo.height], ["image", 2576, 1932]);
      assert.deepEqual([doc.kind, doc.pages], ["pdf", 3]);
      assert.deepEqual([csv.kind, csv.encoding], ["text", "windows-1251"]);
      assert.equal(fs.readFileSync(path.join(storeDir, csv.id), "utf8"), "Привет;1\r\n"); // на диске уже UTF-8
      assert.deepEqual([svg.kind, html.kind, zip.kind], ["text", "text", "file"]);
      assert.ok(validId(shot.id) && fs.existsSync(path.join(storeDir, shot.id)) && fs.existsSync(path.join(storeDir, `${shot.id}.json`)));
      assert.ok(!onDisk().some((n) => /снимок|photo|\.png|\.part/i.test(n)));
    });
    ok("вложения: значение из хранилища ключей в тексте заменено при приёме, в описании — сколько замен", () => {
      assert.equal(envText.masked, 1);
      assert.ok(!fs.readFileSync(path.join(storeDir, envText.id), "utf8").includes(SECRET));
      assert.match(fs.readFileSync(path.join(storeDir, envText.id), "utf8"), /OPENAI=\[ключ\]/);
    });

    const before = onDisk();
    const refusals = {
      empty: await refuse(Buffer.alloc(0), "пусто.txt"),
      exe: await refuse(Buffer.concat([Buffer.from("MZ"), Buffer.alloc(100)]), "setup.exe"),
      heic: await refuse(Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1", "latin1"), "IMG_1.HEIC"),
      garbage: await refuse(Buffer.from([1, 2, 3, 0, 255, 254, 0, 9, 200, 201]), "data.bin"),
      brokenPng: await refuse(Buffer.from("\x89PNG\r\n\x1a\nэто не картинка, а мусор после сигнатуры", "latin1"), "broken.png"),
      hugeSide: await refuse(png(9000, 100), "wide.png"),
      lockedPdf: await refuse(pdf(1, "trailer << /Encrypt 9 0 R >>\n"), "secret.pdf"),
      longPdf: await refuse(pdf(101), "book.pdf"),
      bigImage: await refuse(png(100, 100, LIMITS.image + 10), "big.png"),
    };
    ok("вложения: отказы — причина словами и с действием, на диске после отказа ничего не остаётся", () => {
      assert.match(refusals.empty.message, /пустой/);
      assert.match(refusals.exe.message, /исполняемый/);
      assert.match(refusals.heic.message, /HEIC: сохрани как JPEG/);
      assert.match(refusals.garbage.message, /Не узнал формат/);
      assert.match(refusals.brokenPng.message, /повреждено/);
      assert.match(refusals.hugeSide.message, /9000×100/);
      assert.match(refusals.lockedPdf.message, /паролем: сними пароль/);
      assert.match(refusals.longPdf.message, /101 страниц/);
      assert.match(refusals.bigImage.message, /принимаю до 5,0 МБ/);
      assert.deepEqual([refusals.empty.code, refusals.exe.code, refusals.bigImage.code], [400, 415, 413]);
      assert.deepEqual(onDisk(), before);
    });
    const mbChunk = Buffer.alloc(1024 * 1024, 65);
    const tooBig = await (async () => {
      try {
        await store.receive(Readable.from((function* () { for (let i = 0; i < 51; i++) yield mbChunk; })()), "huge.log");
      } catch (e) {
        return { code: (e as { code?: number }).code, message: (e as Error).message };
      }
      return { code: 200, message: "принят" };
    })();
    const cut = await (async () => {
      // Обрыв — когда приём уже читает: раньше ошибку потока было бы некому поймать
      let half: Buffer | null = Buffer.from("первая половина файла");
      const body = new Readable({
        read() {
          if (!half) return;
          this.push(half);
          half = null;
          setTimeout(() => this.destroy(new Error("вкладку закрыли")), 10);
        },
      });
      try {
        await store.receive(body, "half.txt");
      } catch (e) {
        return (e as Error).message;
      }
      return "принят";
    })();
    ok("вложения: поток — файл больше 50 МБ это 413 с действием, обрыв на середине убирает .part", () => {
      assert.equal(tooBig.code, 413);
      assert.match(tooBig.message, /Файл 51 МБ, принимаю до 50 МБ: положи его в папку проекта/);
      assert.match(cut, /оборвалась/);
      assert.deepEqual(onDisk(), before);
    });

    // ---------- что уходит модели ----------
    const lost = "ffffffffffffffff";
    const forJarvis = store.compose("(заметка ядра)\n\nПосмотри скриншот", [shot.id, doc.id, envText.id, zip.id, lost], { tool: true });
    ok("вложения: блоки — сначала изображение и документ, затем текст владельца со строкой на вложение, затем встроенный файл", () => {
      const blocks = forJarvis.content as any[];
      assert.deepEqual(blocks.map((b) => b.type), ["image", "document", "text", "text"]);
      assert.deepEqual(blocks[0].source, { type: "base64", media_type: "image/png", data: png(1920, 1080).toString("base64") });
      assert.equal(blocks[1].source.media_type, "application/pdf");
      assert.ok(blocks[2].text.startsWith("(заметка ядра)\n\nПосмотри скриншот\n\n[вложение "));
      assert.ok(blocks[2].text.includes(`[вложение ${shot.id} · «Снимок экрана.png» · изображение 1920×1080 · 1 КБ]`));
      assert.ok(blocks[2].text.includes(`[вложение ${doc.id} · «ТЗ.pdf» · PDF, страниц: 3 · 1 КБ]`));
      assert.match(blocks[2].text, /«макет\.docx» · файл docx · 1 КБ — сам не читаю; исполнителю файл передаётся параметром files/);
      assert.ok(blocks[2].text.includes(`[вложение ${lost} недоступно: удалено по сроку]`));
      assert.ok(blocks[3].text.startsWith(`<attachment id="${envText.id}" name="config.txt">\n# конфиг\nOPENAI=[ключ]`));
      assert.equal(forJarvis.mediaBytes, shot.size + doc.size);
      assert.ok(!JSON.stringify(blocks).includes(SECRET));
      assert.ok(!JSON.stringify(blocks).includes(storeDir.replace(/\\/g, "\\\\")), "путь к папке вложений модели не уходит");
    });
    ok("вложения: сообщение без вложений остаётся строкой; исполнителю строки вложений идут без id", () => {
      assert.deepEqual(store.compose("просто текст", [], { tool: true }), { content: "просто текст", mediaBytes: 0 });
      const w = store.compose("", [shot.id], { tool: false }).content as any[];
      assert.equal(w[1].text, "[вложение «Снимок экрана.png» · изображение 1920×1080 · 1 КБ]");
    });
    const bigText = await up(Buffer.from(`${"строка лога про ошибку\n".repeat(9000)}${SECRET}\nконец`), "app.log");
    ok("вложения: большой текст не встраивается, читается страницами по 60 КБ без разрыва символов и под маскировкой", () => {
      assert.deepEqual(store.plan([shot.id, bigText.id, zip.id, lost]), { embed: [shot.id], rest: [bigText.id, zip.id], missing: [lost] });
      const line = (store.compose("", [bigText.id], { tool: true }).content as any[])[0].text as string;
      assert.match(line, /читай по страницам инструментом attachment \(страниц: \d+\)/);
      const p1 = store.textPage(bigText.id, 1);
      const all = Array.from({ length: p1.pages }, (_, i) => store.textPage(bigText.id, i + 1).text).join("");
      assert.ok(p1.pages >= 4);
      assert.ok(!all.includes("�"), "страницы режутся по границе символа");
      assert.equal(all, fs.readFileSync(path.join(storeDir, bigText.id), "utf8"));
      assert.ok(all.endsWith("[ключ]\nконец") && !all.includes(SECRET));
      assert.equal(store.textPage(bigText.id, 999).page, p1.pages);
    });
    ok("вложения: лимиты сообщения — не больше 10 файлов, несуществующий id и удалённый файл — отказ со словами", () => {
      assert.deepEqual(store.checkMessage([shot.id, shot.id, doc.id]), [shot.id, doc.id]);
      assert.throws(() => store.checkMessage([lost]), /не найдено или уже удалено/);
      assert.throws(() => store.checkMessage(["../vault.json"]), /не найдено/);
      assert.throws(() => store.checkMessage(Array.from({ length: 11 }, (_, i) => i.toString(16).padStart(16, "0"))), /до 10 вложений/);
    });
    ok("сообщение длиннее 20 000 знаков — отказ со словами вместо молчаливой обрезки", () => {
      assert.equal(messageText("  привет  "), "привет");
      assert.equal(messageText("я".repeat(20000)).length, 20000);
      assert.throws(() => messageText("я".repeat(20001)), (e: any) => e.code === 413 && /20001 знаков.*станет вложением/.test(e.message));
      assert.equal(messageText(42), "");
    });
    ok("итог хода с ошибкой изображения или переполнением — причина словами и с действием", () => {
      assert.match(turnTrouble("image_error", "jarvis") ?? "", /не смогла обработать изображение.*пересменку/);
      assert.match(turnTrouble("prompt_too_long", "worker") ?? "", /не помещается в запрос: начни новую сессию/);
      assert.equal(turnTrouble("completed", "jarvis"), null);
    });

    // ---------- маршруты ----------
    const call = async (method: string, target: string, headers: Record<string, string> = {}, body?: Buffer) => {
      const out = await askRoutes(attachmentRoutes(store), method, target, headers, body ? [body] : []);
      return { ...out, json: maskDeep(out.json) as any };
    };
    const own = { "x-jarvis": "1" };
    const sameOrigin = { "sec-fetch-site": "same-origin" };
    const posted = await call("POST", `/api/attachments?name=${encodeURIComponent("..\\..\\note.md")}`, { ...own, "content-type": "application/octet-stream" }, Buffer.from(`# заметка\nключ ${SECRET}\n`));
    const noHeader = await call("POST", "/api/attachments?name=x.txt", { "content-type": "application/octet-stream" }, Buffer.from("текст"));
    const asJson = await call("POST", "/api/attachments?name=x.txt", { ...own, "content-type": "application/json" }, Buffer.from("{}"));
    const view = await call("GET", `/api/attachments/${posted.json.id}`, own);
    ok("маршруты вложений: загрузка требует x-jarvis и сырого тела; имя чистится; ответ и предпросмотр — без значения ключа", () => {
      assert.deepEqual([posted.code, posted.json.name, posted.json.kind, posted.json.masked], [200, "note.md", "text", 1]);
      assert.equal(noHeader.code, 403);
      assert.equal(asJson.code, 415);
      assert.equal(view.json.preview, "# заметка\nключ [ключ]\n");
      assert.equal(view.json.copies, undefined);
      assert.ok(![posted, view].some((r) => JSON.stringify(r.json).includes(SECRET)));
    });
    const rawPng = await call("GET", `/api/attachments/${shot.id}/raw`, sameOrigin);
    const rawSvg = await call("GET", `/api/attachments/${svg.id}/raw`, sameOrigin);
    const rawHtml = await call("GET", `/api/attachments/${html.id}/raw`, own);
    const rawPdf = await call("GET", `/api/attachments/${doc.id}/raw`, own);
    const rawZip = await call("GET", `/api/attachments/${zip.id}/raw`, own);
    const rawEnv = await call("GET", `/api/attachments/${envText.id}/raw`, own);
    ok("отдача: nosniff и sandbox у всех; картинка — своим типом; SVG, HTML, PDF и архив — скачиванием, никогда не страницей", () => {
      for (const r of [rawPng, rawSvg, rawHtml, rawPdf, rawZip, rawEnv]) {
        assert.equal(r.code, 200);
        assert.equal(r.headers["x-content-type-options"], "nosniff");
        assert.equal(r.headers["content-security-policy"], "sandbox; default-src 'none'");
        assert.equal(r.headers["cross-origin-resource-policy"], "same-origin");
        assert.ok(!/html|svg|javascript/i.test(r.headers["content-type"]!), r.headers["content-type"]);
        assert.equal(r.headers["access-control-allow-origin"], undefined);
      }
      assert.equal(rawPng.headers["content-type"], "image/png");
      assert.equal(rawPng.headers["content-disposition"], undefined);
      assert.ok(rawPng.body.equals(png(1920, 1080)));
      for (const r of [rawSvg, rawHtml, rawEnv]) assert.equal(r.headers["content-type"], "text/plain; charset=utf-8");
      assert.equal(rawZip.headers["content-type"], "application/octet-stream");
      for (const r of [rawSvg, rawHtml, rawPdf, rawZip, rawEnv]) assert.match(r.headers["content-disposition"]!, /^attachment; filename\*=UTF-8''/);
      assert.match(rawPdf.headers["content-disposition"]!, /%D0%A2%D0%97\.pdf$/);
      assert.ok(!rawEnv.body.toString("utf8").includes(SECRET) && rawEnv.body.toString("utf8").includes("OPENAI=[ключ]"));
    });
    const foreign = await call("GET", `/api/attachments/${shot.id}/raw`, { "sec-fetch-site": "cross-site" });
    const typed = await call("GET", `/api/attachments/${shot.id}/raw`, { "sec-fetch-site": "none" });
    const bare = await call("GET", `/api/attachments/${shot.id}`, {});
    const badIds = await Promise.all(["/api/attachments/..%2Fvault.json/raw", "/api/attachments/%2e%2e/raw", "/api/attachments/vault.json", "/api/attachments/0123456789ABCDEF/raw"].map((t) => call("GET", t, own)));
    ok("отдача: без x-jarvis и без sec-fetch-site: same-origin — 403; чужой id отклоняется до диска", () => {
      assert.deepEqual([foreign.code, typed.code, bare.code], [403, 403, 403]);
      assert.equal(foreign.body.length, 0);
      assert.deepEqual(badIds.map((r) => r.code), [404, 404, 404, 404]);
    });
    const draft = await up(Buffer.from("черновик"), "draft.txt");
    const delNoHeader = await call("DELETE", `/api/attachments/${draft.id}`, sameOrigin);
    const delDraft = await call("DELETE", `/api/attachments/${draft.id}`, own);
    store.markSent([shot.id], "run1");
    const delSent = await call("DELETE", `/api/attachments/${shot.id}`, own);
    ok("удаление: только с x-jarvis и только неотправленного", () => {
      assert.equal(delNoHeader.code, 403);
      assert.deepEqual([delDraft.code, delDraft.json.removed], [200, true]);
      assert.equal(store.meta(draft.id), null);
      assert.equal(delSent.code, 409);
      assert.ok(fs.existsSync(path.join(storeDir, shot.id)));
    });

    // ---------- Джарвис и исполнители ----------
    const git = (dir: string, ...args: string[]) => spawnSync("git", ["-C", dir, ...args], { windowsHide: true, encoding: "utf8" });
    const projDir2 = path.join(root, "site");
    fs.mkdirSync(projDir2);
    git(projDir2, "init", "-q");
    const plainDir = path.join(root, "plain");
    fs.mkdirSync(plainDir);
    const projs = [
      { id: "doc:site", name: "Site", path: projDir2, kind: "documents", status: "pinned" },
      { id: "doc:plain", name: "Plain", path: plainDir, kind: "documents", status: "active" },
    ] as any[];
    const { sessions, q } = multiSdk();
    const mk = () =>
      new Control({ emit: () => undefined, projects: () => projs, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined, settings: () => fakeSettings(), attachments: store, query: q, persist: false, reportGapMs: 0 });
    const c = mk();
    const j = c.sendJarvis("Что на скриншоте?", [shot.id, envText.id]);
    await tick();
    const js = sessions[0]!;
    init(js, "j-att");
    const jItem = j.items.find((x) => x.k === "user") as any;
    ok("Джарвис: реплика с вложениями уходит блоками, в ленте — ссылки без байтов и путей, файл помечен отправленным", () => {
      const blocks = js.contents[0] as any[];
      assert.deepEqual(blocks.map((b) => b.type), ["image", "text", "text"]);
      assert.ok(blocks[1].text.startsWith("Что на скриншоте?\n\n[вложение "));
      assert.deepEqual(jItem.files.map((f: any) => [f.id, f.name, f.kind, f.width]), [[shot.id, "Снимок экрана.png", "image", 1920], [envText.id, "config.txt", "text", undefined]]);
      assert.ok(!JSON.stringify(snap(j)).includes(png(1920, 1080).toString("base64").slice(0, 40)));
      assert.ok(store.meta(envText.id)!.sentAt && store.meta(envText.id)!.runId === j.id);
    });
    reply(js, say("На скриншоте панель."));
    await endTurn(js);
    c.sendJarvis("а теперь без вложений");
    await tick();
    c.sendJarvis("", [photo.id]);
    await tick();
    ok("Джарвис: сообщение без вложений по-прежнему строка; одно вложение без текста — тоже сообщение", () => {
      assert.equal(js.contents[1], "а теперь без вложений");
      assert.deepEqual((js.contents[2] as any[]).map((b) => b.type), ["image", "text"]);
      assert.throws(() => c.sendJarvis("привет", [lost]), /не найдено или уже удалено/);
    });
    const tools = jarvisTools(js);
    c.sendJarvis("Документ и журнал", [bigText.id, doc.id]);
    const seen = (await tools.attachment.handler({ id: shot.id }, {})).content as any[];
    const page2 = (await tools.attachment.handler({ id: bigText.id, page: 2 }, {})).content[0].text as string;
    const pdfSeen = (await tools.attachment.handler({ id: doc.id }, {})).content[0].text as string;
    const unknown = (await tools.attachment.handler({ id: "../../vault.json" }, {})).content[0].text as string;
    ok("инструмент attachment: картинка блоком, большой текст страницей под маскировкой, PDF и чужой id — словами", () => {
      assert.deepEqual([seen[0].type, seen[0].mimeType, seen[0].data], ["image", "image/png", png(1920, 1080).toString("base64")]);
      assert.match(page2, /«app\.log» · текст · \d+ КБ · страница 2 из \d+/);
      assert.match(pdfSeen, /заново открыть его инструментом нельзя/);
      assert.match(unknown, /Вложения с таким id нет/);
      // как открыть вложение заново и что путей на диске нет, говорит описание инструмента — заметка его не пересказывает
      assert.match(tools.attachment.description, /заново увидеть картинку после сжатия контекста[^\n]*Путей к вложениям на диске у тебя нет/);
    });

    const logo = await up(png(512, 512), "logo.png");
    c.sendJarvis("Логотип и макет", [logo.id, zip.id]);
    const sent = (await tools.dispatch_worker.handler({ project: "Site", role: "work", task: "Поставь логотип в шапку сайта по макету", attachments: [doc.id], files: [logo.id, zip.id] }, {})).content[0].text as string;
    await tick();
    const w1 = [...c.runs.values()].find((r) => r.kind === "worker")!;
    const ws = sessions[1]!;
    const inbox = path.join(projDir2, ".jarvis-inbox", w1.id);
    ok("исполнитель: attachments встроены блоком, files лежат копией в папке проекта, пути дописаны к задаче", () => {
      assert.match(sent, /Агент-исполнитель запущен/);
      const blocks = ws.contents[0] as any[];
      assert.deepEqual(blocks.map((b) => b.type), ["document", "text"]);
      assert.ok(blocks[1].text.includes(`- .jarvis-inbox/${w1.id}/logo.png`) && blocks[1].text.includes(`- .jarvis-inbox/${w1.id}/макет.docx`));
      assert.match(blocks[1].text, /папка \.jarvis-inbox временная и в git не попадает/);
      assert.ok(!blocks[1].text.includes(storeDir), "путь к папке данных исполнителю не называется");
      assert.ok(fs.readFileSync(path.join(inbox, "logo.png")).equals(png(512, 512)));
      assert.deepEqual((w1.items.find((x) => x.k === "user") as any).files.map((f: any) => f.name), ["ТЗ.pdf", "logo.png", "макет.docx"]);
    });
    ok("копия в проект: git её не видит (строка в .git/info/exclude, .gitignore не тронут), путь записан в описании", () => {
      assert.equal(git(projDir2, "status", "--porcelain").stdout.trim(), "");
      assert.equal(fs.readFileSync(path.join(projDir2, ".git", "info", "exclude"), "utf8").match(/^\.jarvis-inbox\/$/gm)?.length, 1);
      assert.ok(!fs.existsSync(path.join(projDir2, ".gitignore")));
      assert.deepEqual(store.meta(logo.id)!.copies, [path.join(inbox, "logo.png")]);
    });
    const again = store.copyToProject(logo.id, projDir2, w1.id);
    const masked = store.copyToProject(envText.id, plainDir, "r2");
    ok("копия в проект: совпадение имён не затирает файл; текст копируется с маскировкой; папка без git — без ошибки", () => {
      assert.equal(again, `.jarvis-inbox/${w1.id}/logo (2).png`);
      assert.ok(fs.readFileSync(path.join(inbox, "logo.png")).equals(png(512, 512)));
      assert.equal(fs.readFileSync(path.join(plainDir, masked), "utf8"), "# конфиг\nOPENAI=[ключ]\nMODE=dev\n");
      assert.throws(() => store.copyToProject(logo.id, projDir2, "..\\.."), /Недопустимый идентификатор запуска/);
    });
    const inspectFile = (await tools.dispatch_worker.handler({ project: "Site", role: "inspect", task: "Посмотри, где в проекте логотип", files: [logo.id] }, {})).content[0].text as string;
    const inspectDocx = (await tools.dispatch_worker.handler({ project: "Site", role: "inspect", task: "Посмотри макет и найди отличия", attachments: [zip.id] }, {})).content[0].text as string;
    const lostDispatch = (await tools.dispatch_worker.handler({ project: "Site", role: "work", task: "Поставь логотип в шапку сайта", files: [lost] }, {})).content[0].text as string;
    const runsBefore = c.runs.size;
    ok("исполнитель: разведке файл в проект не передаётся, несуществующее вложение — отказ, пустых запусков не остаётся", () => {
      assert.match(inspectFile, /Разведка и приёмка в проект не пишут/);
      assert.match(inspectDocx, /Не удалось запустить исполнителя: Разведка и приёмка только читают/);
      assert.match(lostDispatch, /Не отправил: .*не найдено/);
      assert.equal(runsBefore, 2); // Джарвис и один исполнитель
    });
    const owner = c.startWorker({ projectId: "doc:plain", task: "Разбери выгрузку и лог", model: "claude-haiku-5-5", mode: "default", attachments: [csv.id, bigText.id, shot.id] });
    await tick();
    const os2 = sessions[2]!;
    ok("владелец пишет исполнителю сам: картинка и небольшой текст встроены, большой текст уходит копией в проект", () => {
      const blocks = os2.contents[0] as any[];
      assert.deepEqual(blocks.map((b) => b.type), ["image", "text", "text"]);
      assert.ok(blocks[1].text.includes(`- .jarvis-inbox/${owner.id}/app.log`));
      assert.ok(blocks[2].text.includes("Привет;1"));
      assert.ok(!fs.readFileSync(path.join(plainDir, ".jarvis-inbox", owner.id, "app.log"), "utf8").includes(SECRET));
    });

    // Ожидание старта: продолжение при исчерпанном лимите ждёт сброса, его вложения переживают журнал и перезапуск ядра
    init(os2, "o-2");
    reply(os2, say("Разобрал."));
    await endTurn(os2);
    c.quota.set("claude", Date.now() + 3600e3);
    c.sendRun(owner.id, "Сверь шапку со скриншотом", [shot.id]);
    await tick();
    const queued = owner;
    const saved = snap(queued);
    c.quota.set("claude", 0);
    const c2 = mk();
    c2.restoreAll([saved]);
    const before2 = sessions.length;
    c2.sendRun(queued.id, "продолжай");
    await tick();
    ok("ожидание старта: heldFiles переживает snapshot → restore, после перезапуска картинка уходит с первым сообщением", () => {
      assert.equal(queued.status, "queued");
      assert.deepEqual(saved.heldFiles, [shot.id]);
      assert.ok(!JSON.stringify(saved).includes("base64"));
      const blocks = sessions[before2]!.contents[0] as any[];
      assert.deepEqual(blocks.map((b) => b.type), ["image", "text"]);
      assert.ok(blocks[1].text.startsWith("Сверь шапку со скриншотом\n\nпродолжай"));
    });

    // Счётчик накопленных медиа: заметка о пересменке один раз, сжатие контекста обнуляет счёт
    const heavy: string[] = [];
    for (let i = 0; i < 5; i++) heavy.push((await up(png(2000, 2000, 4_400_000), `shot-${i}.png`)).id);
    const notes = () => j.items.filter((x) => x.k === "note" && /накопилось/.test((x as any).text)).length;
    c.sendJarvis("первая пачка", heavy.slice(0, 4));
    await tick();
    const afterFour = notes();
    c.sendJarvis("ещё одна", heavy.slice(4));
    await tick();
    const afterFive = notes();
    c.sendJarvis("и ещё", heavy.slice(0, 1));
    await tick();
    ok("накопление: больше 20 МБ изображений в разговоре — одна янтарная заметка о пересменке", () => {
      assert.deepEqual([afterFour, afterFive, notes()], [0, 1, 1]);
      assert.match((j.items.find((x) => x.k === "note" && /накопилось/.test((x as any).text)) as any).text, /21 МБ изображений и PDF — сделай пересменку/);
      assert.throws(() => c.sendJarvis("все сразу", heavy), /в одном сообщении помещается до 20 МБ/);
    });

    // ---------- граница: папка вложений закрыта моделям, .jarvis-inbox — обычная папка проекта ----------
    ok("граница: папка вложений в данных Jarvis закрыта исполнителю, Джарвису и разведке; .jarvis-inbox — без карточки", () => {
      const inData = path.join(paths.attachments, shot.id);
      // Чтение папки данных — своя причина (на Обычном карточка, выше — без неё); список имён — без карточки; файлы
      // хранилища ключей — причина хранилища на любом уровне
      assert.equal(ownerGateReason("Read", { file_path: inData }), "чтение папки данных Jarvis");
      assert.equal(ownerGateReason("Glob", { pattern: "**/*", path: paths.attachments }), null);
      assert.match(ownerGateReason("Read", { file_path: path.join(paths.data, "vault.json") }) ?? "", /хранилища ключей Jarvis/);
      assert.ok(ownerGateReason("Bash", { command: `cat "${inData}"` }));
      assert.equal((jarvisPolicy("Read", { file_path: inData }) as any).behavior, "deny");
      assert.equal((inspectPolicy("Read", { file_path: inData }) as any).behavior, "deny");
      const inInbox = path.join(projDir2, ".jarvis-inbox", w1.id, "logo.png");
      assert.equal(ownerGateReason("Read", { file_path: inInbox }), null);
      assert.equal(ownerGateReason("Bash", { command: `cp .jarvis-inbox/${w1.id}/logo.png public/logo.png` }), null);
      assert.equal(ownerGateReason("PowerShell", { command: `Copy-Item .jarvis-inbox\\${w1.id}\\logo.png public\\` }), null);
      assert.equal((inspectPolicy("Read", { file_path: inInbox }) as any).behavior, "allow");
    });

    // ---------- что увидел агент: картинка из ответа инструмента сохраняется ядром, в ленте — ссылка и источник ----------
    const toolItem = (id: string) => j.items.find((x) => x.k === "tool" && x.id === id) as any;
    const seenPng = png(640, 480);
    const filePath = "C:\\Users\\me\\Documents\\Demo\\shots\\макет.png";
    reply(js, { type: "tool_use", id: "see1", name: "Read", input: { file_path: filePath } });
    // инструмент заявил JPEG, а байты — PNG: тип берётся по байтам
    js.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "see1", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: seenPng.toString("base64") } }] }] } });
    reply(js, { type: "tool_use", id: "see2", name: "mcp__jarvis__attachment", input: { id: shot.id } });
    js.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "see2", content: [{ type: "image", data: png(1920, 1080).toString("base64"), mimeType: "image/png" }, { type: "text", text: "«Снимок экрана.png»" }] }] } });
    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString("base64");
    const img = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
    reply(js, { type: "tool_use", id: "see3", name: "mcp__solidcraft__screenshot", input: { view: "iso" } });
    js.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "see3", content: [img(png(800, 600).toString("base64")), img(svgB64), img("A".repeat(LIMITS.image * 1.4 + 8)), { type: "image", source: { type: "url", url: "https://example.com/a.png" } }] }] } });
    reply(js, { type: "tool_use", id: "see4", name: "Read", input: { file_path: "C:\\x\\many.pdf" } });
    js.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "see4", content: Array.from({ length: LIMITS.seenPerResult + 2 }, (_, i) => img(png(10 + i, 10).toString("base64"))) }] } });
    reply(js, { type: "tool_use", id: "see5", name: "Read", input: { file_path: "C:\\x\\notes.md" } });
    js.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "see5", content: "# заметки" }] } });
    await tick();
    const [see1, see2, see3, see4, see5] = ["see1", "see2", "see3", "see4", "see5"].map(toolItem);
    ok("картинка из ответа инструмента: ядро сохраняет байты под случайным id, в ленте — ссылка, размер и источник, base64 в журнале нет", () => {
      assert.deepEqual(see1.images.map((f: any) => [f.name, f.kind, f.mime, f.size, f.width, f.height]), [["макет.png", "image", "image/png", seenPng.length, 640, 480]]);
      assert.ok(validId(see1.images[0].id));
      assert.deepEqual(see1.origin, { kind: "file", text: filePath });
      assert.equal(see1.imagesLost, undefined);
      assert.match(see1.preview, /^\[изображение\]/);
      const meta = store.meta(see1.images[0].id)!;
      assert.deepEqual([meta.seen, meta.runId, !!meta.sentAt], [true, j.id, true]);
      assert.ok(fs.readFileSync(path.join(storeDir, meta.id)).equals(seenPng));
      const journal = JSON.stringify(snap(j));
      assert.ok(!journal.includes(seenPng.toString("base64").slice(0, 60)) && !journal.includes(storeDir));
      // ответ без картинок строку не меняет
      assert.deepEqual([see5.images, see5.origin, see5.imagesLost], [undefined, undefined, undefined]);
    });
    ok("источник картинки: вложение владельца — по имени, инструмент MCP — сервером и именем; блок MCP с data читается так же", () => {
      assert.deepEqual(see2.origin, { kind: "attachment", text: "Снимок экрана.png" });
      assert.deepEqual(see2.images.map((f: any) => [f.name, f.width]), [["Снимок экрана.png", 1920]]);
      assert.notEqual(see2.images[0].id, shot.id, "копия, а не само вложение владельца: у неё свой срок хранения");
      assert.deepEqual(see3.origin, { kind: "tool", text: "solidcraft · screenshot" });
      assert.deepEqual(see3.images.map((f: any) => f.name), ["screenshot.png"]);
    });
    ok("не сохранённое названо словами: не картинка (SVG), больше предела, ссылка вместо байтов, сверх шести на ответ", () => {
      assert.match(see3.imagesLost, /формат не из тех, что показывает панель/);
      assert.match(see3.imagesLost, /больше 5,0 МБ/);
      assert.match(see3.imagesLost, /вернул ссылку, а не саму картинку/);
      assert.equal(see4.images.length, LIMITS.seenPerResult);
      assert.equal(see4.imagesLost, `ещё 2 — в одном ответе храню до ${LIMITS.seenPerResult}`);
      assert.deepEqual(see4.images.map((f: any) => f.name)[0], "many.pdf.png");
      const seenIds = fs.readdirSync(storeDir).filter((n) => validId(n) && store.meta(n)?.seen);
      assert.equal(seenIds.length, 1 + 1 + 1 + LIMITS.seenPerResult);
      assert.ok(!seenIds.some((n) => fs.readFileSync(path.join(storeDir, n)).includes("<svg")), "SVG под видом картинки на диск не попал");
    });
    const seenRaw = await call("GET", `/api/attachments/${see1.images[0].id}/raw`, sameOrigin);
    const seenBare = await call("GET", `/api/attachments/${see1.images[0].id}/raw`);
    const seenMeta = await call("GET", `/api/attachments/${see1.images[0].id}`, own);
    ok("отдача увиденной картинки — по правилам вложений: свой тип по байтам, nosniff, sandbox, только из панели", () => {
      assert.deepEqual([seenRaw.code, seenRaw.headers["content-type"], seenRaw.headers["x-content-type-options"], seenRaw.headers["content-security-policy"]], [200, "image/png", "nosniff", "sandbox; default-src 'none'"]);
      assert.equal(seenRaw.headers["content-disposition"], undefined);
      assert.ok(seenRaw.body.equals(seenPng));
      assert.equal(seenBare.code, 403);
      assert.deepEqual([seenMeta.code, seenMeta.json.name, seenMeta.json.copies], [200, "макет.png", undefined]);
    });
    // Срок хранения свой: неделя, и описание уходит вместе с байтами
    const seenOld = see4.images[0].id as string;
    const seenYoung = see4.images[1].id as string;
    const week = 7 * 86400e3;
    for (const [id, age] of [[seenOld, week + 3600e3], [seenYoung, week - 3600e3]] as const) fs.writeFileSync(path.join(storeDir, `${id}.json`), JSON.stringify({ ...store.meta(id), sentAt: Date.now() - age }));
    const seenSwept = store.sweep();
    const seenGone = await call("GET", `/api/attachments/${seenOld}/raw`, own);
    ok("уборка: увиденная картинка старше недели удалена вместе с описанием, моложе — цела; вложения владельца не тронуты", () => {
      assert.equal(seenSwept, 1);
      assert.deepEqual([store.meta(seenOld), fs.existsSync(path.join(storeDir, seenOld)), fs.existsSync(path.join(storeDir, `${seenOld}.json`))], [null, false, false]);
      assert.ok(store.meta(seenYoung) && fs.existsSync(path.join(storeDir, seenYoung)));
      assert.ok(fs.existsSync(path.join(storeDir, shot.id)));
      assert.deepEqual([seenGone.code, seenGone.json.error], [404, "Нет такого вложения"]);
    });

    // ---------- история: строка транскрипта на несколько мегабайт с изображением ----------
    const tdir = path.join(root, "hist");
    fs.mkdirSync(tdir);
    const tfile = path.join(tdir, "big.jsonl");
    const b64 = Buffer.alloc(4_500_000, 7).toString("base64");
    const at = (m: number) => new Date(Date.UTC(2026, 10, 21, 10, m)).toISOString();
    fs.writeFileSync(
      tfile,
      [
        JSON.stringify({ type: "user", timestamp: at(0), cwd: "C:\\x", message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: b64 } }, { type: "text", text: "Что на скриншоте?" }] } }),
        JSON.stringify({ type: "api-request-blob", timestamp: at(0), message: { role: "user", content: [{ type: "image" }, { type: "text", text: "копия запроса" }] }, inner: { type: "user" } }),
        JSON.stringify({ type: "assistant", timestamp: at(1), cwd: "C:\\x", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "text", text: "На скриншоте панель Jarvis с лентой." }], usage: { input_tokens: 1, cache_read_input_tokens: 5000, output_tokens: 10 } } }),
        JSON.stringify({ type: "user", timestamp: at(2), cwd: "C:\\x", message: { role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "AAAA" } }] } }),
      ].join("\n") + "\n",
    );
    const hist = new HistoryIndex();
    const rec = (await hist.updateFile(tfile))!;
    const page = await readPage(tfile, {});
    ok("история: строка на 6 МБ с изображением индексируется; в ленте — пометки «[изображение]» и «[документ]», служебные копии не реплики", () => {
      assert.ok(fs.statSync(tfile).size > 6_000_000);
      assert.equal(rec.firstPrompt, "Что на скриншоте?");
      assert.equal(rec.replies, 1);
      assert.deepEqual(page.items.filter((x) => x.k === "prompt").map((x: any) => x.text), ["Что на скриншоте?\n[изображение]", "[документ]"]);
    });

    // ---------- срок жизни ----------
    for (const r of [...c.runs.values(), ...c2.runs.values()]) r.stop();
    const day = 86400e3;
    const now = Date.now();
    const fresh = await up(Buffer.from("свежий черновик"), "fresh.txt");
    const stale = await up(Buffer.from("забытый черновик"), "stale.txt");
    const setMeta = (id: string, patch: object) => fs.writeFileSync(path.join(storeDir, `${id}.json`), JSON.stringify({ ...store.meta(id), ...patch }));
    setMeta(stale.id, { createdAt: now - 25 * 3600e3 });
    setMeta(logo.id, { sentAt: now - 31 * day });
    setMeta(doc.id, { sentAt: now - 29 * day });
    fs.writeFileSync(path.join(storeDir, "0000000000000000.part"), "недокачано");
    fs.writeFileSync(path.join(storeDir, "чужой файл.txt"), "не трогать");
    const neighbour = path.join(inbox, "заметки исполнителя.md");
    fs.writeFileSync(neighbour, "свои файлы исполнителя");
    const removed = store.sweep({ now, partMs: 0 });
    const goneRaw = await call("GET", `/api/attachments/${logo.id}/raw`, own);
    ok("уборка: неотправленное старше суток и отправленное старше 30 дней удалены, моложе — целы, .part убран", () => {
      assert.equal(removed, 2);
      assert.equal(store.meta(stale.id), null);
      assert.ok(store.meta(fresh.id) && fs.existsSync(path.join(storeDir, fresh.id)));
      assert.ok(fs.existsSync(path.join(storeDir, doc.id)));
      assert.ok(!fs.existsSync(path.join(storeDir, logo.id)));
      assert.ok(store.meta(logo.id)!.gone, "описание удалённого остаётся для истории");
      assert.ok(!fs.existsSync(path.join(storeDir, "0000000000000000.part")));
      assert.deepEqual([goneRaw.code, goneRaw.json.error], [410, "Файл удалён по сроку хранения"]);
    });
    ok("уборка: удаляются только записанные пути — копии этого вложения; чужие файлы рядом и в папке данных целы", () => {
      assert.ok(!fs.existsSync(path.join(inbox, "logo.png")) && !fs.existsSync(path.join(inbox, "logo (2).png")));
      assert.ok(fs.existsSync(path.join(inbox, "макет.docx")) && fs.existsSync(neighbour));
      assert.ok(fs.existsSync(path.join(storeDir, "чужой файл.txt")));
      assert.match((store.forTool(logo.id)[0] as any).text, /удалён по сроку хранения/);
      assert.match(((store.compose("", [logo.id], { tool: true }).content as any[])[0] as any).text, /недоступно: удалено по сроку/);
    });
    const usageBefore = store.usage();
    const cleared = await call("POST", "/api/attachments/clear", own);
    const usageInfo = await call("GET", "/api/attachments", own);
    ok("«очистить сейчас»: всё отправленное удалено, свежий черновик остаётся; счётчик места — числом файлов и байт", () => {
      assert.ok(usageBefore.files > 5);
      assert.equal(cleared.code, 200);
      assert.ok(fs.existsSync(path.join(storeDir, fresh.id)));
      assert.ok(!fs.existsSync(path.join(storeDir, shot.id)));
      assert.deepEqual([usageInfo.json.days, usageInfo.json.quota], [30, 2048 * 1024 * 1024]);
      assert.equal(usageInfo.json.files, store.usage().files);
      assert.ok(usageInfo.json.files < usageBefore.files);
    });

    setVaultSecrets([]);
    fs.rmSync(root, { recursive: true, force: true });
  }

  // ---------- Голосовой ввод: маршрут, ключ из хранилища, запрос в ElevenLabs на подменённом fetch ----------
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-voice-"));
    const fake = { protect: async (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)), unprotect: async (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)) };
    const SECRET = "xi-test-FAKE-0000-voice-aaaa-9Zq1";
    const OLD = "xi-test-FAKE-1111-voice-old0-7Wx2";
    const v = new Vault(path.join(root, "vault.json"), fake);
    await v.open();

    const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(600, 7)]);
    const sent: { url: string; headers: Record<string, string>; form: FormData }[] = [];
    let reply: () => Response | Promise<Response> = () => Response.json({ language_code: "rus", language_probability: 0.99, text: "  Сделай git push в main.  " });
    const fakeFetch = (async (url: unknown, init: { headers: Record<string, string>; body: FormData }) => {
      sent.push({ url: String(url), headers: init.headers, form: init.body });
      return reply();
    }) as unknown as typeof fetch;
    // Ответы собираются без маскировки ядра: значение не должен выпустить сам модуль. Журнал — тоже под присмотром.
    const answers: string[] = [];
    const logged: string[] = [];
    const realError = console.error;
    console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    const call = async (method: string, target: string, headers: Record<string, string> = {}, body: Buffer[] = []) => {
      const out = await askRoutes(voiceRoutes({ vault: v, fetch: fakeFetch }), method, target, headers, body);
      answers.push(JSON.stringify(out.json));
      return out;
    };
    const own = { "x-jarvis": "1" };
    const audio = { ...own, "content-type": "audio/webm;codecs=opus" };
    const say = (h: Record<string, string> = audio, body: Buffer[] = [WEBM]) => call("POST", "/api/voice/transcribe", h, body);

    const emptyVault = await call("GET", "/api/voice", own);
    const noKey = await say();
    await v.add({ name: "OPENAI_API_KEY", service: "OpenAI", value: "sk-test-FAKE-2222-other-key-0001" });
    const otherOnly = await call("GET", "/api/voice", own);
    await v.add({ name: "ELEVENLABS_OLD", service: "ElevenLabs", value: OLD, expiresAt: "2020-01-31" });
    const expiredGet = await call("GET", "/api/voice", own);
    const expiredSay = await say();
    ok("голос: без ключа ElevenLabs и с просроченным — отказ со ссылкой на «Ключи», запрос наружу не уходит", () => {
      assert.deepEqual([emptyVault.code, emptyVault.json.ready, emptyVault.json.keys], [200, false, true]);
      assert.deepEqual([noKey.code, noKey.json.keys], [409, true]);
      assert.match(noKey.json.error, /нужен ключ ElevenLabs.*«Ключи»/);
      assert.equal(otherOnly.json.ready, false);
      assert.match(expiredGet.json.error, /ELEVENLABS_OLD истёк 2020-01-31/);
      assert.deepEqual([expiredSay.code, expiredSay.json.keys], [409, true]);
      assert.equal(sent.length, 0);
    });

    await v.add({ name: "ELEVENLABS", service: "Elevenlabs.io", value: SECRET });
    const readyGet = await call("GET", "/api/voice", own);
    const noHeaderGet = await call("GET", "/api/voice");
    const noHeaderSay = await say({ "content-type": "audio/webm" });
    const sameOriginSay = await say({ "content-type": "audio/webm", "sec-fetch-site": "same-origin" });
    ok("голос: оба маршрута требуют x-jarvis", () => {
      assert.deepEqual([readyGet.code, readyGet.json.ready, readyGet.json.maxBytes], [200, true, VOICE.maxBytes]);
      assert.deepEqual([noHeaderGet.code, noHeaderSay.code, sameOriginSay.code], [403, 403, 403]);
      assert.equal(sent.length, 0);
    });

    const asJson = await say({ ...own, "content-type": "application/json" }, [Buffer.from("{}")]);
    const asText = await say({ ...own, "content-type": "text/plain" });
    const asProto = await say({ ...own, "content-type": "constructor" });
    const noType = await say(own);
    const notAudio = await say(audio, [Buffer.from("<!doctype html><script>alert(1)</script>")]);
    const wrongBox = await say({ ...own, "content-type": "audio/ogg" });
    const declaredBig = await say({ ...audio, "content-length": String(VOICE.maxBytes + 1) });
    const streamedBig = await say(audio, [WEBM, ...Array.from({ length: 26 }, () => Buffer.alloc(1024 * 1024))]);
    const empty = await say(audio, []);
    const wrongPath = await call("POST", "/api/voice/keys", audio, [WEBM]);
    const wrongMethod = await call("GET", "/api/voice/transcribe", own);
    ok("голос: неверный тип, не-аудио, пустое и слишком большое тело отклоняются до запроса в ElevenLabs", () => {
      assert.deepEqual([asJson.code, asText.code, asProto.code, noType.code, notAudio.code, wrongBox.code], [415, 415, 415, 415, 415, 415]);
      assert.deepEqual([declaredBig.code, streamedBig.code, empty.code], [413, 413, 400]);
      assert.match(streamedBig.json.error, /больше 25 МБ/);
      assert.deepEqual([wrongPath.code, wrongMethod.code], [404, 405]);
      assert.equal(sent.length, 0);
    });

    const good = await say();
    ok("голос: в ElevenLabs уходят scribe_v3, очистка от слов-паразитов и запрет меток звуков; ключ — только заголовком", () => {
      assert.deepEqual([good.code, good.json], [200, { text: "Сделай git push в main." }]);
      assert.equal(sent.length, 1);
      const { url, headers, form } = sent[0]!;
      assert.equal(url, "https://api.elevenlabs.io/v1/speech-to-text");
      // из двух ключей ElevenLabs выбран непросроченный
      assert.equal(headers["xi-api-key"], SECRET);
      assert.deepEqual(
        [form.get("model_id"), form.get("no_verbatim"), form.get("tag_audio_events"), form.get("language_code"), form.getAll("secondary_language_codes")],
        ["scribe_v3", "true", "false", "ru", ["en"]],
      );
      const file = form.get("file") as File;
      assert.deepEqual([file.size, file.type, file.name], [WEBM.length, "audio/webm", "voice.webm"]);
      assert.deepEqual([...form.keys()].sort(), ["file", "language_code", "model_id", "no_verbatim", "secondary_language_codes", "tag_audio_events"]);
    });

    const upstream = async (r: () => Response | Promise<Response>) => ((reply = r), await say());
    const badKey = await upstream(() => Response.json({ detail: { status: "invalid_api_key", message: `Invalid API key ${SECRET}` } }, { status: 401 }));
    const quota = await upstream(() => Response.json({ detail: { status: "quota_exceeded", message: `quota of ${SECRET}` } }, { status: 401 }));
    const invalid = await upstream(() => Response.json({ detail: [{ loc: ["body", "file"], msg: `audio too short ${SECRET} sent`, type: "value_error" }] }, { status: 422 }));
    const busy = await upstream(() => Response.json({ detail: { status: "too_many_concurrent_requests", message: SECRET } }, { status: 429 }));
    const down = await upstream(() => new Response(`<html>${SECRET}</html>`, { status: 503 }));
    const noText = await upstream(() => new Response(`not json ${SECRET}`, { status: 200 }));
    const echoed = await upstream(() => Response.json({ text: `ключ ${SECRET} вслух` }));
    const offline = await upstream(() => Promise.reject(Object.assign(new TypeError(`fetch failed for ${SECRET}`), { cause: { code: "ENOTFOUND" } })));
    const slow = await upstream(() => Promise.reject(new DOMException(`timeout ${SECRET}`, "TimeoutError")));
    ok("голос: отказы ElevenLabs и сети — словами, с признаком «Ключи» только у отказа по ключу", () => {
      assert.deepEqual([badKey.code, badKey.json.keys], [502, true]);
      assert.match(badKey.json.error, /не принял ключ ELEVENLABS \(код 401\)/);
      assert.match(quota.json.error, /кончилась квота/);
      assert.equal(quota.json.keys, undefined);
      assert.match(invalid.json.error, /не принял запись \(код 422\)\. Ответ сервиса: audio too short \[ключ\] sent/);
      assert.match(busy.json.error, /просит подождать/);
      assert.match(down.json.error, /не отвечает \(код 503\)/);
      assert.match(noText.json.error, /без текста/);
      assert.deepEqual([offline.code, slow.code], [502, 504]);
      assert.match(offline.json.error, /Нет связи с ElevenLabs/);
      assert.equal(echoed.json.text, "ключ [ключ] вслух");
    });
    console.error = realError;
    ok("голос: значение ключа не попадает ни в один ответ маршрута и ни в одну строку журнала", () => {
      assert.ok(answers.length > 25 && logged.length >= 7);
      for (const s of [...answers, ...logged]) assert.ok(!s.includes(SECRET) && !s.includes(OLD), s.slice(0, 120));
      assert.ok(logged.some((s) => s.includes("ENOTFOUND")));
    });

    const second = new Vault(path.join(root, "vault.json"), fake);
    second.block("Хранилище ключей уже открыто другим ядром Jarvis (процесс 4242).");
    const blocked = await askRoutes(voiceRoutes({ vault: second, fetch: fakeFetch }), "POST", "/api/voice/transcribe", audio, [WEBM]);
    ok("голос: второе ядро, которому хранилище закрыто, диктовку не распознаёт и называет причину", () => {
      assert.deepEqual([blocked.code, blocked.json.keys], [409, true]);
      assert.match(blocked.json.error, /уже открыто другим ядром/);
    });

    ok("голос: текст встаёт в позицию курсора, набранное цело, пробелы по краям расставлены", () => {
      assert.deepEqual(insertAt("", 0, " Привет. "), { value: "Привет.", caret: 7 });
      assert.deepEqual(insertAt("Начало конец", 6, "середина"), { value: "Начало середина конец", caret: 15 });
      assert.deepEqual(insertAt("Начало конец", 7, "середина"), { value: "Начало середина конец", caret: 15 });
      assert.deepEqual(insertAt("Смотри", 6, "сюда"), { value: "Смотри сюда", caret: 11 });
      assert.deepEqual(insertAt("Скобка () и точка.", 8, "внутри"), { value: "Скобка (внутри) и точка.", caret: 14 });
      assert.deepEqual(insertAt("Строка\n", 7, "вторая"), { value: "Строка\nвторая", caret: 13 });
      assert.deepEqual(insertAt("конец.", 5, "слово"), { value: "конец слово.", caret: 11 });
      assert.deepEqual(insertAt("цело", 99, ""), { value: "цело", caret: 4 });
      assert.deepEqual(insertAt("ab", -5, "x"), { value: "x ab", caret: 1 });
    });

    setVaultSecrets([]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
