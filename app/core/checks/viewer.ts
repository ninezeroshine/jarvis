// Просмотр файлов с диска (core/viewer.ts, core/routes/files.ts): что открывается, что закрыто, куски для перемотки, страница
// в рамке. Тема идёт своим процессом с подменённой домашней папкой: в настоящей временная папка сама лежит в AppData владельца,
// и закрытое от открытого не отличить.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "three/examples/jsm/libs/fflate.module.js";
import { checkLocal } from "./env.ts";
import { failCode } from "../errors.ts";
import { setPlaces } from "../folders.ts";
import { server } from "../http.ts";
import { paths, PORT } from "../paths.ts";
import { setVaultSecrets } from "../redact.ts";
import { attachmentRoutes } from "../routes/attachments.ts";
import { fileRoutes } from "../routes/files.ts";
import { showFiles } from "../tools/files.ts";
import { callTool } from "../tools/types.ts";
import { Viewer } from "../viewer.ts";
import { inOwnHome, ok, ownHome } from "./kit.ts";

const KEY = "sk-test-FAKE-viewer-0123456789";

export async function viewer() {
  if (!ownHome()) return inOwnHome("viewer");
  assert.equal(paths.home, ownHome());
  // Ниже пишется журнал запуска: только во временную папку данных, а не владельцу
  assert.equal(paths.data, path.join(checkLocal, "Jarvis"));
  const made = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-viewer-"));
  const root = fs.realpathSync.native(made);
  // Временная папка открыта целиком, а всё рядом с ней — AppData: «вне открытых мест» проверяется на рабочем столе
  const outside = path.join(paths.home, "Desktop");
  const put = (rel: string, body: string | Buffer, dir = root) => {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
    return f;
  };
  const project = path.join(root, "проекты", "Demo");
  const code = put("проекты/Demo/src/a b.ts", `const k = "${KEY}";\nexport {};\n`);
  const page = put("проекты/Demo/site/index.html", `<link rel=stylesheet href=../css/s.css><script>/* ${KEY} */</script>`);
  put("проекты/Demo/css/s.css", "a{color:red}");
  put("проекты/Demo/.env", `KEY=${KEY}`);
  put("проекты/Demo/src/x.html", "<p>x");
  const video = put("проекты/Demo/v.mp4", Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(1000, 7)]));
  const far = put("далеко.txt", "вне проектов", outside);
  put("тайна.txt", "вне проектов", outside);
  fs.symlinkSync(outside, path.join(project, "ссылка"), "junction");
  // Папка внутри ~/.claude проектом не бывает, но в старых настройках остаться могла
  setPlaces({ projectRoots: [path.join(root, "проекты")], projectDirs: [path.join(paths.home, ".dotfiles"), path.join(paths.claudeDir, "skills", "old")] });
  setVaultSecrets([KEY]);

  const opened: string[][] = [];
  const eyes = new Viewer(async (file, args) => void opened.push([file, ...args]));
  const run = { id: "run1", rev: 1, items: [{ k: "text", text: `Готово: ${far}` }], view: () => ({ cwd: project }) };
  const runs = new Map<string, unknown>([["run1", run]]), records = new Map<string, any>();
  const control = { get: (id: string) => { if (!runs.has(id)) throw new Error("нет"); return runs.get(id); } } as any;
  const files = { meta: (id: string) => ({ name: id[0] === "a" ? "стр.html" : "т.txt" }), raw: () => ({ headers: {}, body: Buffer.from("<!-- х -->\n<!DOCTYPE html>\n<p>привет") }) } as any;
  // Миниатюры здесь не рисуются: проверяется, что до них доходит только разрешённый файл
  const thumbs = { get: async () => Buffer.from("миниатюра"), kept: async () => null };
  const routes = [...fileRoutes({ viewer: eyes, thumbs, control, records, projects: () => [] }), ...attachmentRoutes(files, thumbs)];
  const answer = server(routes, root);
  const s = http.createServer((q, r) => void answer(q, r));
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  const ask = (method: string, p: string, headers: Record<string, string>, body?: unknown) =>
    new Promise<{ code: number; headers: http.IncomingHttpHeaders; raw: Buffer; json: any }>((resolve, reject) => {
      const q = http.request({ host: "127.0.0.1", port, method, path: p, headers: { host: `127.0.0.1:${PORT}`, ...(body ? { "content-type": "application/json" } : {}), ...headers } }, (r) => {
        const parts: Buffer[] = [];
        r.on("data", (d: Buffer) => parts.push(d)).on("end", () => {
          const raw = Buffer.concat(parts);
          resolve({ code: r.statusCode!, headers: r.headers, raw, json: String(r.headers["content-type"]).startsWith("application/json") ? JSON.parse(raw.toString()) : null });
        });
      });
      q.on("error", reject);
      q.end(body ? JSON.stringify(body) : undefined);
    });
  const own = { "x-jarvis": "1" }, same = { "sec-fetch-site": "same-origin" };
  const scope = "run=run1";
  const info = async (p: string, sc = scope) => (await ask("POST", "/api/files/info", own, { path: p, scope: sc }));
  const url = (what: string, p: string, sc = scope) => `/api/files/${what}?${new URLSearchParams({ path: p, scope: sc })}`;

  /** Служебные места домашней папки: закрыты, даже если полный путь назван в ленте, а рабочие папки внутри них открыты. */
  async function servicePlaces() {
    const at = (rel: string, body = "<!doctype html><p>x") => put(rel, body, paths.home);
    const chrome = at("AppData/Local/Google/Chrome/User Data/Default/x.html"), pdf = at("AppData/Local/Google/x.pdf", "%PDF-1.4\n");
    const shut = [
      chrome, pdf, at("AppData/Roaming/Telegram Desktop/x.html"), at("../other/AppData/Local/x.html"), at(".ssh/config"), at(".gitconfig"), at(".config/gh/hosts.yml"),
      at(".claude/history.jsonl"), at(".claude/skills/old/x.md"), at(".codex/config.toml"), at(".codex/worktrees/a1/Other/x.html"), at("Desktop/Chrome Passwords.csv"), at("Downloads/passwords (1).csv"), at("Desktop/Пароли.txt"),
    ];
    // Старое имя Windows: C:\Users\<имя>\Local Settings ведёт в AppData\Local
    fs.symlinkSync(path.join(paths.home, "AppData", "Local"), path.join(paths.home, "Local Settings"), "junction");
    const linked = path.join(paths.home, "Local Settings", "Google", "x.pdf");
    const open = [at(".claude/plans/план.md"), at(".worktrees/other/x.html"), at("Desktop/r.html"), at(".dotfiles/zsh/x.sh"), put("итог.html", "<p>x")];
    const copy = path.join(paths.home, ".codex", "worktrees", "b2", "Demo"), tool = path.join(paths.home, ".tool");
    const inCopy = [at(".codex/worktrees/b2/Demo/site/i.html"), at(".codex/worktrees/b2/Demo/s.css", "a{}")], inTool = at(".tool/a.ts");
    // Список рабочих копий лежит в .git, а туда пишет и агент: запись о чужой папке её не открывает
    fs.mkdirSync(path.join(project, ".git"));
    put("проекты/Demo/.git/worktrees/x/gitdir", path.join(paths.home, "AppData", "Local", "Google", ".git"));
    const talk = [{ k: "text", text: [...shut, linked, ...open].join("\n") }];
    for (const [id, cwd] of [["named", project], ["copy", copy], ["tool", tool], ["claude", paths.claudeDir], ["home", paths.home]] as const) runs.set(id, { id, rev: 1, items: id === "home" ? [] : talk, view: () => ({ cwd }) });
    records.set("s1", { cwd: copy });
    const code = async (p: string, run = "run=named") => (await info(p, run)).code;
    const each = (list: string[], run?: string) => Promise.all(list.map((p) => code(p, run)));
    const all = (n: number, list: string[]) => list.map(() => n);

    const [refused, allowed, viaLink] = [await each(shut), await each(open), await code(linked)];
    ok("просмотр: AppData любого пользователя, всё с точкой в домашней папке и выгруженные пароли закрыты, даже названные в ленте; планы, рабочие копии и временная папка открыты", () => {
      assert.deepEqual(refused, all(403, shut));
      assert.deepEqual(allowed, all(200, open));
      assert.equal(viaLink, 403);
    });

    const ways = await Promise.all([
      ...[chrome, pdf].flatMap((p) => ["text", "raw", "cover", "pdf"].map((w) => ask("GET", url(w, p, "run=named"), own))), ask("GET", `${url("pdf/page", pdf, "run=named")}&n=1&w=600`, own), ask("GET", `${url("raw", chrome, "run=named")}&download=1`, own),
      ...["site", "reveal"].map((w) => ask("POST", `/api/files/${w}`, own, { path: chrome, scope: "run=named" })), info("x.pdf", `run=named&base=${encodeURIComponent(chrome)}`),
    ]);
    const known = await ask("POST", "/api/files/known", own, { scope: "run=named", paths: [...shut, ...open] });
    // Сосед страницы по билету: ссылка рядом с ней ведёт в профиль браузера
    fs.symlinkSync(path.dirname(pdf), path.join(outside, "профиль"), "junction");
    const ticket = (await ask("POST", "/api/files/site", own, { path: open[2]!, scope: "run=named" })).json.url as string;
    const near = [await ask("GET", ticket, {}), await ask("GET", ticket.replace("r.html", `${encodeURIComponent("профиль")}/x.pdf`), {})];
    ok("просмотр: закрытое место закрыто на каждом адресе — текст, байты, скачивание, миниатюра, страницы PDF, рамка и сосед по билету, Проводник, список путей", () => {
      assert.deepEqual(ways.map((r) => r.code), ways.map(() => 403));
      assert.deepEqual(Object.keys(known.json.files), open);
      assert.deepEqual(near.map((r) => r.code), [200, 403]);
      assert.deepEqual(opened, []);
    });

    const page = await ask("POST", "/api/files/site", own, { path: "site/i.html", scope: "run=copy" });
    const css = await ask("GET", page.json.url.replace("site/i.html", "s.css"), {});
    const mine = [...await each(inCopy, "run=copy"), await code(inTool, "run=tool")];
    const beyond = [...await each(shut, "run=copy"), ...await each(shut, "run=tool"), ...await each(shut, "run=claude"), await code(inCopy[0]!), await code(inCopy[0]!, "session=s1"), await code(open[2]!, "run=home")];
    ok("просмотр: своя папка запуска открыта и внутри закрытого места, вместе со страницей; соседние копии, сессия из истории и запуск прямо в ~/.claude или в домашней папке лишнего не открывают", () => {
      assert.deepEqual([page.code, css.code, ...mine], [200, 200, 200, 200, 200]);
      assert.deepEqual(beyond, beyond.map(() => 403));
    });
  }

  /** show_files: что агент может приложить к ответу и какое право даёт приложенное. */
  async function showing() {
    const items: any[] = [];
    const feed = { kind: "worker", cwd: project, shownInTurn: () => items.flatMap((x) => x.files).length, showFiles: (list: unknown[]) => void items.push({ k: "files", files: list }) };
    const show = (...list: string[]) => callTool(showFiles, { files: list.map((p) => ({ path: p, caption: `ключ ${KEY}` })) }, { run: feed, lead: null, morning: false, host: { d: { viewer: eyes } } } as any) as Promise<{ ok: boolean; text: string }>;
    const profile = put("AppData/Local/Google/Chrome/x.png", "x", paths.home);
    fs.symlinkSync(path.dirname(profile), path.join(project, "профиль"), "junction");
    const good = await show("v.mp4", far, "ссылка/далеко.txt", "site/index.html");
    const bad = await show(".env", profile, path.join(paths.home, ".ssh", "id_rsa"), "профиль/x.png", "src", "нет.png", "\\\\127.0.0.1\\share\\a.png");
    const many = await show(...Array.from({ length: 28 }, () => "v.mp4"));
    fs.rmSync(path.join(project, "профиль"));
    runs.set("shown", { id: "shown", rev: 1, items, view: () => ({ cwd: project }) });
    const [mine, other] = [await info(far, "run=shown"), await info(path.join(outside, "тайна.txt"), "run=shown")];
    ok("show_files: прикладывается файл проекта и любой другой файл компьютера, ссылка — настоящим путём; ключи, служебные папки (и по ссылке), папка и сетевой путь — отказ словами", () => {
      assert.equal(good.ok, true);
      assert.deepEqual(items.flatMap((x) => x.files.map((f: any) => [f.path, f.kind])), [[video, "video"], [far, "text"], [page, "html"]]);
      assert.equal(items[0].files[0].caption, "ключ [ключ]");
      assert.deepEqual([bad.ok, bad.text.match(/^- .*$/gm)!.length, bad.text.match(/с ключами или служебный/g)!.length], [false, 7, 4]);
      assert.deepEqual([many.ok, items.length], [false, 1]);
    });
    ok("show_files: приложенный файл открывается из ленты этого запуска, соседний с ним — нет", () => assert.deepEqual([mine.code, other.code], [200, 403]));

    items.length = 0;
    const tens = Array.from({ length: 6 }, (_, i) => Array.from({ length: 10 }, (_, k) => put(`проекты/Demo/пачка/${i}-${k}.txt`, "1")));
    const calls = await Promise.all(tens.map((list) => show(...list)));
    ok("show_files: шесть вызовов сразу не проходят мимо предела за ход", () => {
      assert.equal(items.flatMap((x) => x.files).length, 30);
      assert.deepEqual(calls.map((c) => c.ok).sort(), [false, false, false, true, true, true]);
      assert.match(calls.find((c) => !c.ok)!.text, /осталось 0/);
    });
  }

  /**
   * Раздутые файлы: маленький файл, который раскрывается в гигабайты или вешает разбор. Чтецы панели работают в потоке
   * браузера; здесь им подставлен его self, а файлы собраны на месте. Предел, который не сработал, роняет саму проверку.
   */
  async function bloated() {
    const at = "../../web/src/ui/viewer/", big = "Файл слишком большой для просмотра.", G = globalThis as any, was = G.self;
    /** Спросить чтеца, как это делает панель. */
    const reader = async (name: string) => {
      G.self = {};
      await import(`${at}${name}.worker.ts`);
      const me = G.self;
      return (data: unknown) => new Promise<any>((answer) => ((me.postMessage = answer), (G.self = me), me.onmessage({ data })));
    };
    const zip = (files: Record<string, string | Uint8Array>) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === "string" ? strToU8(v) : v])), { level: 1 }).slice().buffer;
    const { checkGlb } = await import(`${at}glb.ts`);
    try {
      const sheet = await reader("sheet");
      const rel = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
      const book = (...sheets: string[]) => zip({
        "xl/workbook.xml": `<workbook xmlns:r="r"><sheets>${sheets.map((_, i) => `<sheet name="Л${i + 1}" sheetId="${i + 1}" r:id="r${i + 1}"/>`).join("")}</sheets></workbook>`,
        "xl/_rels/workbook.xml.rels": `<Relationships>${sheets.map((_, i) => rel(`r${i + 1}`, "worksheet", `worksheets/sheet${i + 1}.xml`)).join("")}</Relationships>`,
        ...Object.fromEntries(sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet><sheetData>${s}</sheetData></worksheet>`])),
      });
      // Дальний угол: адресом, адресом через сущность и без адреса строки
      const far1 = await sheet(book('<row r="1"><c r="A1"><v>1</v></c></row><row r="1048576"><c r="XFD1048576"><v>2</v></c></row>'));
      const far2 = await sheet(book('<row r="1"><c r="A1"><v>1</v></c><c r="&#88;FD1"><v>2</v></c></row><row r=\'1048576\'/>'));
      const far3 = await sheet(book('<row><c><v>1</v></c><c r="XFD1"><v>2</v></c></row>'));
      const plain = await sheet(book('<row r="1"><c r="A1"><v>1.5</v></c><c r="C1" t="inlineStr"><is><t>в</t></is></c></row><row r="3"><c r="B3" t="b"><v>1</v></c></row>', '<row><c><v>7</v></c></row>'));
      ok("раздутый XLSX: ячейка в дальнем углу листа, как бы её адрес ни записали, показывает начало, обычная книга цела", () => {
        assert.deepEqual([far1.ok.cut, far1.ok.sheets[0].rows], [true, [["1"]]]);
        assert.deepEqual([far2.ok.cut, far2.ok.sheets[0].rows], [true, [["1", "2"]]]);
        assert.deepEqual([far3.ok.cut, far3.ok.sheets[0].rows], [true, [["1"]]]);
        assert.deepEqual(plain.ok, { cut: false, sheets: [{ name: "Л1", rows: [["1,5", "", "в"], ["", "", ""], ["", "да", ""]], lost: false }, { name: "Л2", rows: [["7"]], lost: false }] });
      });

      const docx = await reader("docx"), docs = [await docx(zip({ "word/document.xml": "<w:p/>".repeat(1_100_000) })), await docx(zip(Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`word/media/${i}.png`, new Uint8Array(80e6)]))))];
      ok("раздутый DOCX: миллион абзацев и сотни мегабайт внутри архива — «слишком большой», до разбора", () => assert.deepEqual(docs, [{ error: big }, { error: big }]));

      const threemf = await reader("threemf");
      const mesh = '<mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh>';
      const nested = (deep: number) => zip({ "3D/3dmodel.model": `<model unit="millimeter"><resources><object id="0">${mesh}</object>${Array.from({ length: deep }, (_, i) => `<object id="${i + 1}"><components>${`<component objectid="${i}"/>`.repeat(10)}</components></object>`).join("")}</resources><build><item objectid="${deep}"/></build></model>` });
      const [doll, small] = [await threemf({ file: nested(11) }), await threemf({ file: nested(2) })];
      ok("раздутый 3MF: детали внутри деталей, по десять на уровне, — «слишком большой»; сотня деталей открывается", () => assert.deepEqual([doll.ok.why, doll.ok.parts.length, small.ok.why, small.ok.parts.length], [big, 0, undefined, 100]));

      const stl = await reader("stl"), head = (faces: number, length: number) => { const b = new DataView(new ArrayBuffer(length)); b.setUint32(80, faces, true); return b.buffer; };
      const text = (s: string) => strToU8(s).slice().buffer, started = performance.now();
      const stls = [await stl(head(4e9, 200)), await stl(text(`solid a\n${"facet ".repeat(100_000)}endsolid`)), await stl(head(2, 184)), await stl(text("solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1e0 -2.5\nendloop\nendfacet\nendsolid a"))];
      const took = performance.now() - started;
      ok("раздутый STL: выдуманное число треугольников — отказ, текст без конца граней разбирается сразу, обычные читаются", () => {
        assert.match(stls[0].error, /меньше данных/);
        assert.deepEqual([stls[1].ok.length, stls[2].ok.length, [...stls[3].ok]], [0, 18, [0, 0, 0, 1, 0, 0, 0, 1, -2.5]]);
        assert.ok(took < 5000, `${took} мс`);
      });

      const gltf = (o: object) => text(JSON.stringify({ asset: { version: "2.0" }, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ componentType: 5126, count: 3, type: "VEC3" }], ...o }));
      const crowd = { nodes: Array.from({ length: 2000 }, () => ({ mesh: 0 })), scenes: [{ nodes: Array.from({ length: 2000 }, (_, i) => i) }], bufferViews: [{ byteLength: 36 }], accessors: [{ bufferView: 0, componentType: 5126, count: 90_000, type: "VEC3" }] };
      ok("раздутый GLB: вершины без данных, одна сетка тысячи раз — «слишком большой», узлы по кругу — отказ, обычный проходит", () => {
        assert.throws(() => checkGlb(gltf({ accessors: [{ componentType: 5126, count: 3e8, type: "VEC3" }] })), { message: big });
        assert.throws(() => checkGlb(gltf(crowd)), { message: big });
        assert.throws(() => checkGlb(gltf({ nodes: [{ children: [1] }, { children: [0] }] })), /cycle/);
        checkGlb(gltf({}));
      });
    } finally {
      G.self = was;
    }

    const pages = 5200, kids = Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(" ");
    const pdf = put("проекты/Demo/длинный.pdf", `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count ${pages} /Kids [${kids}] >>\nendobj\n${Array.from({ length: pages }, (_, i) => `${i + 3} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 200] >>\nendobj\n`).join("")}trailer\n<< /Root 1 0 R >>\n%%EOF\n`);
    const long = await ask("GET", url("pdf", pdf), own);
    ok("длинный PDF: телефону уходят размеры первых пяти тысяч страниц и сколько их всего", () => assert.deepEqual([long.code, long.json.sizes.length, long.json.sizes[4999], long.json.pages], [200, 5000, [100, 200], pages]));
  }

  try {
    const twin = put("проекты/Другой/css/s.css", "b{}"), lead = { id: "lead", rev: 1, items: [], view: () => ({ cwd: paths.memory }) };
    runs.set("lead", lead).set("w2", { id: "w2", rev: 1, items: [], view: () => ({ cwd: path.dirname(path.dirname(twin)) }) });
    const about = await info("css/s.css", "run=lead&via=w2"), about1 = await info("css/s.css", "run=lead&via=run1");
    ok("просмотр: короткий путь в разговоре ведущего считается от папки исполнителя, о котором речь", () => assert.deepEqual([about.json.path, about1.json.path], [twin, path.join(project, "css", "s.css")]));

    const byName = await info("src/a b.ts:2");
    const byBase = await info("../css/s.css", `run=run1&base=${encodeURIComponent(page)}`);
    const bash = await info(`/${root[0]!.toLowerCase()}${root.slice(2).replace(/\\/g, "/")}/проекты/Demo/v.mp4`);
    const known = await ask("POST", "/api/files/known", own, { scope, paths: ["src/a b.ts:2", "нет.ts", ".env", "src", far, 5] });
    ok("просмотр: файл находится от папки запуска, от документа и по записи Git Bash; из списка путей остаются только настоящие файлы", () => {
      assert.deepEqual([byName.json.path, byName.json.line, byName.json.kind], [code, 2, "text"]);
      assert.equal(byBase.json.name, "s.css");
      assert.deepEqual([bash.json.path, bash.json.kind], [video, "video"]);
      assert.deepEqual(Object.keys(known.json.files), ["src/a b.ts:2", far]);
    });

    const secret = await Promise.all([".env", ".env::$DATA", path.join(project, ".ENV")].map((p) => info(p)));
    const secretRaw = await Promise.all(["raw", "text"].map((w) => ask("GET", url(w, ".env"), own)));
    const data = put("runs/x.json", "{}", paths.data);
    const closed = await info(data);
    const net = await info("\\\\127.0.0.1\\share\\a.png");
    ok("просмотр: .env (и потоком NTFS), папка данных ядра — отказ на каждом адресе; сетевой путь не доходит до диска", () => {
      assert.deepEqual(secret.map((r) => r.code), [403, 400, 403]);
      assert.deepEqual(secretRaw.map((r) => r.code), [403, 403]);
      assert.ok(![...secret, ...secretRaw].some((r) => r.raw.includes(KEY)));
      assert.equal(closed.code, 403);
      assert.deepEqual([net.code, /на диске этого компьютера/.test(net.json.error)], [400, true]);
    });

    const unsaid = await info(path.join(outside, "тайна.txt")), noRun = await info(far, "");
    const link = await info("ссылка/далеко.txt"), linkFull = await info(path.join(project, "ссылка", "далеко.txt"));
    const feed = (...items: any[]) => ((run.items = items), run.rev++);
    feed({ k: "text", text: path.join(project, "ссылка", "далеко.txt") });
    const linkSaid = await info(path.join(project, "ссылка", "далеко.txt"));
    const gone = await info("src/нет.ts"), dir = await info("src");
    const right = async (item: any) => (feed(item), (await info(far)).code);
    const text1 = (text: string) => ({ k: "text", text });
    const slashed = far.replace(/\\/g, "/"), step = { k: "tool", name: "Read", target: "далеко.txt" };
    const gives = [
      text1(`Готово: ${far}.`), text1(`[файл](${slashed})`), text1(`file:///${encodeURI(slashed)}`), text1(`\`${far}:12\` и дальше`), text1(`/${far[0]!.toLowerCase()}${slashed.slice(2)}`), text1("Лежит в ~/Desktop/далеко.txt, смотри"),
      { k: "user", text: `покажи "${far}"` }, { k: "report", text: `Сделал ${far}` }, { ...step, status: "ok", file: far }, { ...step, status: "ok", file: slashed },
    ];
    const refuses = [
      text1(`${far}.bak`), text1(`${far}2`), text1(`${far}-старое`), text1(`\`${far} копия.txt\``), text1(`D:/копия/${slashed.slice(3)}`), text1("Desktop/далеко.txt"),
      { ...step, name: "PowerShell", status: "ok", target: `type ${far}`, preview: far }, { ...step, status: "err", file: far }, { ...step, status: "run", file: far }, { ...step, status: "cut", file: far },
      { k: "permission", detail: far }, { k: "note", text: far },
    ];
    const given: number[] = [], kept: number[] = [];
    for (const x of gives) given.push(await right(x));
    for (const x of refuses) kept.push(await right(x));
    ok("просмотр: файл вне открытых папок открывает реплика, ответ или отчёт с полным путём и успешный шаг; вывод команды, отклонённый и незаконченный шаг, карточка и похожее имя права не дают", () => {
      assert.deepEqual(given, gives.map(() => 200));
      assert.deepEqual(kept, refuses.map(() => 403));
      assert.deepEqual([unsaid.code, noRun.code], [403, 403]);
    });
    ok("просмотр: ссылка наружу не выводит, даже названная", () => {
      assert.deepEqual([link.code, linkFull.code, linkSaid.code], [403, 403, 403]);
      assert.deepEqual([gone.code, dir.code], [404, 400]);
    });

    await showing();

    await servicePlaces();

    await bloated();

    const text = await ask("GET", url("text", code), own);
    const rawText = await ask("GET", url("raw", code), own);
    const rawHtml = await ask("GET", url("raw", page), same);
    const foreign = await ask("GET", url("raw", video), { "sec-fetch-site": "cross-site" });
    const bare = await ask("GET", url("text", code), same);
    ok("просмотр: текст и скачивание — под маскировкой; HTML по прямому адресу — скачиванием; чужой странице — отказ", () => {
      assert.deepEqual(text.json, { text: 'const k = "[ключ]";\nexport {};\n', cut: false, encoding: "UTF-8" });
      assert.ok(!rawText.raw.includes(KEY) && !rawHtml.raw.includes(KEY));
      assert.deepEqual([rawHtml.headers["content-type"], rawHtml.headers["x-content-type-options"]], ["text/plain; charset=utf-8", "nosniff"]);
      assert.match(String(rawHtml.headers["content-disposition"]), /^attachment/);
      assert.match(String(rawHtml.headers["content-security-policy"]), /^sandbox; default-src 'none'/);
      assert.deepEqual([foreign.code, bare.code], [403, 403]);
    });

    const site = await ask("POST", "/api/files/site", own, { path: page, scope });
    const frame = await ask("GET", site.json.url, {});
    const at = site.json.url.replace("site/index.html", "");
    const css = await ask("GET", `${at}css/s.css`, {});
    const near = await Promise.all([`${at}.env`, `${at}..%2f..%2f..%2fnone.txt`, `${at}%D1%81%D1%81%D1%8B%D0%BB%D0%BA%D0%B0/%D0%B4%D0%B0%D0%BB%D0%B5%D0%BA%D0%BE.txt`, at.replace(/[a-f0-9]{32}/, "0".repeat(32)) + "css/s.css"].map((u) => ask("GET", u, {})));
    ok("рамка: страница и её стили — по билету, со своими правилами и под маскировкой; .env, выход наверх, ссылка наружу и чужой билет — отказ", () => {
      assert.deepEqual([frame.code, frame.headers["content-type"], css.code, css.headers["content-type"]], [200, "text/html; charset=utf-8", 200, "text/css; charset=utf-8"]);
      const csp = String(frame.headers["content-security-policy"]);
      assert.match(csp, /^sandbox allow-scripts; default-src 'none'/);
      assert.ok(!csp.includes("allow-same-origin") && csp.includes("connect-src data: blob:;"));
      // Из адресов ядра странице открыт только её билет
      assert.deepEqual([...new Set(csp.match(/http:\/\/[^ ;]+/g))], [`http://127.0.0.1:${PORT}${at.match(/^.*[a-f0-9]{32}\//)![0]}`]);
      assert.ok(!frame.raw.includes(KEY));
      assert.deepEqual(near.map((r) => r.code), [403, 403, 403, 404]);
    });

    // Билет открывает проект страницы, а не всю папку проектов; у временного файла — его папку, а прямо во временной — только соседей
    put("проекты/Другой/a.css", "a{}");
    const loose = put("временное/стр/i.html", "<p>x");
    put("временное/стр/css/s.css", "a{}");
    put("временное/чужое.css", "a{}");
    const top = `jarvis-viewer-${path.basename(root)}`;
    const direct = put(`../${top}.html`, "<p>x");
    const open = async (file: string) => (await ask("POST", "/api/files/site", own, { path: file, scope: "" })).json.url as string;
    const tried = async (page: string, rel: string) => {
      const base = (await open(page)).replace(/([a-f0-9]{32}\/).*$/, "$1");
      return (await ask("GET", base + rel.split("/").map(encodeURIComponent).join("/"), {})).code;
    };
    const byTemp = path.basename(root);
    const roots = [await open(page), await open(loose), await open(direct)].map((u) => decodeURIComponent(u.replace(/^.*[a-f0-9]{32}\//, "")));
    const inTemp = [await tried(loose, "css/s.css"), await tried(loose, "чужое.css"), await tried(direct, `${top}.html`), await tried(direct, `${byTemp}/временное/чужое.css`)];
    fs.rmSync(direct);
    ok("рамка: билет открывает проект страницы, у временного файла — его папку, у файла прямо в общей временной — без вложенных папок", () => {
      assert.deepEqual(roots, ["site/index.html", "i.html", `${top}.html`]);
      assert.deepEqual(inTemp, [200, 404, 200, 403]);
    });

    // Служебное проекта по билету закрыто и дома. Страница внутри папки с точкой видит соседей, но не .git
    put("проекты/Demo/.git/config", "[remote]");
    put("проекты/Demo/node_modules/.pnpm/x.js", "1");
    const built = put("проекты/Demo/.out/i.html", "<p>x");
    put("проекты/Demo/.out/_app/a.js", "1");
    const hidden: number[] = [];
    for (const [from, rel] of [[page, ".git/config"], [page, "css/../.GIT/config"], [page, ".out/_app/a.js"], [page, "node_modules/.pnpm/x.js"], [built, ".out/i.html"], [built, ".out/_app/a.js"], [built, ".git/config"], [built, "css/s.css"]] as const) hidden.push(await tried(from, rel));
    ok("рамка: .git и другие служебные папки проекта по билету не отдаются и дома; своя папка страницы и пакеты открыты", () => {
      assert.deepEqual(hidden, [403, 403, 403, 200, 200, 200, 403, 200]);
    });

    // Билет издалека: живёт, пока страницей пользуются, и кончается вместе с сессией входа
    const real = Date.now, minutes = (n: number) => (Date.now = () => real() + n * 60e3);
    const cookies = new Map<string, string>();
    const ticketOf = async (session: string | null) => {
      const { url, cookie = "" } = await eyes.site(page, {}, session), id = /[a-f0-9]{32}/.exec(url)![0];
      cookies.set(id, cookie);
      return id;
    };
    const code1 = (ticket: string, session: string | null, cookie = `a=1; ${cookies.get(ticket)!.split(";")[0]}`, rel = "site/index.html") => eyes.page(ticket, rel, "http://x", session, cookie).then(() => 200, (e) => failCode(e));

    const [mine, others, atHome] = [await ticketOf("свой"), await ticketOf("чужой"), await ticketOf(null)];
    const theirs = cookies.get(others)!.split(";")[0]!, name = theirs.split("=")[0];
    // Унесённый адрес: без cookie, с cookie другого билета, с самим билетом вместо неё
    const stolen = await Promise.all([undefined, "", theirs, `${name}=${mine}`, `${name}=undefined`].flatMap((c) => ["site/index.html", "css/s.css", ".probe"].map((rel) => code1(mine, "свой", c ?? "a=1", rel))));
    const whole = [await code1(mine, "свой"), await code1(mine, "свой", undefined, "css/s.css"), await code1(mine, "свой", undefined, ".probe"), await code1(atHome, null, "")];
    ok("рамка издалека: адрес страницы без cookie его билета не открывает ничего; дома cookie не нужна", () => {
      assert.deepEqual([...new Set(stolen)], [404]);
      assert.deepEqual(whole, [200, 200, 200, 200]);
      assert.match(cookies.get(mine)!, new RegExp(`^__Secure-jarvis-page=[a-f0-9]{32}; Path=/api/files/site/${mine}/; Secure; HttpOnly; SameSite=None; Max-Age=86400$`));
      assert.equal(cookies.get(atHome), "");
    });
    const seen: unknown[] = [];
    try {
      const [phone, tablet, desk] = [await ticketOf("phone"), await ticketOf("tablet"), await ticketOf(null)];
      seen.push(await code1(phone, "phone"), await code1(phone, "tablet"), await code1(phone, null), await code1(desk, "phone"));
      minutes(9);
      seen.push(await code1(phone, "phone"));
      minutes(18);
      // Телефоном пользовались на девятой минуте, планшетом — ни разу
      seen.push(eyes.awayHolder(phone), await code1(phone, "phone"), await code1(tablet, "tablet"));
      const again = await ticketOf("tablet");
      eyes.endSessions(["phone", "нет такой"]);
      seen.push(eyes.awayHolder(phone), await code1(phone, "phone"), await code1(again, "tablet"), await code1(desk, null));
    } finally {
      Date.now = real;
    }
    ok("рамка издалека: билет продлевается, пока страницей пользуются, иначе кончается через 10 минут; закрытая сессия гасит свои билеты, чужие и домашние живут", () => {
      assert.deepEqual(seen, [200, 404, 404, 404, 200, "phone", 200, 404, null, 404, 200, 200]);
    });

    const attached = await ask("GET", `/api/attachments/${"a".repeat(16)}/page`, same);
    const alien = await ask("GET", `/api/attachments/${"a".repeat(16)}/page`, { "sec-fetch-site": "cross-site" });
    const notPage = await ask("GET", `/api/attachments/${"b".repeat(16)}/page`, same);
    ok("рамка вложения: те же правила, соседей нет; не HTML и чужая страница — отказ; тип документа остаётся первым", () => {
      assert.deepEqual([attached.code, alien.code, notPage.code, attached.headers["content-type"]], [200, 403, 415, "text/html; charset=utf-8"]);
      const csp = String(attached.headers["content-security-policy"]);
      assert.ok(csp.startsWith("sandbox allow-scripts; default-src 'none'") && !csp.includes("http://"));
      assert.match(attached.raw.toString(), /^<!-- х -->\n<!DOCTYPE html><script>[^<]*addEventListener\("keydown"[^<]*<\/script>\n<p>привет$/);
    });

  } finally {
    s.closeAllConnections();
    s.close();
    setPlaces({});
    setVaultSecrets([]);
    fs.rmSync(path.join(project, "ссылка"), { force: true, recursive: false });
    for (const d of [root, outside]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
