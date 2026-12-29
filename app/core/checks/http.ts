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
import { server, type Route } from "../http.ts";
import { paths, PORT } from "../paths.ts";
import { actionRoutes } from "../routes/actions.ts";
import { attachmentRoutes, voiceRoutes } from "../routes/attachments.ts";
import { fileRoutes } from "../routes/files.ts";
import { findRoutes } from "../routes/find.ts";
import { keyRoutes } from "../routes/keys.ts";
import { alarmRoutes, leadRoutes } from "../routes/leads.ts";
import { projectRoutes } from "../routes/projects.ts";
import { draftRoutes, runRoutes } from "../routes/runs.ts";
import { changesRoutes } from "../routes/changes.ts";
import { decisionRoutes } from "../routes/decisions.ts";
import { liveRoutes } from "../routes/live.ts";
import { pushRoutes } from "../routes/push.ts";
import { remoteRoutes } from "../routes/remote.ts";
import { settingsRoutes } from "../routes/settings.ts";
import { systemRoutes } from "../routes/system.ts";
import { taskRoutes } from "../routes/tasks.ts";
import { DEFAULT_SETTINGS, type Settings } from "../schedule.ts";
import { applySettings } from "../settings-patch.ts";
import { emptyServices, multiSdk, ok } from "./kit.ts";

/** Чтение без заголовка x-jarvis: списки и лента для самой панели; страница в рамке просмотрщика — по случайному билету в адресе. */
const OPEN = [
  "GET /api/alarms", "GET /api/arsenal", "GET /api/events", "GET /api/files/site/([a-f0-9]{32})/(.+)", "GET /api/models", "GET /api/projects/([^/]+)", "GET /api/runs", "GET /api/runs/([\\w-]+)",
  "GET /api/sessions", "GET /api/sessions/([\\w-]+)", "GET /api/sessions/([\\w-]+)/items", "GET /api/sessions/([\\w-]+)/resume", "GET /api/settings", "GET /api/snapshot", "GET /api/tasks",
];
/** Чтение и для <img src> со страницы панели. */
const PAGE = ["GET /api/attachments", "GET /api/attachments/([^/]+)", "GET /api/attachments/([^/]+)/cover", "GET /api/attachments/([^/]+)/page", "GET /api/attachments/([^/]+)/pdf/page", "GET /api/attachments/([^/]+)/raw", "GET /api/files/cover", "GET /api/files/pdf/page", "GET /api/files/raw"];

const HOST = `127.0.0.1:${PORT}`;
const OWN = { "x-jarvis": "1", "content-type": "application/json" };
/** Настоящий адрес по образцу: одно значение подходит всем видам id. */
export const sample = (r: Route) => {
  const p = r.path.replace("(?:/.*)?", "").replace("(apply|revert|decline)", "apply").replace("([a-f0-9]{32})", "0".repeat(32)).replace(/\([^()]*\)/g, "abcdef0123456789");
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

/** Все маршруты ядра на подменённых частях; calls — что из них вызвано. */
export function fakeTable(root: string): { table: Route[]; calls: string[] } {
  // Любой вызов части ядра записывается: до отказа не должно случиться ни одного
  const calls: string[] = [];
  const part = (own: Record<string, unknown> = {}): any => new Proxy(own, { get: (t, k) => k in t ? t[k as string] : ((...a: unknown[]) => (calls.push(`${String(k)}(${JSON.stringify(a).slice(1, -1)})`), { ok: true })) });
  const control = part({
    list: () => { throw new TypeError("cannot read 'x' of sk-test-FAKE-inside"); },
    // Долгая работа, которой кредиты уже разрешены, и помощник, у которого есть что останавливать
    get: (id: string) => (id === "paid" ? { id, job: { data: { credits: true } } } : (calls.push(`get("${id}")`), { ok: true })),
    closeCost: (id: string) => (id === "busy" ? "Остановлю исполнителя" : null),
    pauseHeavy: () => { throw fail("Приостанавливать нечего", 409); },
  });
  const call = (name: string) => part()[name];
  const table: Route[] = [
    ...systemRoutes({ hub: part({ attach: (_q: unknown, res: http.ServerResponse) => void res.end("поток") }), snapshot: call("snapshot"), updates: part(), managed: false, exit: call("exit") }),
    ...projectRoutes({ records: new Map(), projects: () => [], openTasks: () => [], setStatuses: call("setStatuses"), setPin: call("setPin"), openFolder: call("openFolder"), control, briefs: part() }),
    ...runRoutes({ control, fileFor: () => null }),
    ...decisionRoutes({ control }),
    ...liveRoutes({ control }),
    ...draftRoutes(part()),
    ...changesRoutes(part()),
    ...leadRoutes({ control, applySettings: call("applySettings") }),
    ...alarmRoutes(part()),
    ...taskRoutes({ control, tasks: part(), changed: call("changed") }),
    ...settingsRoutes({ control, consultants: part(), view: call("view"), apply: call("apply"), arsenal: call("arsenal"), limits: () => null, probe: { claude: async () => ({ ok: true }), engines: call("engines"), reread: call("reread") } }),
    ...keyRoutes({ vault: part({ blocked: null, add: () => { throw new Error("в тексте sk-test-FAKE-value"); } }), projects: () => [], exportDir: root }),
    ...attachmentRoutes(part(), part()),
    ...fileRoutes({ viewer: part(), thumbs: part(), control, records: new Map(), projects: () => [] }),
    ...findRoutes({ control, records: new Map(), projects: () => [], skillsOff: () => [] }),
    ...voiceRoutes({ vault: part() }),
    ...actionRoutes({ actions: part(), context: part() }),
    ...remoteRoutes({ remote: part() }),
    ...pushRoutes(part()),
  ];
  return { table, calls };
}

export async function httpRoutes() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-http-"));
  fs.writeFileSync(path.join(root, "index.html"), "<!doctype html><title>панель</title>");

  const { table, calls } = fakeTable(root);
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
    const otherPort = await ask("GET", "/api/attachments", { "sec-fetch-site": "same-site" });
    const untouched = [...calls];
    ok(`допуск: чужой Host и чужой Origin — 403 на всех ${table.length} маршрутах и на странице; без x-jarvis — 403 на всех ${closed.length} закрытых, и тело не разбирается; ни одна часть ядра не вызвана`, () => {
      assert.deepEqual(foreignHost, ["403 host", 403, 403]);
      assert.deepEqual(foreignOrigin, ["403 origin", 403]);
      assert.deepEqual(noHeader, ["403 Нет заголовка x-jarvis"]);
      assert.deepEqual(fromPage, ["403 Нет заголовка x-jarvis"]);
      assert.deepEqual([...new Set(unread)], ["403 Нет заголовка x-jarvis"]);
      assert.deepEqual(pageOutside, ["403 Вложения открываются только из панели Jarvis"]);
      assert.equal(otherPort.code, 403, "соседний порт на том же компьютере не получает вложения");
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
      // Второй слой за экранированием: встроенный скрипт и обработчик в разметке не выполнятся, картинка и запрос наружу не уйдут,
      // панель не встроить в чужую страницу
      const csp = String(page.headers["content-security-policy"]), at = `http://${HOST}`;
      assert.deepEqual(csp.split("; "), [
        `script-src ${at}/assets/`, `connect-src ${at} blob: data:`, `img-src ${at} blob: data:`, `media-src ${at} blob:`, `worker-src ${at}/assets/ ${at}/sw.js`, `manifest-src ${at}`,
        "object-src 'none'", "base-uri 'none'", `frame-src blob: ${at}/api/files/site/ ${at}/api/attachments/`, "frame-ancestors 'none'",
      ]);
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
  fs.rmSync(root, { recursive: true, force: true });
}

/** POST /api/settings на настоящих Control и правке настроек: тело уходит в проверку как есть. */

async function settingsRoute(root: string) {
  const live: Settings = { ...structuredClone(DEFAULT_SETTINGS), jarvisAccess: "normal", webDomains: ["docs.example"] };
  const disk: Settings[] = [];
  const sdk = multiSdk();
  // Чем программа отвечает на смену модели живого разговора; null — принимает
  let refuse: Error | null = null;
  const query = (p: Parameters<typeof sdk.q>[0]) => Object.assign(sdk.q(p), { setModel: async () => { if (refuse) throw refuse; } });
  const control: Control = new Control({
    emit: () => undefined, projects: () => [], ...emptyServices,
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

    // Каждое негодное значение едет вместе с годным: отказ целиком, иначе испорченный порог снял бы защиту лимита молча
    const own = path.join(root, "own"), roots = path.join(root, "roots");
    for (const d of [own, path.join(roots, "p"), path.join(own, "memory")]) fs.mkdirSync(d, { recursive: true });
    const wrong: Record<string, unknown[]> = {
      morning: [{ time: "25:00" }, { time: 9 }], setupDone: ["да"], autonomy: ["полная", null], jarvisAccess: ["root"], autoChainLimit: [-1, 1.5, 1e6], limitGuardPct: [0, 101, NaN], topGuardPct: [10, "90"], consultCap: [-1, 999],
      engineGuardPct: [0, 200], autoHandoff: [true, { enabled: "да" }, { minCtx: -1 }], reportWaitMin: [-1, 1e6], workerTurns: [0, 1e6], workerCompactK: [1, 1e6], leadSuggestions: [1], updateCheck: ["нет"], memFloorGb: [-1, 1e6],
      arsenal: [[], { skillsOff: "все" }], browser: [true, { on: "да" }], engines: [[], { claude: {} }, { "нет такой": { on: true } }], engineTiers: [[], { "нет такой": null }], engineGuards: [[], { "нет такой": 80 }, { claude: 5 }],
      consultants: [[], { "нет такого": { on: true } }], projectRoots: ["C:/", ["C:/"], [paths.data], [path.join(root, "нет такой")], [own, own], ["относительный"]], projectDirs: [[paths.memory], [path.join(paths.code, "app")]], memoryDir: [5, "относительный", paths.data, "C:/"],
    };
    const passed: string[] = [];
    for (const [k, values] of Object.entries(wrong))
      for (const v of values) if (await patch({ consultCap: 1, [k]: v } as SettingsPatch).then(() => true, (e: { code?: number }) => e.code !== 400)) passed.push(`${k}: ${JSON.stringify(v)}`);
    const twice = await patch({ projectRoots: [roots], projectDirs: [path.join(roots, "p")] }).then(() => "", (e: Error) => e.message);
    const still = [structuredClone(live), disk.length];
    await patch({ limitGuardPct: 70, projectRoots: [roots], projectDirs: [own], memoryDir: path.join(root, "agent-new") });
    ok("настройки: негодный порог, лимит, выключатель, папка диска, системы или данных Jarvis — отказ целиком, прежнее цело; годная правка легла и на диск", () => {
      assert.deepEqual(passed, []);
      assert.match(twice, /уже среди проектов/);
      assert.deepEqual(still, [before, 0]);
      assert.deepEqual([live.limitGuardPct, live.projectRoots, live.projectDirs, disk.length], [70, [roots], [own], 1]);
    });

  } finally {
    for (const r of control.runs.values()) r.stop();
    close();
  }
}
