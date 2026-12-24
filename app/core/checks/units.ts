// Мелкие чистые функции: политика Джарвиса и чтения, задачи, блок «Коротко», подсказки, утренний обход.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { outcomeText, parseBrief, parseStages } from "../projects.ts";
import { morningDue, validTime } from "../schedule.ts";
import { Briefs, MIN_GAP_MS } from "../briefs.ts";
import { SignInError } from "../engines/signin.ts";
import { Run } from "../runner.ts";
import { classifyCommand } from "../commands.ts";
import { freeFileUse, inspectPolicy, isSecretPath, jarvisPolicy, secretUpload } from "../policy.ts";
import { SECRET_EXCLUDE, secretName } from "../secrets.ts";
import { addTo, completeIn, parse } from "../tasks.ts";
import { paths } from "../paths.ts";
import path from "node:path";
import { ok, projDir } from "./kit.ts";

export async function units() {
  ok("политика Джарвиса: чтение и веб без спроса, agent/ без спроса, внешняя правка → карточка (null), Bash запрещён", () => {
    assert.equal(jarvisPolicy("Read", { file_path: "C:\\Windows\\x" })?.behavior, "allow");
    assert.equal(jarvisPolicy("WebSearch", { query: "Claude Agent SDK" })?.behavior, "allow");
    assert.equal(jarvisPolicy("WebFetch", { url: "https://example.com" })?.behavior, "allow");
    assert.equal(jarvisPolicy("Write", { file_path: path.join(paths.memory, "TASKS.md") })?.behavior, "allow");
    assert.equal(jarvisPolicy("Write", { file_path: path.join(paths.code, "app", "core", "main.ts") }), null);
    assert.equal(jarvisPolicy("Write", { file_path: path.join(paths.documents, "ACME", ".env") })?.behavior, "deny");
    assert.equal(jarvisPolicy("Edit", { file_path: path.join(paths.memory.toUpperCase(), "INDEX.md") })?.behavior, "allow");
    assert.equal(jarvisPolicy("Bash", { command: "node ../app/core/pages.ts && rm -rf /" })?.behavior, "deny");
  });
  ok("политика Джарвиса: токен подписки, ~/.claude.json и .env закрыты, поиск по корням — тоже", () => {
    assert.equal(jarvisPolicy("Read", { file_path: path.join(paths.claudeDir, ".credentials.json") })?.behavior, "deny");
    assert.equal(jarvisPolicy("Read", { file_path: paths.claudeJson })?.behavior, "deny");
    assert.equal(jarvisPolicy("Read", { file_path: path.join(paths.documents, "ACME", ".env.local") })?.behavior, "deny");
    assert.equal(jarvisPolicy("Grep", { pattern: "accessToken", path: paths.claudeDir })?.behavior, "deny");
    assert.equal(jarvisPolicy("Glob", { pattern: "**/*", path: paths.home })?.behavior, "deny");
    assert.equal(jarvisPolicy("Read", { file_path: path.join(paths.documents, "ACME", "PROJECT.md") })?.behavior, "allow");
    assert.equal(jarvisPolicy("Grep", { pattern: "x", path: path.join(paths.claudeDir, "projects") })?.behavior, "allow");
  });

  ok("задачи: добавить и закрыть по тексту, формат строки сохраняется", () => {
    const md = "# Задачи\n\n## В работе\n\n- [ ] **Старое** — [[jarvis]], с 2026-11-19\n\n## Жду\n\n## Сделано\n";
    const added = addTo(md, "Жду", "Ответ от **покупателя**", "print-shop", "2026-11-20");
    assert.match(added, /## Жду\n\n- \[ \] \*\*Ответ от покупателя\*\* — \[\[print-shop\]\], с 2026-11-20 <!--jarvis:[a-f0-9]{24}-->\n/);
    const { md: closed, title } = completeIn(added, "старое", "2026-11-21");
    assert.equal(title, "Старое");
    assert.match(closed, /## Сделано\n\n- \[x\] \*\*Старое\*\* — \[\[jarvis\]\], 2026-11-21/);
    assert.equal(parse(closed).filter((t) => !t.done).length, 1);
    assert.throws(() => completeIn(closed, "нет такой"), /не найдена/);
  });
  ok("задачи: по полному названию закрывается именно эта задача, а не та, в чьём названии оно встречается", () => {
    const md = "# Задачи\n\n## Жду\n\n- [ ] **Проверить сайт клиента до пятницы** — [[orion]], с 2026-11-20\n- [ ] **Проверить сайт** — [[acme]], с 2026-11-21\n\n## Сделано\n";
    const { md: closed, title } = completeIn(md, "Проверить сайт", "2026-11-21");
    assert.equal(title, "Проверить сайт");
    assert.match(closed, /- \[ \] \*\*Проверить сайт клиента до пятницы\*\*/);
    assert.match(closed, /- \[x\] \*\*Проверить сайт\*\* — \[\[acme\]\], 2026-11-21/);
  });
  fs.rmSync(projDir, { recursive: true, force: true });

  ok("блок «Коротко»: строки с жирным и без, этап «N из M»", () => {
    const md = "# X\n\n> **Сейчас:** чиню вход\n> Дальше: оплата\n> От тебя: ничего\n> Этап: 2 из 5\n\nТекст\n> Сейчас: цитата ниже не та";
    assert.deepEqual(parseBrief(md), { now: "чиню вход", next: "оплата", you: "ничего", stage: [2, 5] });
    assert.equal(parseBrief("# Без блока\n\nПросто текст"), null);
  });
  {
    // Подсказки Джарвиса: пока проект работает — не пишем; после записи — не чаще MIN_GAP, даже если отпечаток сдвинулся.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-brief-"));
    const T = Date.now();
    const proj = { id: "doc:demo", name: "Demo", path: dir, kind: "documents", brief: null, lastAt: T - 3600e3, mdChangedAt: null, hasProjectMd: false } as any;
    const busy = { ...proj, id: "doc:busy", name: "Busy", lastAt: T - 60e3 } as any;
    let calls = 0;
    const ask = async () => (calls++, { now: "идёт работа", next: "проверить", you: "ничего" });
    const b = new Briefs({ projects: () => [proj, busy], sessionsOf: () => [], titleOf: () => "", onChange: () => undefined, ask, persist: false });
    b.plan(T);
    await b.tick();
    proj.lastAt = T - 3600e3 + 5000; // в проекте что-то сдвинулось на секунды
    b.plan(T + 10e3);
    await b.tick();
    await b.tick();
    ok("подсказки: работающий проект не трогаем, после записи — пауза, даже если отпечаток сдвинулся", () => {
      assert.equal(calls, 1);
      assert.equal(b.store["doc:demo"]?.now, "идёт работа");
      assert.equal(b.store["doc:busy"], undefined);
    });
    b.force("doc:demo");
    await b.tick();
    ok("подсказки: кнопка «Обновить» работает вне паузы", () => assert.equal(calls, 2));
    // Сбой: каждая попытка — вызов модели, поэтому упавшая подсказка ждёт ту же паузу; кнопка её снимает
    let tries = 0;
    const gone = { ...proj, id: "doc:gone", name: "Gone", path: path.join(dir, "удалена") } as any;
    const bad = new Briefs({ projects: () => [proj, gone], sessionsOf: () => [], titleOf: () => "", onChange: () => undefined, persist: false, ask: async () => {
      tries++;
      throw new Error("нет сети");
    } });
    for (const at of [T, T + 10 * 60e3]) {
      bad.plan(at);
      await bad.tick();
      await bad.tick();
    }
    const paused = tries;
    bad.force("doc:demo");
    await bad.tick();
    bad.plan(Date.now() + MIN_GAP_MS + 1000);
    ok("подсказки: после сбоя модель не зовётся до конца паузы, кнопка зовёт сразу; проект без папки в очередь не встаёт", () => {
      assert.deepEqual([paused, tries, bad.pending], [1, 2, 1]);
      assert.match(bad.lastError!, /Demo: нет сети/);
    });
    // Ответ сверяет ядро: схему держит программа, и обещать за неё нечего
    const asked: any[] = [];
    const replies: unknown[] = [{ next: "без главного" }, "строка", null, { now: "  " }, { now: " Готово ", next: 5, you: "" }];
    const odd = new Briefs({ projects: () => [proj], sessionsOf: () => [], titleOf: () => "", onChange: () => undefined, persist: false, ask: async (o) => (asked.push(o), replies.shift()) });
    const errors: (string | null)[] = [];
    for (let i = 0; i < 5; i++) {
      odd.force("doc:demo");
      await odd.tick();
      errors.push(odd.lastError);
    }
    ok("подсказки: карточка без «сейчас» и ответ не объектом — сбой, а не пустая карточка; годная чистится, чужие поля пусты; схема строгая — все поля обязательны, лишних нет", () => {
      for (const e of errors.slice(0, 4)) assert.equal(e, "Demo: модель не вернула карточку");
      assert.equal(errors[4], null);
      const { now, next, you } = odd.store["doc:demo"]!;
      assert.deepEqual([now, next, you], ["Готово", "", "ничего"]);
      const { schema, signal, system } = asked[0];
      assert.deepEqual([schema.required, Object.keys(schema.properties), schema.additionalProperties], [["now", "next", "you"], ["now", "next", "you"], false]);
      assert.ok(signal instanceof AbortSignal && /карточку состояния/.test(system));
    });
    // Программа не вошла в подписку: проект ждёт входа в очереди, а не четыре часа паузы
    let signedIn = false;
    const auth = new Briefs({ projects: () => [proj], sessionsOf: () => [], titleOf: () => "", onChange: () => undefined, persist: false, ask: async () => {
      if (!signedIn) throw new SignInError("ChatGPT");
      return { now: "ок", next: "", you: "" };
    } });
    auth.force("doc:demo");
    await auth.tick();
    const waiting = [auth.pending, auth.lastError];
    signedIn = true;
    await auth.tick();
    ok("подсказки: программа не вошла — слова о входе, проект остаётся в очереди и пишется сразу после входа", () => {
      assert.deepEqual(waiting, [1, "Demo: Войди в ChatGPT: Настройки → Подписки."]);
      assert.deepEqual([auth.pending, auth.lastError, auth.store["doc:demo"]?.now], [0, null, "ок"]);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  ok("итог сессии: без разметки и статуса, подчёркивания в словах целы", () => {
    assert.equal(outcomeText("**DONE_WITH_CONCERNS** — узел `push_latch` готов, см. [файл](x.md)"), "узел push_latch готов, см. файл");
  });
  ok("этапы: короткие названия из нумерованного списка", () => {
    const md = "## Этапы\n\n1. Ресерч: как это делают другие.\n2. Панель — проекты и сессии\n3) **Управление** из панели\n\n## Где мы\n1. не этап";
    assert.deepEqual(parseStages(md), ["Ресерч", "Панель", "Управление из панели"]);
  });
  ok("утренний обход: время наступило, сегодня не было, не поздно", () => {
    const s = { morning: { enabled: true, time: "09:00" }, lastMorning: null as string | null };
    assert.equal(morningDue(s, new Date(2026, 10, 20, 8, 59)), false);
    assert.equal(morningDue(s, new Date(2026, 10, 20, 9, 0)), true);
    assert.equal(morningDue({ ...s, lastMorning: "2026-11-20" }, new Date(2026, 10, 20, 10, 0)), false);
    assert.equal(morningDue(s, new Date(2026, 10, 20, 23, 0)), false);
    assert.equal(morningDue({ ...s, morning: { enabled: false, time: "09:00" } }, new Date(2026, 10, 20, 10, 0)), false);
    assert.equal(validTime("9:00"), false);
    assert.equal(validTime("09:30"), true);
  });

  // ---------- Этап 5: модель на лету, делегирование с обратным отчётом, пересменка, гейт лимита ----------

    ok("политика чтения: Grep защищает .env и inspectPolicy блокирует запись и Bash", () => {
    const g1 = jarvisPolicy("Grep", { pattern: "token", path: path.join(paths.documents, "ACME") }) as any;
    assert.equal(g1.behavior, "allow");
    assert.equal(g1.updatedInput.glob, SECRET_EXCLUDE);
    assert.ok(SECRET_EXCLUDE.startsWith("!**/.env* "));
    assert.equal(jarvisPolicy("Grep", { pattern: "x", glob: "*.env" })?.behavior, "deny");
    assert.equal(jarvisPolicy("Read", { file_path: path.join(paths.documents, "ACME", "server.pem") })?.behavior, "deny");
    assert.equal(inspectPolicy("Read", { file_path: path.join(paths.documents, "ACME", "README.md") }).behavior, "allow");
    assert.equal(inspectPolicy("Edit", { file_path: path.join(paths.documents, "ACME", "README.md") }).behavior, "deny");
    assert.equal(inspectPolicy("Bash", { command: "ls" }).behavior, "deny");
  });

  ok("файлы секретов: один список имён для разведки, Джарвиса, автоодобрения, копии проекта и отправки на сайт", () => {
    const secret = [".env", ".ENV", ".env.local", ".env.production.local", ".envrc", "server.pem", "x.key", "cert.p12", "id_ed25519.pub", ".npmrc", ".git-credentials", ".credentials.json", ".claude.json", "credentials.json", "Service-Account.json", "client_secret_1.json", "secrets.yaml", "prod.tfvars", "vault.json", "jarvis-keys-2026-01-01.json"];
    const plain = [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.local.example", "app.environment.ts", "list.key.ts", "credentials.ts", "vault.ts", "secretary.md", "environment.ts", "package.json"];
    const at = (n: string) => path.join(paths.documents, "ACME", n);
    for (const n of secret) {
      assert.ok(secretName(n) && isSecretPath(at(n)), n);
      for (const p of [inspectPolicy, jarvisPolicy]) assert.equal(p("Read", { file_path: at(n) })?.behavior, "deny", n);
      // и без папки, и в записи git «ревизия:путь»
      for (const cmd of [`cat conf/${n}`, `cat ${n}`, `git show HEAD:${n}`, `git show HEAD:conf/${n}`, `git diff main -- ${n}`]) assert.equal(classifyCommand(cmd, projDir).safe, false, cmd);
      assert.equal(secretUpload([at(n)], projDir), true, n);
      // исключения поиска — та же таблица шаблонами: имя из списка обязано попасть хотя бы под один
      assert.ok(SECRET_EXCLUDE.split(" ").some((g) => path.matchesGlob(`a/${n.toLowerCase()}`, g.slice(1))), n);
    }
    for (const n of plain) {
      assert.ok(!secretName(n) && !isSecretPath(at(n)), n);
      for (const p of [inspectPolicy, jarvisPolicy]) assert.equal(p("Read", { file_path: at(n) })?.behavior, "allow", n);
      assert.equal(classifyCommand(`cat conf/${n}`, projDir).safe, true, n);
    }
    // Служебные папки целиком, настройки агентов — под каждым именем; похожее имя — обычная папка
    for (const dir of [".git", ".claude", ".ssh", ".agents", ".agent", "_agents", "_AGENT"]) assert.equal(secretUpload([at(`${dir}/a.json`)], projDir), true, dir);
    for (const dir of ["agents", ".agentsx", "my_agent", "agent_", ".github"]) assert.equal(secretUpload([at(`${dir}/a.json`)], projDir), false, dir);
    for (const cmd of ["cat id_rsa", "ls id_rsa*", "cat gcp.credentials.json", "cat .credentials/token", "git show :0:.env", "git show ':(top).env'"]) assert.equal(classifyCommand(cmd, projDir).safe, false, cmd);
    // «credentials» без расширения: файл — секрет; папка, ветка и голое слово — нет
    fs.mkdirSync(path.join(projDir, "src", "credentials"), { recursive: true });
    fs.mkdirSync(path.join(projDir, "aws"), { recursive: true });
    fs.writeFileSync(path.join(projDir, "aws", "credentials"), "x");
    for (const cmd of ["ls src/credentials", "grep -rn foo src/credentials", "git diff main -- src/credentials", "git log feature/credentials", "cd src && ls credentials", "git diff -- . ':!.env'"]) assert.equal(classifyCommand(cmd, projDir).safe, true, cmd);
    for (const cmd of ["cat aws/credentials", "cd aws && cat credentials", "cat nowhere/credentials", "git show HEAD:nowhere/credentials", "git diff main -- nowhere/credentials", "cat credentials*"]) assert.equal(classifyCommand(cmd, projDir).safe, false, cmd);
    fs.mkdirSync(path.join(projDir, "credentials"), { recursive: true });
    assert.equal(isSecretPath(path.join(projDir, "credentials")), false);
    assert.equal(isSecretPath(path.join(projDir, "nowhere", "credentials")), true);
    // Поиск по папке выше домашней прошёл бы и по ней самой; соседние и вложенные папки — обычные
    for (const up of [paths.home, path.dirname(paths.home), path.parse(paths.home).root]) assert.equal(isSecretPath(up), true, up);
    for (const side of [path.join(path.dirname(paths.home), "Public"), path.join(paths.home, "Documents")]) assert.equal(isSecretPath(side), false, side);
    assert.equal(classifyCommand("git log credentials", projDir).safe, true);
  });

  ok("файлы секретов: шаблон поиска судится по последнему звену; широкий glob у Grep получает исключения", () => {
    for (const g of [".env*", "*.env", "**/.env*", "**/.env", "{a,.env}", "**/*.{ts,pem}", "conf/*.key", "**/credentials.json", "*.ts,*.pem", "*.ts .npmrc", "id_rsa*", "[.]env"]) {
      for (const p of [inspectPolicy, jarvisPolicy]) {
        assert.equal(p("Glob", { pattern: g })?.behavior, "deny", g);
        assert.equal(p("Grep", { pattern: "x", glob: g })?.behavior, "deny", g);
      }
      assert.equal(freeFileUse("Glob", { pattern: g }, projDir), false, g);
    }
    for (const g of ["src/**/*.environment.ts", "src/**/*.key.ts", "**/*", "*", "**/*.ts", "*.local", "!**/dist/**"]) {
      assert.equal(inspectPolicy("Glob", { pattern: g }).behavior, "allow", g);
      const r = inspectPolicy("Grep", { pattern: "x", glob: g }) as any;
      // исключения стоят после своего шаблона: у ripgrep побеждает последний
      assert.deepEqual([r.behavior, r.updatedInput.glob], ["allow", `${g} ${SECRET_EXCLUDE}`]);
    }
    // что ищут внутри файлов — не имя файла
    assert.equal(freeFileUse("Grep", { pattern: "credentials|process\\.env" }, projDir), true);
  });

  {
    // Briefs уважает предохранитель квоты canSpend и пропускает архивные проекты.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-guard-"));
    const T = Date.now();
    const live = { id: "doc:live", name: "Live", path: dir, kind: "documents", status: "active", brief: null, lastAt: T - 3600e3, mdChangedAt: null, hasProjectMd: false } as any;
    const arch = { id: "doc:arch", name: "Arch", path: dir, kind: "documents", status: "archived", brief: null, lastAt: T - 3600e3, mdChangedAt: null, hasProjectMd: false } as any;
    let calls = 0;
    let allowed = false;
    const ask = async () => (calls++, { now: "ок", next: "дальше", you: "ничего" });
    const b = new Briefs({ projects: () => [live, arch], sessionsOf: () => [], titleOf: () => "", canSpend: () => allowed, onChange: () => undefined, ask, persist: false });
    b.plan(T);
    await b.tick();
    ok("подсказки: при сработавшем гейте лимита фон не зовёт модель, архив не попадает в очередь", () => {
      assert.equal(calls, 0);
      assert.equal(b.pending, 1);
    });
    await b.tick(true);
    ok("подсказки: ручной bypassGuard обходит паузу фона", () => {
      assert.equal(calls, 1);
      assert.equal(b.store["doc:live"]?.now, "ок");
      assert.equal(b.store["doc:arch"], undefined);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    // Уровень мышления «по умолчанию»: панель пишет рядом тот, на котором процесс работает на деле. Claude Code под SDK
    // называет его во входе перехватов (effort.level), движок Antigravity — в init; нет поля или мусор — просто «по умолчанию».
    const run = new Run(
      { kind: "worker", title: "Уровень", cwd: os.tmpdir(), projectId: "doc:x", parentRunId: null, role: null, model: "default", effort: null, mode: "auto", maxTurns: 5, options: {} },
      { query: (() => { throw new Error("модель в проверке не зовётся"); }) as never, emit: () => undefined, onQuota: () => undefined },
    );
    const initMsg = (extra: object) => run.onMessage({ type: "system", subtype: "init", session_id: "s-1", apiKeySource: "none", ...extra } as never);
    const hooks = run as unknown as Record<"stopHook" | "gateHook", (i: object, id: string | undefined, o: { signal: AbortSignal }) => Promise<unknown>>;
    const hook = (name: "stopHook" | "gateHook", extra: object) =>
      hooks[name]({ hook_event_name: name === "stopHook" ? "Stop" : "PreToolUse", session_id: "s-1", cwd: os.tmpdir(), tool_name: "Read", tool_input: {}, ...extra }, undefined, { signal: new AbortController().signal });
    ok("уровень мышления: до первого хода применённого нет", () => assert.equal(run.view().appliedEffort, undefined));
    initMsg({});
    ok("уровень мышления: init без поля effort применённого не даёт", () => assert.equal(run.view().appliedEffort, undefined));
    await hook("stopHook", { effort: { level: "medium" } });
    ok("уровень мышления: конец хода (Stop) называет применённый", () => assert.equal(run.view().appliedEffort, "medium"));
    await hook("gateHook", { effort: { level: "high" }, agent_id: "sub-1" });
    ok("уровень мышления: перехват изнутри субагента применённый не меняет", () => assert.equal(run.view().appliedEffort, "medium"));
    await hook("gateHook", { effort: { level: "turbo" } });
    ok("уровень мышления: неизвестный уровень из перехвата не показывается", () => assert.equal(run.view().appliedEffort, "medium"));
    await hook("gateHook", { effort: { level: "high" } });
    ok("уровень мышления: перехват перед инструментом обновляет применённый", () => assert.equal(run.view().appliedEffort, "high"));
    initMsg({});
    ok("уровень мышления: новый процесс без поля effort держит прежний до своего хода", () => assert.equal(run.view().appliedEffort, "high"));
    initMsg({ effort: "low" });
    ok("уровень мышления: init с полем effort (движок Antigravity) задаёт применённый", () => assert.equal(run.view().appliedEffort, "low"));
    initMsg({ effort: null });
    ok("уровень мышления: init с effort null — у модели уровня нет", () => assert.equal(run.view().appliedEffort, undefined));
    initMsg({ effort: "high" });
    await run.setEffort("low");
    ok("уровень мышления: смена уровня сбрасывает прежний применённый", () => {
      assert.equal(run.view().effort, "low");
      assert.equal(run.view().appliedEffort, undefined);
    });
    const revived = (applied: unknown) => {
      run.revive({ items: [], carry: [], held: null, heldFiles: [], media: 0, status: "stopped", createdAt: 1, updatedAt: 1, ctx: 0, output: 0, turnCut: null, appliedEffort: applied });
      return run.view().appliedEffort;
    };
    ok("уровень мышления: журнал возвращает последний применённый уровень", () => assert.equal(revived("xhigh"), "xhigh"));
    ok("уровень мышления: журнал без поля или с мусором — применённого нет", () => {
      assert.equal(revived(undefined), undefined);
      assert.equal(revived("turbo"), undefined);
    });
  }
}
