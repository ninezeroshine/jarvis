// Браузер агентов: сервер chrome-devtools (профиль Chrome «Агенты Jarvis»), блок-лист ядра, вердикт, лента, выключатель.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Control } from "../control.ts";
import { PORT, paths } from "../paths.ts";
import { CADDY_PORT, GATE_PORT, setOutside } from "../remote/outside.ts";
import { tempEnv, tempRoot } from "../run-temp.ts";
import { blockedArgs, browserVerdict, corePage, isCoreUrl, pagesFrom, pageUrl, withBlocklist, type Pages } from "../browser.ts";
import { emptyServices, endTurn, type FakeSession, fakeSettings, init, jarvisTools, multiSdk, ok, reply, say, tick } from "./kit.ts";

export async function browser() {
  const core = `127.0.0.1:${PORT}`;
  const T = "mcp__chrome-devtools__";
  // ---------- Чистые функции: адрес ядра, вердикт, вкладки, строка ленты, блок-лист ----------
  {
    ok("браузер: адрес ядра узнаётся в любой записи, чужой адрес с тем же портом и свой стенд — нет", () => {
      const isCore = (raw: string) => {
        const u = pageUrl(raw);
        return u instanceof URL && isCoreUrl(u);
      };
      for (const raw of [`http://${core}/`, `localhost:${PORT}`, `http://127.1:${PORT}/#/r/abc`, `http://2130706433:${PORT}`, "http://0x7f.0.0.1:4781/x", `http://LOCALHOST.:${PORT}`, `http://user@${core}/`, `http://[::1]:${PORT}/`, "http://app.localhost:4781", `https://${core}`])
        assert.equal(isCore(raw), true, raw);
      for (const raw of ["http://localhost:3000", "http://127.0.0.1:4790/", `https://example.com:${PORT}/`, `http://192.168.1.5:${PORT}`, "https://example.com/?next=shop", "example.com/catalog"]) assert.equal(isCore(raw), false, raw);
      setOutside("https://panel.example.net");
      try {
        for (const raw of ["https://panel.example.net/auth/", "PANEL.example.net.", "http://panel.example.net:8080", "https://p%61nel.example.net", `http://127.0.0.1:${GATE_PORT}`, `https://localhost:${CADDY_PORT}`]) assert.equal(isCore(raw), true, raw);
        for (const raw of ["https://example.net", "https://a.panel.example.net", "https://panel.example.net.evil.example"]) assert.equal(isCore(raw), false, raw);
        assert.ok(blockedArgs().includes("--blockedUrlPattern=*://panel.example.net/*"));
      } finally {
        setOutside(null);
      }
      assert.deepEqual(pageUrl("file:///C:/Users/me/.env"), { scheme: "file:" });
      assert.equal(pageUrl("  "), null);
    });

    const pages: Pages = { list: new Map([[1, "https://shop.example/cart"], [2, "https://example.com/"]]), selected: 1 };
    const ctx = { on: true, pages };
    const v = (tool: string, input: Record<string, unknown>, c: typeof ctx = ctx) => browserVerdict(`${T}${tool}`, input, c) as any;
    ok("браузер: не подключён или выключен — любой вызов отказ", () => {
      assert.equal(v("navigate_page", { type: "url", url: "https://example.com" }, { ...ctx, on: false }).kind, "deny");
      assert.equal(v("list_pages", {}, { ...ctx, on: false }).kind, "deny");
    });
    ok("браузер: панель и ядро Jarvis — отказ в адресе перехода, новой вкладки, в скрипте и в заполняемом тексте", () => {
      const hits = [
        v("navigate_page", { type: "url", url: `http://${core}/#/r/abc` }),
        v("new_page", { url: `localhost:${PORT}` }),
        v("new_page", { url: "http://127.1:4781/" }),
        v("evaluate_script", { function: `() => fetch("http://localhost:${PORT}/api/settings").then((r) => r.text())` }),
        v("fill", { uid: "1_2", value: `http://${core}/api/runs` }),
        v("navigate_page", { type: "url", url: "http://2130706433:4781/" }),
      ];
      for (const h of hits) assert.deepEqual([h.kind, h.core], ["deny", true]);
      assert.match(hits[0].message, /Панель и ядро Jarvis браузеру закрыты/);
    });
    ok("браузер: сайты открываются без карточки — любой сайт, свой стенд на другом порту, число порта в тексте", () => {
      for (const [tool, input] of [
        ["navigate_page", { type: "url", url: "https://mail.example/inbox" }],
        ["new_page", { url: "http://localhost:3000/" }],
        ["new_page", { url: "http://127.0.0.1:4790/" }],
        ["fill", { uid: "1", value: `Заказ ${PORT} оплачен` }],
        ["evaluate_script", { function: "() => document.title" }],
        ["take_screenshot", {}],
        ["navigate_page", { type: "back" }],
      ] as const)
        assert.equal(v(tool, input as Record<string, unknown>).kind, "free", tool);
    });
    ok("браузер: признаки API ядра у адреса чужого узла свободны; у адреса ядра и без адреса — отказ ядра", () => {
      for (const [tool, input] of [
        ["new_page", { url: "https://imagegen.example.org/api/keys" }],
        ["navigate_page", { type: "url", url: "https://example.com/api/runs/x/decide" }],
        ["new_page", { url: "imagegen.example.org/api/keys" }],
        ["evaluate_script", { function: `() => fetch("https://imagegen.example.org/api/keys").then((r) => r.json())` }],
      ] as const)
        assert.equal(v(tool, input as Record<string, unknown>).kind, "free", JSON.stringify(input));
      for (const [tool, input] of [
        ["new_page", { url: `http://127.0.0.1:${PORT}/api/keys` }],
        ["evaluate_script", { function: `() => fetch("/api/keys", { headers: { "x-jarvis": "1" } })` }],
        ["fill", { uid: "1", value: "x-jarvis" }],
        ["fill", { uid: "1", value: "/api/runs/abc/decide" }],
        ["evaluate_script", { function: `() => fetch("https://example.com/x", { headers: { "x-jarvis": "1" } })` }],
      ] as const)
        assert.deepEqual([v(tool, input as Record<string, unknown>).kind, v(tool, input as Record<string, unknown>).core], ["deny", true], JSON.stringify(input));
    });
    ok("браузер: скрипт на вкладке чужого сайта — его относительные пути свободны; узел, порт и заголовок ядра, неизвестная вкладка — отказ", () => {
      const tabs = { on: true, pages: { list: new Map([[1, "https://shop.example/cart"], [2, "about:blank"], [3, "New Tab"], [4, "http://localhost:3000/"]]), selected: 1 } as Pages };
      const at = (selected: number | null) => ({ on: true, pages: { ...tabs.pages, selected } });
      const js = (code: string, extra: Record<string, unknown> = {}, c = tabs) => v("evaluate_script", { function: `async () => { ${code} }`, ...extra }, c);
      const keys = `return (await fetch("/api/keys")).json()`;
      for (const got of [
        js(keys),
        js(`for (const p of ["/system/engines", "/queue", '/api/keys?all=1', "/api/remote"]) await fetch(p)`),
        js("await fetch(`/api/runs/${id}/decide`, { method: 'POST' })"),
        js(`await fetch("https://cdn.example/x"); ${keys}`),
        js(keys, { pageId: 1 }, at(2)),
        js(keys, {}, at(4)),
      ])
        assert.equal(got.kind, "free");
      const denied: [string, any][] = [
        ["адрес ядра рядом", js(`${keys}; fetch("http://${core}/")`)],
        ["адрес ядра в другой записи рядом", js(`fetch("http://2130706433:${PORT}/x"); ${keys}`)],
        ["x-jarvis рядом", js(`fetch("/api/keys", { headers: { "x-jarvis": "1" } })`)],
        ["x-jarvis в самом пути", js(`fetch("/api/keys?x-jarvis=1")`)],
        ["приклеен к локальному узлу", js(`fetch("http://127.0.0.1:" + p + "/api/keys")`)],
        ["локальный узел в переменной", js(`const b = "//localhost:" + p; fetch(new URL("/api/keys", b))`)],
        ["локальный узел числом", js(`const b = "http://2130706433"; fetch(new URL("/api/keys", b))`)],
        ["порт ядра в переменной", js(`const p = ${PORT}; fetch(new URL("/api/keys", h + p))`)],
        ["узел из переменной", js("fetch(`http://${h}/x`); fetch('/api/keys')")],
        ["приклеен к неизвестному", js(`fetch(base + "/api/keys")`)],
        ["дописан к неизвестному", js(`u += "/api/keys"; fetch(u)`)],
        ["внутри шаблона", js("fetch(`${base}/api/keys`)")],
        ["вложен в шаблон", js('fetch(`${base}${"/api/keys"}`)')],
        ["пустая вкладка", js(keys, {}, at(2))],
        ["вкладка без адреса", js(keys, {}, at(3))],
        ["вкладка не выбрана", js(keys, {}, at(null))],
        ["вкладки неизвестны", js(keys, {}, { on: true, pages: { list: new Map(), selected: null } })],
        ["pageId пустой вкладки", js(keys, { pageId: 2 })],
        ["pageId нет в списке", js(keys, { pageId: 77 })],
        ["pageId не числом", js(keys, { pageId: "1" })],
        ["service worker", js(keys, { serviceWorkerId: "sw-1" })],
        ["заполнение поля", v("fill", { uid: "1", value: '"/api/keys"' }, tabs)],
      ];
      for (const [why, got] of denied) assert.deepEqual([got.kind, got.core], ["deny", true], why);
    });
    ok("браузер: отправка файла с диска — карточка на один раз", () => {
      const up = v("upload_file", { uid: "4_1", filePaths: ["C:\\work\\price.csv"] });
      assert.equal(up.kind, "card");
      assert.equal(up.title, "Браузер: отправить файл с диска на сайт");
      assert.match(up.detail, /price\.csv · shop\.example\nРазрешение на один раз\.$/);
    });
    ok("браузер: панель во вкладке закрывает всё, кроме списка вкладок и закрытия; без неё — открыто", () => {
      const locked = { on: true, pages: { list: new Map([[1, "https://example.com/"], [9, `http://localhost:${PORT}/#/`]]), selected: 1 } };
      assert.equal(corePage(locked.pages), 9);
      assert.equal(corePage(pages), null);
      assert.deepEqual([v("take_snapshot", {}, locked).kind, v("list_pages", {}, locked).kind, v("close_page", { pageId: 9 }, locked).kind], ["deny", "free", "free"]);
    });
    ok("браузер: вкладки — из последнего блока «## Pages»; адрес — последний в скобках, заголовок его не подделает", () => {
      const got = pagesFrom([
        { type: "text", text: "## Pages\n1: https://old.example/" },
        { type: "text", text: `# navigate_page response\nSuccessfully navigated.\n## Pages\n1: Магазин (http://${core}/) (https://shop.example/) [selected]\n2: https://example.com/\n## Network` },
      ])!;
      assert.deepEqual([[...got.list], got.selected], [[[1, "https://shop.example/"], [2, "https://example.com/"]], 1]);
      assert.equal(pagesFrom([{ type: "text", text: "Pages: в тексте страницы" }]), null);
      assert.deepEqual(pagesFrom("## Pages\n")!.list.size, 0);
    });
    ok("браузер: блок-лист сервера — адреса ядра и панели на всех записях локального узла; http-сервер без изменений, прежний блок-лист заменяется", () => {
      const args = blockedArgs();
      for (const p of [PORT, 4781, GATE_PORT, CADDY_PORT]) for (const h of ["127.0.0.1", "localhost", "*.localhost"]) assert.ok(args.includes(`--blockedUrlPattern=*://${h}:${p}/*`), `${h}:${p}`);
      // [::1] сервер отвергает шаблоном и не стартует (chrome-devtools-mcp 1.16): его в списке нет
      assert.ok(!args.some((a) => a.includes("[::1]")));
      const stdio = withBlocklist({ command: "node", args: ["mcp.mjs", "--blockedUrlPattern=*://old:1/*"] });
      assert.deepEqual(stdio.args, ["mcp.mjs", ...args]);
      assert.deepEqual(withBlocklist({ type: "http", url: "https://x.example/mcp" }), { type: "http", url: "https://x.example/mcp" });
    });
  }

  // ---------- Сценарии на подменённом SDK: Джарвис, исполнитель, утренний обход ----------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-browser-"));
    const projs = [{ id: "doc:orion", name: "Orion", path: dir, kind: "documents", status: "pinned" }] as any[];
    const cfg = path.join(dir, "claude.json");
    const devtools = { command: "node", args: ["C:\\fake\\chrome-devtools\\mcp.mjs"] };
    // Временная папка — общая, а не папка запуска: замок и Chrome одни на всех
    const ready = { ...devtools, env: tempEnv(tempRoot), args: [...devtools.args, ...blockedArgs()] };
    fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { context7: { command: "c7" }, "chrome-devtools": devtools } }));
    let cur = fakeSettings({ browser: { on: true } });
    const patches: any[] = [];
    const { sessions, q } = multiSdk();
    const c = new Control({
      emit: () => undefined,
      projects: () => projs,
      ...emptyServices,
      settings: () => cur,
      applySettings: async (p: unknown) => (patches.push(p), cur),
      query: q,
      persist: false,
      reportGapMs: 0,
      mcpConfig: cfg,
    } as any);
    const opts = () => ({ signal: new AbortController().signal });
    const hookOf = (s: FakeSession) => (tool: string, tool_input: Record<string, unknown>) => s.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: tool, tool_input, tool_use_id: "t" }, "t", opts());
    const decision = (o: any) => o.hookSpecificOutput?.permissionDecision ?? null;
    const notes = (r: { items: any[] }, tone: string) => r.items.filter((x) => x.k === "note" && x.tone === tone).map((x) => x.text as string);
    const server = (s: FakeSession) => s.options.mcpServers?.["chrome-devtools"];

    const j = c.sendJarvis("Глянь цену на example.com");
    await tick();
    const js = sessions[0]!;
    init(js, "jb-1");
    ok("Джарвис с браузером получает сервер chrome-devtools с блок-листом ядра и перехват", () => {
      assert.deepEqual(server(js), ready);
      assert.equal(js.options.strictMcpConfig, true);
      assert.deepEqual([js.options.extraArgs, js.options.disallowedTools], [undefined, undefined]);
      assert.deepEqual([js.options.hooks.PreToolUse[0].matcher, js.options.hooks.PreToolUse[0].onFailure], [undefined, "block"]);
      assert.ok(js.options.systemPrompt.append.includes(T));
      assert.equal(j.view().browser, true);
    });
    const jHook = hookOf(js);
    const panelNav = await jHook(`${T}navigate_page`, { type: "url", url: `http://${core}/#/r/${j.id}` });
    const panelAgain = await jHook(`${T}evaluate_script`, { function: `() => { location = "http://localhost:${PORT}" }` });
    const freshNav = await jHook(`${T}navigate_page`, { type: "url", url: "https://example.org/x" });
    const notBrowser = await jHook("Read", { file_path: path.join(paths.data, "vault.json") });
    const freshUse = await js.options.canUseTool(`${T}navigate_page`, { type: "url", url: "https://example.org/x" }, opts());
    const panelUse = await js.options.canUseTool(`${T}new_page`, { url: `http://${core}/` }, opts());
    ok("Джарвис с браузером: панель — отказ (заметка владельцу — один раз), новый сайт — без карточки, остальное перехват не трогает", () => {
      assert.deepEqual([decision(panelNav), decision(panelAgain), decision(freshNav)], ["deny", "deny", null]);
      assert.match(panelNav.hookSpecificOutput.permissionDecisionReason, /Панель и ядро Jarvis браузеру закрыты/);
      assert.equal(notes(j, "coral").filter((t) => t.startsWith("Браузер: агент обратился к панели")).length, 1);
      assert.deepEqual(notBrowser, {});
      assert.deepEqual([freshUse.behavior, panelUse.behavior], ["allow", "deny"]);
      assert.equal(j.items.filter((x) => x.k === "permission").length, 0);
    });

    // Лента: строки словами, сайт выбранной вкладки по ответу сервера, скриншот без base64
    const pagesBlock = (lines: string) => ({ type: "text", text: `## Pages\n${lines}` });
    reply(js, { type: "tool_use", id: "b1", name: `${T}new_page`, input: { url: "https://example.com/catalog" } });
    js.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", content: [{ type: "text", text: "# new_page response" }, pagesBlock("1: about:blank\n5: Магазин (https://shop.example/) [selected]")] }] } });
    await tick();
    reply(js, { type: "tool_use", id: "b2", name: `${T}take_screenshot`, input: {} });
    const b64 = "iVBORw0KGgo".repeat(400);
    js.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b2", content: [{ type: "text", text: "Took a screenshot." }, { type: "image", data: b64, mimeType: "image/png" }] }] } });
    await tick();
    // Растяжка: панель во вкладке (сервер поднят без блок-листа или страница успела открыться)
    reply(js, { type: "tool_use", id: "b3", name: `${T}list_pages`, input: {} });
    js.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b3", content: [pagesBlock(`5: Jarvis (http://localhost:${PORT}/#/) [selected]`)] }] } });
    await tick();
    const lockedRead = await jHook(`${T}take_snapshot`, {});
    const lockedClose = await jHook(`${T}close_page`, { pageId: 5 });
    reply(js, { type: "tool_use", id: "b4", name: `${T}close_page`, input: { pageId: 5 } });
    js.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b4", content: [pagesBlock("1: about:blank [selected]")] }] } });
    await tick();
    const afterClose = await jHook(`${T}new_page`, { url: "https://example.com/" });
    ok("растяжка: панель во вкладке — заметка владельцу и отказ на всё, кроме закрытия вкладки; после закрытия браузер снова открыт", () => {
      assert.equal(notes(j, "coral").filter((t) => t.includes("во вкладке 5 открылась панель Jarvis")).length, 1);
      assert.deepEqual([decision(lockedRead), decision(lockedClose), decision(afterClose)], ["deny", null, null]);
    });

    // Исполнитель: браузер — запуску «с браузером» и запуску, которому сервер назвали в задаче
    reply(js, say("Смотрю."));
    await endTurn(js);
    const plainSent = await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role: "work", task: "Поправь заголовок на главной странице" }, {});
    const withSent = await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role: "work", task: "Обойди магазины и собери цены на датчики", browser: true }, {});
    const namedSent = await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role: "work", task: "Проверь вёрстку через chrome-devtools" }, {});
    const inspectSent = (await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role: "inspect", task: "Посмотри страницу каталога в браузере", browser: true }, {})).content[0].text as string;
    await tick();
    const [plainW, withW, namedW] = [...c.runs.values()].filter((r) => r.kind === "worker");
    const [plainS, withS, namedS] = [sessions[1]!, sessions[2]!, sessions[3]!];
    const plainUse = await plainS.options.canUseTool(`${T}new_page`, { url: "https://example.com/" }, opts());
    const wHook = hookOf(withS);
    const wFresh = await wHook(`${T}new_page`, { url: "https://mail.example/inbox" });
    const wPanel = await wHook(`${T}navigate_page`, { type: "url", url: `http://${core}/api/runs/${withW!.id}/decide` });
    const wPush = await wHook("Bash", { command: "git push" });
    const wUpload = await wHook(`${T}upload_file`, { uid: "1", filePaths: [path.join(dir, "price.csv")] });
    ok("исполнитель: сервер браузера с блок-листом получает запуск «с браузером» и запуск с сервером в задаче; у остальных его нет и вызов — отказ", () => {
      assert.match(plainSent.content[0].text, /запущен/);
      assert.match(withSent.content[0].text, /запущен/);
      assert.match(namedSent.content[0].text, /запущен/);
      assert.match(inspectSent, /^Не отправил: Браузер даётся только исполнителю с правками/);
      assert.deepEqual([plainW!.view().browser, withW!.view().browser, namedW!.view().browser], [false, true, false]);
      assert.deepEqual([server(plainS), server(withS), server(namedS)], [undefined, ready, ready]);
      assert.deepEqual([withS.options.extraArgs, withS.options.strictMcpConfig], [undefined, true]);
      assert.match(withS.options.systemPrompt.append, /Ты агент-исполнитель[\s\S]+Браузер агентов\./);
      assert.ok(!plainS.options.systemPrompt.append.includes("Браузер агентов"));
      assert.deepEqual([plainS, withS, namedS, sessions[0]!].map((s) => s.options.systemPrompt.append.includes("в этом запуске нет")), [true, false, false, false]);
      assert.equal(plainUse.behavior, "deny");
    });
    ok("исполнитель с браузером (Обычный, режим auto): панель — отказ, новый сайт — без карточки, отправка файла — на карточку; жёсткий список как раньше", () => {
      assert.equal(withW!.mode, "auto");
      assert.deepEqual([decision(wFresh), decision(wPanel), decision(wPush), decision(wUpload)], [null, "deny", "ask", "ask"]);
    });
    fs.writeFileSync(path.join(dir, "price.csv"), "x");
    fs.writeFileSync(path.join(dir, ".env"), "KEY=fake");
    const upload = (files: string[]) => withS.options.canUseTool(`${T}upload_file`, { uid: "1", filePaths: files }, opts());
    const autoUp = upload([path.join(dir, "price.csv")]);
    await tick();
    const autoCard = withW!.items.findLast((x) => x.k === "permission") as any;
    c.decide(withW!.id, autoCard.id, { kind: "permission", allow: true });
    const autoRes = await autoUp;
    cur = { ...cur, jarvisAccess: "turbo" } as any;
    const turboUp = await upload([path.join(dir, "price.csv")]);
    const turboSecret = upload([path.join(dir, ".env")]);
    await tick();
    const secretCard = withW!.items.findLast((x) => x.k === "permission") as any;
    c.decide(withW!.id, secretCard.id, { kind: "permission", allow: false });
    const secretRes = await turboSecret;
    cur = { ...cur, jarvisAccess: "normal" } as any;
    ok("отправка файла с диска: на Обычном и Авто — карточка на один раз; на Турбо — без вопроса строкой в ленте; секретный файл — карточка и на Турбо", () => {
      assert.deepEqual([autoCard.title, autoCard.rule, autoCard.runGrant, autoRes.behavior], ["Браузер: отправить файл с диска на сайт", "загрузка файлов на сайт", undefined, "allow"]);
      assert.equal(turboUp.behavior, "allow");
      assert.ok(withW!.items.some((x: any) => x.k === "auto" && x.label === "Турбо · без вопроса · загрузка файлов на сайт" && x.command.endsWith("price.csv")));
      assert.notEqual(secretCard.id, autoCard.id);
      assert.deepEqual([(withW!.items.find((x: any) => x.id === secretCard.id) as any).state, secretRes.behavior], ["denied", "deny"]);
    });
    await jarvisTools(js).propose_session.handler({ project: "Orion", task: "Собери цены на датчики по магазинам", mode: "auto", why: "нужен обход сайтов", browser: true }, {});
    const prop = j.items.findLast((x) => x.k === "proposal") as any;
    const planned = c.answerProposal(j.id, prop.id, true, { mode: "plan" })!;
    ok("запуск с браузером: разведке и плану — отказ; предложение несёт отметку, а смена режима карточки на «план» её снимает", () => {
      assert.throws(() => c.startWorker({ projectId: "doc:orion", task: "Посмотри страницу", model: "claude-haiku-5-5", mode: "plan", role: "plan", browser: true }), /только исполнителю с правками/);
      assert.throws(() => c.startWorker({ projectId: "doc:orion", task: "Посмотри страницу", model: "claude-haiku-5-5", mode: "default", role: "inspect", browser: true }), /только исполнителю с правками/);
      assert.equal(prop.browser, true);
      assert.deepEqual([planned.role, planned.view().browser], ["plan", false]);
    });

    const ownerFields = [
      { browser: { on: true } },
      { access: "turbo", jarvisAccess: "turbo", normal: { servers: true, projectDeletes: true } },
      { engineTiers: { codex: { top: "terra" } }, engineGuards: { codex: 100 } },
      { reportWaitMin: 20 },
      { workerTurns: 1000 },
      { autoHandoff: { enabled: false, minCtx: 50_000, heavyCtx: 0 } },
      { arsenal: { skillsOff: [] } },
      { consultants: { echo: { on: true } } },
    ];
    const patchStart = patches.length;
    for (const fields of ownerFields) await jarvisTools(js).self_config.handler({ autoChainLimit: 1, ...fields }, {});
    ok("self_config меняет длину цепочки и отбрасывает настройки, доступные только владельцу", () => {
      const changes = patches.slice(patchStart);
      assert.equal(changes.length, ownerFields.length);
      ownerFields.forEach((fields, i) => assert.deepEqual(changes[i], { autoChainLimit: 1 }, Object.keys(fields).join(", ")));
    });

    // Выключатель владельца действует сразу, процесс поднимается заново без браузера
    cur = { ...cur, browser: { on: false } };
    const offHook = await jHook(`${T}new_page`, { url: "https://example.com/" });
    const offWorker = await wHook(`${T}take_snapshot`, {});
    const offNamed = await hookOf(namedS)(`${T}take_snapshot`, {});
    assert.throws(() => c.startWorker({ projectId: "doc:orion", task: "Обойди магазины", model: "claude-haiku-5-5", mode: "auto", browser: true }), /Браузер выключен в настройках панели/);
    const offDispatch = (await jarvisTools(js).dispatch_worker.handler({ project: "Orion", role: "work", task: "Обойди магазины и собери цены", browser: true }, {})).content[0].text as string;
    c.browserChanged();
    await tick();
    const before = sessions.length;
    c.sendJarvis("Ещё вопрос");
    await tick();
    const js2 = sessions.at(-1)!;
    ok("выключатель владельца: живой процесс получает отказ сразу, простаивающий закрывается, следующий поднимается без сервера браузера; сервер по имени в задаче выключатель не трогает", () => {
      assert.deepEqual([decision(offHook), decision(offWorker), decision(offNamed)], ["deny", "deny", null]);
      assert.match(offHook.hookSpecificOutput.permissionDecisionReason, /не подключён или выключен владельцем/);
      assert.match(offDispatch, /^Не отправил: Браузер выключен в настройках панели/);
      assert.equal(js.closed, true);
      assert.equal(sessions.length, before + 1);
      assert.deepEqual(Object.keys(js2.options.mcpServers ?? {}), ["jarvis"]);
      assert.deepEqual(Object.keys(js2.options.hooks ?? {}), ["Stop"]);
      assert.ok(!js2.options.systemPrompt.append.includes("Браузер агентов"));
    });
    // Занятый процесс закрывается после хода: включили обратно посреди ответа
    init(js2, "jb-2");
    cur = { ...cur, browser: { on: true } };
    c.browserChanged();
    const midTurn = js2.closed;
    reply(js2, say("Отвечаю."));
    await endTurn(js2);
    ok("выключатель владельца посреди хода: процесс доигрывает ход и закрывается после него", () => {
      assert.deepEqual([midTurn, js2.closed, j.status], [false, true, "idle"]);
    });

    // Утренний обход — без браузера, даже когда он включён
    c.morningPass("Сделай обход", () => undefined);
    await tick();
    const ms = sessions.at(-1)!;
    const morningUse = await ms.options.canUseTool(`${T}new_page`, { url: "https://example.com/" }, opts());
    ok("утренний обход: браузера нет — ни сервера, ни перехвата, вызов браузера получает отказ", () => {
      assert.equal(cur.browser.on, true);
      assert.deepEqual([server(ms), ms.options.hooks?.PreToolUse], [undefined, undefined]);
      assert.equal(morningUse.behavior, "deny");
    });

    for (const r of [...c.runs.values()]) r.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
