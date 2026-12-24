// Допуск запросов и маршруты: настоящий HTTP-сервер (core/http.ts) со всеми таблицами из core/routes/ на свободном порту,
// части ядра подменены. Что открыто без x-jarvis, перечислено здесь поимённо: новый открытый адрес проверку не пройдёт.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Control, type SettingsPatch } from "../control.ts";
import { fail } from "../errors.ts";
import { hold, MB, server, type Route } from "../http.ts";
import { PORT } from "../paths.ts";
import { attachmentRoutes, voiceRoutes } from "../routes/attachments.ts";
import { keyRoutes } from "../routes/keys.ts";
import { alarmRoutes, leadRoutes } from "../routes/leads.ts";
import { projectRoutes } from "../routes/projects.ts";
import { draftRoutes, runRoutes } from "../routes/runs.ts";
import { settingsRoutes } from "../routes/settings.ts";
import { systemRoutes } from "../routes/system.ts";
import { taskRoutes } from "../routes/tasks.ts";
import { DEFAULT_SETTINGS, type Settings } from "../schedule.ts";
import { applySettings } from "../settings-patch.ts";
import { multiSdk, ok, tick, until } from "./kit.ts";

/** Чтение без заголовка x-jarvis: списки и лента для самой панели. */
const OPEN = [
  "GET /api/alarms", "GET /api/arsenal", "GET /api/events", "GET /api/models", "GET /api/projects/([^/]+)", "GET /api/runs", "GET /api/runs/([\\w-]+)",
  "GET /api/sessions/([\\w-]+)", "GET /api/sessions/([\\w-]+)/items", "GET /api/settings", "GET /api/snapshot", "GET /api/tasks",
];
/** Чтение и для <img src> со страницы панели. */
const PAGE = ["GET /api/attachments", "GET /api/attachments/([^/]+)", "GET /api/attachments/([^/]+)/raw"];

const HOST = `127.0.0.1:${PORT}`;
const OWN = { "x-jarvis": "1", "content-type": "application/json" };
/** Настоящий адрес по образцу: одно значение подходит всем видам id. */
const sample = (r: Route) => {
  const p = r.path.replace("(?:/.*)?", "").replace("(apply|revert|decline)", "apply").replace(/\([^()]*\)/g, "abcdef0123456789");
  assert.match(p, new RegExp(`^${r.path}$`));
  return p;
};

interface Answer { code: number; body: any; headers: http.IncomingHttpHeaders }

async function listen(routes: Route[], webDist: string) {
  const answer = server(routes, webDist);
  const s = http.createServer((req, res) => void answer(req, res));
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  // Адрес и Host уходят как есть: fetch поправил бы их раньше ядра
  const ask = (method: string, p: string, headers: Record<string, string> = {}, body?: string | Buffer) =>
    new Promise<Answer>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: { host: HOST, ...headers, ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }) } }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (d: string) => void (text += d)).on("end", () => {
          const json = String(res.headers["content-type"]).startsWith("application/json");
          resolve({ code: res.statusCode!, body: json ? JSON.parse(text) : text, headers: res.headers });
        });
      });
      req.on("error", reject);
      req.end(body);
    });
  return { ask, close: () => (s.closeAllConnections(), s.close()) };
}

export async function httpRoutes() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-http-"));
  fs.writeFileSync(path.join(root, "index.html"), "<!doctype html><title>панель</title>");

  // Любой вызов части ядра записывается: до отказа не должно случиться ни одного
  const calls: string[] = [];
  const part = (own: Record<string, unknown> = {}): any => new Proxy(own, { get: (t, k) => k in t ? t[k as string] : ((...a: unknown[]) => (calls.push(`${String(k)}(${JSON.stringify(a).slice(1, -1)})`), { ok: true })) });
  const control = part({
    list: () => { throw new TypeError("cannot read 'x' of sk-test-FAKE-inside"); },
    pauseHeavy: () => { throw fail("Приостанавливать нечего", 409); },
  });
  const call = (name: string) => part()[name];
  const table: Route[] = [
    ...systemRoutes({ hub: part({ attach: (_q: unknown, res: http.ServerResponse) => void res.end("поток") }), snapshot: call("snapshot"), updates: part(), managed: false, exit: call("exit") }),
    ...projectRoutes({ records: new Map(), projects: () => [], openTasks: () => [], setStatuses: call("setStatuses"), openFolder: call("openFolder"), control, briefs: part() }),
    ...runRoutes({ control, fileFor: () => null }),
    ...draftRoutes(part()),
    ...leadRoutes({ control, applySettings: call("applySettings") }),
    ...alarmRoutes(part()),
    ...taskRoutes({ control, tasks: part(), changed: call("changed") }),
    ...settingsRoutes({ control, consultants: part(), view: call("view"), apply: call("apply"), arsenal: call("arsenal"), limits: () => null, probe: { claude: async () => ({ ok: true }), engines: call("engines"), reread: call("reread") } }),
    ...keyRoutes({ vault: part({ blocked: null, add: () => { throw new Error("в тексте sk-test-FAKE-value"); } }), projects: () => [], exportDir: root }),
    ...attachmentRoutes(part()),
    ...voiceRoutes({ vault: part() }),
  ];
  const name = (r: Route) => `${r.method} ${r.path}`;
  const closed = table.filter((r) => !r.need);
  const { ask, close } = await listen(table, root);

  // Журнал сбоев ядра — под присмотром, а не в вывод проверок
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.map((x) => (x instanceof Error ? x.stack : String(x))).join(" "));
  try {
    ok("допуск: без x-jarvis открыты только перечисленные чтения, байты вложений — ещё и странице панели", () => {
      assert.deepEqual(table.filter((r) => r.need === "open").map(name).sort(), OPEN);
      assert.deepEqual(table.filter((r) => r.need === "page").map(name).sort(), PAGE);
      assert.equal(new Set(table.map(name)).size, table.length);
    });

    const codes = async (list: Route[], headers: Record<string, string>, body?: string) => {
      const out: string[] = [];
      for (const r of list) {
        const a = await ask(r.method, sample(r), headers, r.method === "GET" || r.method === "DELETE" ? undefined : body);
        out.push(`${a.code} ${a.body.error}`);
      }
      return [...new Set(out)];
    };
    const foreignHost = [...(await codes(table, { ...OWN, host: "evil.example" }, "{}")), (await ask("GET", "/", { host: "evil.example" })).code, (await ask("GET", "/", { host: "127.0.0.1:1" })).code];
    const foreignOrigin = [...(await codes(table, { ...OWN, origin: "https://evil.example" }, "{}")), (await ask("GET", "/", { origin: "null" })).code];
    const noHeader = await codes(closed, { "content-type": "application/json" }, "{}");
    const fromPage = await codes(closed, { "content-type": "application/json", "sec-fetch-site": "same-origin", "x-jarvis": "true" }, "{}");
    // Тело, которое само по себе дало бы 415, 400 или 413: без заголовка до него дело не доходит
    const unread = [...(await codes(closed, { "content-type": "text/plain" }, "не json")), ...(await codes(closed, { "content-type": "application/json" }, `{"${"a".repeat(70 * 1024)}`))];
    const pageOutside = await codes(table.filter((r) => r.need === "page"), { "sec-fetch-site": "cross-site" });
    const untouched = [...calls];
    ok(`допуск: чужой Host и чужой Origin — 403 на всех ${table.length} маршрутах и на странице; без x-jarvis — 403 на всех ${closed.length} закрытых, и тело не разбирается; ни одна часть ядра не вызвана`, () => {
      assert.deepEqual(foreignHost, ["403 host", 403, 403]);
      assert.deepEqual(foreignOrigin, ["403 origin", 403]);
      assert.deepEqual(noHeader, ["403 Нет заголовка x-jarvis"]);
      assert.deepEqual(fromPage, ["403 Нет заголовка x-jarvis"]);
      assert.deepEqual([...new Set(unread)], ["403 Нет заголовка x-jarvis"]);
      assert.deepEqual(pageOutside, ["403 Вложения открываются только из панели Jarvis"]);
      assert.deepEqual(untouched, []);
    });

    const vite = await ask("GET", "/api/alarms", { host: "localhost:4781", origin: "http://localhost:4781" });
    const image = await ask("GET", "/api/attachments", { "sec-fetch-site": "same-origin" });
    const preflight = await ask("OPTIONS", "/api/runs", { origin: `http://${HOST}`, "access-control-request-method": "POST" });
    ok("допуск: своя страница, dev-сервер панели и картинка со страницы проходят; CORS-заголовков нет ни в ответе, ни в отказе", () => {
      assert.deepEqual([vite.code, image.code, preflight.code], [200, 200, 403]);
      for (const a of [vite, image, preflight]) assert.deepEqual(Object.keys(a.headers).filter((h) => h.startsWith("access-control")), []);
    });

    const odd: number[] = [];
    for (const p of ["//", "/%E0%A4%A", "/api/projects/%zz", "/api/projects/doc%3Anone", "/api/none", "/api/runs/a/b/c/d", "/api/drafts/..%2f..%2fvault.json", "/api/attachments/..%2Fvault.json/raw"]) odd.push((await ask("GET", p, OWN)).code);
    const wrongMethod = [(await ask("DELETE", "/api/runs", OWN)).code, (await ask("GET", "/api/system/shutdown", OWN)).code, (await ask("POST", "/api/snapshot", OWN, "{}")).code];
    const page = await ask("GET", "/projects/any");
    ok("адреса: испорченный — 400, неизвестный — 404, чужой метод — 405 без вызова ядра; остальное — страница панели", () => {
      assert.deepEqual(odd, [400, 400, 400, 404, 404, 404, 404, 404]);
      assert.deepEqual(wrongMethod, [405, 405, 405]);
      assert.ok(!calls.some((c) => c.startsWith("exit") || c.startsWith("snapshot")), calls.join());
      assert.equal(page.code, 200);
      assert.match(page.body, /панель/);
    });

    const pad = (n: number) => JSON.stringify({ blob: "я".repeat(n / 2) });
    const big = await ask("POST", "/api/actions", OWN, pad(70 * 1024));
    // Восемь мегабайт в сокет сразу не помещаются: клиент ещё шлёт, когда ядро уже отказало
    const huge = await ask("POST", "/api/actions", OWN, pad(8 * MB));
    const wide = [(await ask("POST", "/api/keys/import", OWN, pad(900 * 1024))).code, (await ask("POST", "/api/tasks/review", OWN, pad(900 * 1024))).code, (await ask("POST", "/api/tasks/review/save", OWN, pad(900 * 1024))).code];
    const tooWide = (await ask("POST", "/api/keys/import", OWN, pad(1.1 * MB))).code;
    const broken = await ask("POST", "/api/keys", OWN, '{"value":"sk-test-FAKE-broken"');
    const list = await ask("POST", "/api/actions", OWN, "[1]");
    const form = await ask("POST", "/api/actions", { "x-jarvis": "1", "content-type": "text/plain" }, "{}");
    ok("тело: больше 64 КБ — 413 словами, и отказ доходит, даже когда клиент ещё шлёт; импорту ключей и разбору задач — мегабайт; не JSON — без куска тела в ответе", () => {
      assert.deepEqual([big.code, huge.code, tooWide], [413, 413, 413]);
      assert.match(huge.body.error, /Запрос больше 64 КБ.*вложением/);
      assert.deepEqual(wide, [200, 200, 200]);
      assert.deepEqual([broken.code, broken.body.error], [400, "Тело запроса — не JSON"]);
      assert.deepEqual([list.code, form.code], [400, 415]);
    });

    const crash = await ask("GET", "/api/runs");
    const refused = await ask("POST", "/api/machine/pause", OWN, "{}");
    const keyCrash = await ask("POST", "/api/keys", OWN, "{}");
    ok("отказ доходит своим кодом и словами; сбой ядра — 500 без подробностей, они только в журнале; у ключей текста нет и там", () => {
      assert.deepEqual([refused.code, refused.body.error], [409, "Приостанавливать нечего"]);
      assert.equal(crash.code, 500);
      assert.match(crash.body.error, /^Внутренний сбой: .*лог/);
      assert.ok(!JSON.stringify(crash.body).includes("FAKE"));
      assert.ok(logged.some((l) => l.includes("[http] /api/runs") && l.includes("cannot read 'x'")));
      assert.equal(keyCrash.code, 500);
      assert.match(keyCrash.body.error, /Подробности не показываю/);
      assert.ok(logged.some((l) => l.startsWith("[keys] /api/keys")) && !logged.some((l) => l.includes("FAKE-value")));
    });
  } finally {
    console.error = realError;
    close();
  }

  await settingsRoute(root);
  await early();
  fs.rmSync(root, { recursive: true, force: true });
}

/** POST /api/settings на настоящих Control и правке настроек: тело уходит в проверку как есть. */
/** Порт занят раньше готовности ядра: пришедшие запросы ждут обработчика, ушедший до него не доходит, занятый порт — исключение. */
async function early() {
  const port = await new Promise<number>((r) => {
    const s = http.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => r(p));
    });
  });
  const { http: held, serve } = await hold(port, "127.0.0.1");
  let came = 0, closed = 0;
  held.on("request", (_req, res) => {
    came++;
    res.on("close", () => closed++);
  });
  const busy = await hold(port, "127.0.0.1").then(() => null, (e: NodeJS.ErrnoException) => e.code);
  const got: string[] = [];
  const ask = (p: string) => http.get({ host: "127.0.0.1", port, path: p, agent: false }, (res) => void res.on("data", (d) => got.push(`${p} ${res.statusCode} ${d}`)));
  ask("/waits");
  const left = ask("/left").on("error", () => got.push("/left ушёл"));
  await until(() => came === 2);
  left.destroy(new Error("вкладку закрыли"));
  await until(() => closed === 1 && got.length > 0);
  const before = [...got];
  const seen: string[] = [];
  serve(async (req, res) => {
    seen.push(req.url!);
    if (req.url === "/bad") throw new Error("мимо обработки");
    res.end("готово");
  });
  await until(() => got.length > 1);
  const real = console.error;
  console.error = () => undefined;
  try {
    ask("/bad").on("error", () => got.push("/bad обрыв"));
    await until(() => got.length > 2);
  } finally {
    console.error = real;
  }
  ask("/after");
  await until(() => got.length > 3);
  held.close();
  ok("порт занят до готовности ядра: запрос ждёт и получает ответ, ушедший раньше до обработчика не доходит, сбой закрывает один запрос; занятый порт — отказ", () => {
    assert.equal(busy, "EADDRINUSE");
    assert.deepEqual(before, ["/left ушёл"]);
    assert.deepEqual(seen, ["/waits", "/bad", "/after"]);
    assert.deepEqual(got.slice(1), ["/waits 200 готово", "/bad обрыв", "/after 200 готово"]);
  });
}

async function settingsRoute(root: string) {
  const live: Settings = { ...structuredClone(DEFAULT_SETTINGS), jarvisAccess: "normal", webDomains: ["docs.example"] };
  const disk: Settings[] = [];
  const sdk = multiSdk();
  // Чем программа отвечает на смену модели живого разговора; null — принимает
  let refuse: Error | null = null;
  const query = (p: Parameters<typeof sdk.q>[0]) => Object.assign(sdk.q(p), { setModel: async () => { if (refuse) throw refuse; } });
  const control: Control = new Control({
    emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
    settings: () => live, applySettings: (p) => patch(p), query: query as any, persist: false, reportGapMs: 0,
  });
  const patch = (b: SettingsPatch) =>
    applySettings({
      settings: live, control, consultants: { has: () => false, hasEffort: () => false, canDraft: () => false },
      limits: async () => undefined, arsenal: async () => undefined, folders: async () => undefined, changed: () => undefined, save: (s) => void disk.push(structuredClone(s)),
    }, b);
  const none = async () => undefined;
  const { ask, close } = await listen([
    ...leadRoutes({ control, applySettings: patch }),
    ...settingsRoutes({ control, consultants: {} as any, view: () => live, apply: patch, arsenal: none, limits: () => null, probe: { claude: async () => ({ ok: true }), engines: none, reread: none } }),
  ], root);
  const post = async (p: string, b: unknown) => {
    const a = await ask("POST", p, OWN, JSON.stringify(b));
    return `${a.code} ${a.body.error ?? ""}`.trim();
  };
  try {
    const before = structuredClone(live);
    const refused = [
      await post("/api/settings", { limitGuardPct: 70, planFolder: "x" }),
      await post("/api/settings", { limitGuardPct: 70, jarvisAccess: "turbo" }),
      await post("/api/settings", { webDomains: "docs.example" }),
      await post("/api/settings", { consultants: null }),
      await post("/api/settings", { morning: "09:00" }),
      await post("/api/settings", { morning: { enabled: "нет" } }),
      await post("/api/settings", { limitGuardPct: "70" }),
      await post("/api/settings", { roles: { lead: { model: 5 } } }),
      await post("/api/settings", { roles: { work: { effort: {} } } }),
      await post("/api/settings", { limitGuardPct: 70, jarvisModel: "tier:mid" }),
    ];
    const kept = structuredClone(live);
    ok("настройки: неизвестное поле — 400 с его именем, допуск Джарвиса этим маршрутом не меняется, значение не той формы — отказ, а не молчаливый пропуск; после отказа прежние память и диск", () => {
      assert.equal(refused[0], "400 Неизвестное поле настроек: planFolder");
      assert.match(refused[1]!, /^400 Уровень допуска Джарвиса меняется отдельным запросом/);
      for (const r of refused) assert.match(r, /^400 ./);
      assert.deepEqual(kept, before);
      assert.deepEqual(disk, []);
    });

    const good = await post("/api/settings", { limitGuardPct: 70, webDomains: ["Docs.Example", "new.example"], roles: { lead: { fallbacks: ["tier:mid"] } } });
    const applied = structuredClone(live);
    const access = await post("/api/leads/jarvis", { access: "auto" });
    ok("настройки: поля доходят до правки все, в том числе резервы Джарвиса; допуск меняет маршрут вкладки", () => {
      assert.equal(good, "200");
      assert.deepEqual([applied.limitGuardPct, applied.webDomains, applied.roles.lead.fallbacks, applied.jarvisAccess], [70, ["docs.example", "new.example"], ["tier:mid"], "normal"]);
      assert.equal(access, "200");
      assert.equal(live.jarvisAccess, "auto");
      assert.equal(disk.at(-1)!.jarvisAccess, "auto");
    });

    // Живые разговоры обеих вкладок: модель меняет сама программа, и её ошибка приходит без кода ответа
    const helper = control.createLead({ name: "Пятница", model: "tier:mid" });
    const talks = ["jarvis", helper.id].map((id) => control.ownerSend(id, "Начало"));
    await tick();
    assert.ok(live.roles.lead.model === "" && talks.every((r) => r.isAlive));
    const models = () => [live.roles.lead.model, disk.at(-1)!.roles.lead.model, control.leadsView().find((l) => l.id === helper.id)!.model, ...talks.map((r) => r.model)];
    const move = async (b: Record<string, unknown> = {}) => [
      await post("/api/leads/jarvis", { model: "tier:top" }),
      await post(`/api/leads/${helper.id}`, { model: "tier:top", ...b }),
    ];
    const was = models();
    const realError = console.error;
    const logged: string[] = [];
    console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    refuse = new Error("Program rejected model: overloaded");
    const plain = await move({ name: "Суббота" });
    const mixed = await post("/api/settings", { roles: { lead: { model: "tier:top" } }, limitGuardPct: 75 });
    const journal = logged.splice(0);
    refuse = fail("Программа ещё поднимается", 409);
    const coded = await move();
    console.error = realError;
    const still = models();
    const name = control.leadsView().find((l) => l.id === helper.id)!.name;
    ok("модель вкладки: отказ программы — её словами (502) и у Джарвиса, и у помощника, причина в журнале; отказ с кодом проходит как есть; модель и имя прежние, остальные поля правки настроек записаны", () => {
      assert.deepEqual([...plain, mixed], Array(3).fill("502 Program rejected model: overloaded"));
      assert.equal(journal.filter((l) => l.includes("Program rejected model")).length, 3);
      assert.deepEqual(coded, Array(2).fill("409 Программа ещё поднимается"));
      assert.deepEqual([still, name], [was, "Пятница"]);
      assert.deepEqual([live.limitGuardPct, disk.at(-1)!.limitGuardPct], [75, 75]);
    });
    refuse = null;
    const taken = await move();
    ok("модель вкладки: программа приняла смену — новая модель в профиле обеих вкладок, на диске и в живых разговорах", () => {
      assert.deepEqual(taken, ["200", "200"]);
      assert.deepEqual(models().slice(0, 3), Array(3).fill("tier:top"));
      assert.ok(talks.every((r, i) => r.model !== was[3 + i] && r.isAlive));
    });
  } finally {
    for (const r of control.runs.values()) r.stop();
    close();
  }
}
